import { academicCalendar } from "../calendar.ts";
import { beijing, type Follow } from "./match.ts";
import type { PushStore } from "./store.ts";

type Change = { remove: string; add?: Pick<Follow,"text"|"once"|"until"> };

export function duration(item: Pick<Follow,"once"|"until">) {
  return [item.once && "仅下次", item.until && "截至 " + item.until].filter(Boolean).join("，") || "持续关注";
}

function parseFollow(input: string, now: number) {
  const today = beijing(now);
  const once = /下次|下一次|仅一次/.test(input);
  let until = "";
  const date = /(?:截至|截止到?|直到|到|至)?\s*(?:(\d{4})[年./-])?(\d{1,2})[月./-](\d{1,2})(?:日|号)?(?:前|为止)?/;
  const match = input.match(date);
  if (match) {
    until = [match[1] ?? today.slice(0,4), match[2].padStart(2,"0"), match[3].padStart(2,"0")].join("-");
    if (!validUntil(until, today)) return;
  } else if (/[本这下]学期/.test(input)) {
    const cal = academicCalendar(new Date(now));
    const term = input.includes("下学期") ? cal.next : cal.current;
    if (!term || term.end < today) return;
    until = term.end;
  }
  const text = input.replace(date, "").replace(/下次|下一次|仅一次|[本这下]学期|以后|今后|每次|持续关注/g, "").trim()
    .replace(/^(?:请|帮我|麻烦|关注|订阅|提醒我|有|如果有|一旦有|关于|\s)+/, "")
    .replace(/(?:的?通知|消息|时|就|请|告诉我|提醒我|通知我|推送给我|[吧啊，,。！!\s])+$/, "").trim();
  if (text.length >= 2 && text.length <= 200) return { text, once, until };
}

export function validUntil(day: string, today: string) {
  return !day || (/^\d{4}-\d\d-\d\d$/.test(day) && day >= today && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0,10) === day);
}

export function manageFollow(storage: PushStore | (() => PushStore), user: string, channel: "web"|"qq", question: string, now = Date.now()) {
  const q = question.trim().replace(/[。！!？?]$/, "");
  const confirm = /^(确认|确定|确认关注|确认取消|取消|算了)$/.test(q);
  const list = /^(?:查看|查询|列出)?(?:我的?)?(?:关注|订阅)(?:列表|了什么|了哪些|有哪些|项)?$/.test(q);
  const remove = /^(?:请|帮我)*(?:取消关注|取消订阅|不再关注|取关)\s*/;
  const add = /^(?:请|帮我|麻烦|以后|今后|下次|下一次|持续|\s)*(?:关注|订阅)|(?:有|发布|出来|下次|以后).*(?:告诉我|提醒我|通知我|推送给我)[啊吧]?$/.test(q);
  if (!confirm && !list && !remove.test(q) && !add) return;
  const store = typeof storage === "function" ? storage() : storage;
  return store.transaction(() => {
    const db = store.db;
    const old = db.prepare("DELETE FROM proposals WHERE user=? AND channel=? RETURNING *").get(user,channel);
    if (confirm) {
      if (!old || Number(old.expires) <= now) return "没有待确认的关注操作。";
      if (/^(取消|算了)$/.test(q)) return "已放弃本次操作。";
      const { remove, add } = JSON.parse(String(old.change)) as Change;
      if ((q === "确认取消" && add) || (q === "确认关注" && !add)) return "确认内容不一致，请重新操作。";
      if (add && !validUntil(add.until,beijing(now))) return "关注期限已过，请重新设置。";
      if (!store.change(user, remove, add, now)) return "关注列表已变化，请重新查看。";
      return add ? "已关注「" + add.text + "」。" : "已取消关注。";
    }
    const items = store.follows(user, now);
    const listing = items.map((f,i) => `${i+1}. ${f.text}（${duration(f)}）`).join("\n") || "暂无关注事项。";
    if (list) return listing;
    let change: Change;
    let label: string;
    if (remove.test(q)) {
      const target = q.replace(remove, "").replace(/^第(\d+)条$/, "$1");
      const found = /^\d+$/.test(target) ? items.slice(+target-1, +target)
        : items.filter(f => target && f.text.toLowerCase().includes(target.toLowerCase()));
      if (found.length !== 1) return "请指定要取消的关注编号，例如“取消关注 1”。\n" + listing;
      change = { remove: found[0].id };
      label = "取消关注「" + found[0].text + "」";
    } else {
      const add = parseFollow(q, now);
      if (!add) return "请提供具体关注事项和有效期限，例如“关注 CSP 报名”。";
      change = { remove: "", add };
      label = `关注「${add.text}」\n有效期：${duration(add)}`;
    }
    db.prepare("INSERT INTO proposals VALUES (?,?,?,?)").run(user, channel, JSON.stringify(change), now + 300_000);
    return label + "\n请在 5 分钟内回复“确认”或“取消”。";
  });
}
