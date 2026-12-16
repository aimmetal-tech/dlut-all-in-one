import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import AppShell from "@/components/app-shell";
import { SiteSession } from "@/components/site-session";
import { siteCookie } from "@/lib/site/http";
import { siteStore } from "@/lib/site/store";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "大工工具箱 · 开发区校区", template: "%s · 大工工具箱" },
  description: "大连理工大学开发区校区教学通知、选课信息和常用服务。",
};

export default async function Layout({ children }: { children: React.ReactNode }) {
  const jar = await cookies();
  const dark = jar.get("dlut-theme")?.value === "dark";
  const host = (await headers()).get("host");
  const token = host && jar.get(siteCookie(host))?.value;
  const user = token && await siteStore().user(token);
  return (
    <html lang="zh-CN" theme-mode={dark ? "dark" : "light"}>
      <body data-site-user={user ? user.id : undefined}>
        {user ? (
          <SiteSession user={user}>
            <AppShell initialDark={dark}>{children}</AppShell>
          </SiteSession>
        ) : children}
      </body>
    </html>
  );
}
