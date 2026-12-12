// 智慧学工只在校内开放。使用不带登录信息的首页判断线路，各页面复用短期结果。
export function createNetworkDetector(request: typeof fetch) {
  let reading: Promise<boolean> | undefined;
  let expires = 0;

  async function detect() {
    try {
      const res = await request("http://dutxg.dlut.edu.cn/", {
        redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(1200),
      });
      return !res.ok || !(await res.text()).includes("serverconfig.js");
    } catch (error) {
      if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) return true;
      throw error;
    }
  }

  return function isOffCampus() {
    if (!reading || Date.now() >= expires) {
      expires = Date.now() + 15_000;
      reading = detect();
    }
    return reading;
  };
}

// App Router 的不同路由可能分别加载此模块，认证状态和业务请求复用同一次判断。
const local = globalThis as typeof globalThis & { dlutNetwork?: ReturnType<typeof createNetworkDetector> };
export const isOffCampus = local.dlutNetwork ??= createNetworkDetector(fetch);
