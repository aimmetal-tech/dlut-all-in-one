import assert from "node:assert/strict";
import { test } from "node:test";
import { safeReturnPath } from "../frontend/src/lib/site/navigation.ts";

test("返回地址只允许面板内部页面，保留筛选和通知详情", () => {
  for (const path of ["/?q=考试", "/courses?page=2", "/notices/campus/9923", "/notices/ss-grad-files/26831?source=software",
    "/account", "/agent", "/login?back=/doors"]) {
    assert.equal(safeReturnPath(path), path);
  }
  for (const bad of [null, "https://example.org", "//example.org", "/api/doors", "/sign-in", "/\\evil.com", "/notices/unknown/42"]) {
    assert.equal(safeReturnPath(bad), "/");
  }
});
