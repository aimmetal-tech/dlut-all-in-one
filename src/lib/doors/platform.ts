import { chromium, type Locator, type Page, type Response } from "playwright-core";
import type { CookieJar } from "tough-cookie";
import { accessEntry, accessOrigin, CampusError, SchoolConnection } from "../campus/connection.ts";
import type { DoorDevice } from "./types.ts";

export type AccessRow = Omit<DoorDevice, "id"> & { code: string };
export type DoorAction = { type: "pin"; pinned: boolean } | { type: "open" };
export type DoorPanel = {
  devices: AccessRow[];
  perform: (device: AccessRow, action: DoorAction, checkSession: () => Promise<void>) => Promise<void>;
  refresh: () => Promise<AccessRow[]>;
};

const home = accessOrigin + accessEntry;
const changed = () => new CampusError("设备或通行权限已变化，请刷新列表。", 409);

// 只观察校方页面自行取得的列表。置顶子集与完整列表使用相同响应格式。
async function fullList(response: Response) {
  const url = new URL(response.url());
  if (url.origin !== accessOrigin || !url.pathname.endsWith("/listWithRoomNew") || !response.ok()) return false;
  const result = await response.json();
  return result.success === true && Array.isArray(result.data?.pageData)
    && result.data.pageInfo?.totalRecord === result.data.pageData.length;
}

function allowedPanel(page: Page) {
  return page.locator(".home-panel").filter({
    has: page.locator(".home-panel__title").filter({ hasText: "我可通行的设备" }),
  });
}

type RecordRow = { deviceName: string; deviceCode: string; _isTop: boolean | null };

async function readDoorPage(page: Page, entry: string): Promise<AccessRow[]> {
  const panel = allowedPanel(page);
  const [response] = await Promise.all([
    page.waitForResponse(fullList),
    (async () => {
      await page.goto(entry, { waitUntil: "domcontentloaded" });
      const current = new URL(page.url());
      if (current.origin !== accessOrigin || current.pathname !== accessEntry) {
        throw new CampusError("门禁平台需要重新认证，请重新登录。", 401);
      }
      await panel.locator(".home-panel__tab").filter({ hasText: "全部" }).click();
    })(),
  ]);
  const records: RecordRow[] = (await response.json()).data.pageData;
  if (!records.length) return [];

  const rows = panel.locator(".door-panel__list .door-item");
  await rows.first().waitFor();
  let count = await rows.count();
  while (count < records.length) {
    await panel.locator(".door-panel__footer").getByRole("button", { name: "加载更多", exact: true }).click();
    await rows.nth(count).waitFor();
    count = await rows.count();
  }

  const visible = await rows.evaluateAll(items => items.map(item => ({
    name: item.querySelector(".door-item__name")?.textContent?.trim(),
    online: item.querySelector(".el-tag__content")?.textContent?.trim() === "在线",
    open: Array.from(item.querySelectorAll("button")).some(button =>
      button.textContent?.trim() === "开门" && !button.disabled && button.getClientRects().length > 0),
  })));
  if (visible.length !== records.length) throw changed();
  const devices = new Map(records.map(record => [record.deviceName?.trim(), record]));
  if (devices.size !== records.length || new Set(visible.map(item => item.name)).size !== visible.length) {
    throw new CampusError("存在同名设备，无法安全区分。请在门禁平台核实。", 409);
  }
  return visible.map(({ name, online, open }) => {
    const device = name && devices.get(name);
    if (!name || !device || typeof device.deviceCode !== "string" || !device.deviceCode) throw changed();
    return {
      code: device.deviceCode, name, online, canOpen: online && open,
      pinned: device._isTop === true, canPin: true,
    };
  });
}

function namedRow(page: Page, name: string) {
  return allowedPanel(page).locator(".door-panel__list .door-item").filter({
    has: page.locator(".door-item__name").and(page.getByText(name, { exact: true })),
  });
}

async function requireButton(row: Locator, label: string) {
  const button = row.getByRole("button", { name: label, exact: true });
  if (await button.count() !== 1 || !await button.isVisible() || !await button.isEnabled()) throw changed();
  return button;
}

async function submitControl(
  page: Page, device: AccessRow, action: DoorAction, checkSession: () => Promise<void>,
) {
  const row = namedRow(page, device.name);
  if (await row.count() !== 1 || new URL(page.url()).origin !== accessOrigin) throw changed();
  await row.hover();
  const pin = action.type === "pin";
  if (!pin && (!device.online || !device.canOpen || !await row.getByText("在线", { exact: true }).isVisible())) {
    throw changed();
  }
  const label = pin ? (action.pinned ? "置顶" : "取消置顶") : "开门";
  const button = await requireButton(row, label);
  const outcome = pin ? (action.pinned ? "/top" : "/cancelTop") : "/sendRoomBatch";
  await checkSession();
  // 只点击该行的官方按钮一次，平台自行签名与鉴权。超时不重试，HTTP 200 不代表操作成功。
  try {
    const [response] = await Promise.all([
      page.waitForResponse(r => {
        const url = new URL(r.url());
        return url.origin === accessOrigin && r.request().method() === "POST" && url.pathname.endsWith(outcome);
      }, { timeout: 10000 }),
      button.click({ timeout: 3000 }),
    ]);
    if (!response.ok() || (await response.json()).success !== true) {
      throw new CampusError(pin ? "门禁平台未确认置顶变更，请刷新核对。" : "门禁平台未确认开门成功，请核对现场状态。");
    }
  } catch (error) {
    if (error instanceof CampusError) throw error;
    throw new CampusError(pin ? "置顶结果未知，请刷新设备。" : "开门结果未知，请核对现场状态，未自动重试。", 504);
  }
}

export async function loadDoorPanel(page: Page, entry: string): Promise<DoorPanel> {
  return {
    devices: await readDoorPage(page, entry),
    perform: (device, action, check) => submitControl(page, device, action, check),
    refresh: () => readDoorPage(page, home),
  };
}

export async function withDoorPage<T>(session: CookieJar, run: (panel: DoorPanel) => Promise<T>) {
  const school = new SchoolConnection(session, accessOrigin, accessEntry);
  const browser = await chromium.launch({ channel: "chrome", headless: true, chromiumSandbox: true });
  try {
    const page = await browser.newPage({ locale: "zh-CN", acceptDownloads: false });
    page.setDefaultTimeout(12000);
    const start = await page.request.get(home, { maxRedirects: 0 });
    const callback = await school.loginCallback(start.headers().location);
    return await run(await loadDoorPanel(page, callback.href));
  } finally {
    await browser.close();
  }
}
