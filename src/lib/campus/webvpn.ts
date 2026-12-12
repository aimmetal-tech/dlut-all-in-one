export const webVpnOrigin = "https://webvpn.dlut.edu.cn";
export const webVpnLogin = webVpnOrigin + "/login?cas_login=true";

// 学校 WebVPN 门户为工具箱已有站点生成的固定路径，不包含登录信息。
const prefixes = new Map([
  ["http://dutxg.dlut.edu.cn", "/http/57787a7876706e323032336b657940247c0d1600fb4d9742bf58b43d95aecb24e3"],
  ["http://jxgl.dlut.edu.cn", "/http/57787a7876706e323032336b6579402472000514b2079f5bbe02ff3c84f58629"],
  ["http://menjin.dlut.edu.cn", "/http/57787a7876706e323032336b65794024751d0c12f50ddd4aa659ee7694bf90698d72"],
  ["http://syyr.dlut.edu.cn", "/http/57787a7876706e323032336b657940246b011b0ab2079f5bbe02ff3c84f58629"],
  ["https://ehall.dlut.edu.cn", "/https/57787a7876706e323032336b657940247d100314f04d9742bf58b43d95aecb24c1"],
  ["https://portal.dlut.edu.cn", "/https/57787a7876706e323032336b657940246817100cfd0fdd4aa659ee7694bf9069de28"],
  ["https://sso.dlut.edu.cn", "/https/57787a7876706e323032336b657940246b0b0d56f80f865ae449fe2ddfb88b"],
]);

export function webVpnUrl(input: string) {
  const url = URL.parse(input);
  if (!url || url.username || url.password) return input;
  const prefix = prefixes.get(url.origin);
  return prefix ? webVpnOrigin + prefix + url.pathname + url.search + url.hash : input;
}

// 教务跳转有时显式标注默认端口。只还原校方已知路径，交由业务连接核对目标。
export function originalUrl(url: URL) {
  if (url.origin !== webVpnOrigin || url.username || url.password) return url;
  const path = url.pathname.replace(/^\/http-80\//, "/http/").replace(/^\/https-443\//, "/https/");
  for (const [origin, prefix] of prefixes) {
    if (path === prefix || path.startsWith(prefix + "/")) {
      return new URL(origin + path.slice(prefix.length) + url.search + url.hash);
    }
  }
  return url;
}
