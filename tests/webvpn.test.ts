import assert from "node:assert/strict";
import { test } from "node:test";
import { originalUrl, webVpnOrigin, webVpnUrl } from "../frontend/src/lib/campus/webvpn.ts";

test("WebVPN 保留学工深层链接、查询串和锚点，识别校方的显式 80 端口", () => {
  const path = "/?next=a%2Fb#/processRun?processId=demo";
  const link = webVpnUrl("http://dutxg.dlut.edu.cn" + path);
  assert.equal(link, webVpnOrigin + "/http/57787a7876706e323032336b657940247c0d1600fb4d9742bf58b43d95aecb24e3" + path);
  assert.equal(originalUrl(new URL(link.replace("/http/", "/http-80/"))).href, "http://dutxg.dlut.edu.cn" + path);
  for (const site of ["http://menjin.dlut.edu.cn", "http://jxgl.dlut.edu.cn", "http://syyr.dlut.edu.cn",
    "https://portal.dlut.edu.cn", "https://ehall.dlut.edu.cn", "https://sso.dlut.edu.cn"]) {
    const target = webVpnUrl(site + path);
    assert.equal(new URL(target).origin, webVpnOrigin);
    assert.equal(originalUrl(new URL(target)).href, site + path);
  }
  for (const other of [link, "/affairs-icons/default.png", "https://a.yiban.cn/", "http://dutxg.dlut.edu.cn:8090/"]) {
    assert.equal(webVpnUrl(other), other);
  }
  const unknown = new URL(webVpnOrigin + "/http/unknown/path");
  assert.equal(originalUrl(unknown).href, unknown.href);
});
