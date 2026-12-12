import type { Metadata } from "next";
import { cookies } from "next/headers";
import AppShell from "@/components/app-shell";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "大工工具箱 · 开发区校区", template: "%s · 大工工具箱" },
  description: "大连理工大学开发区校区教学通知、选课信息和常用服务。",
};

export default async function Layout({ children }: { children: React.ReactNode }) {
  const dark = (await cookies()).get("dlut-theme")?.value === "dark";
  return (
    <html lang="zh-CN" theme-mode={dark ? "dark" : "light"}>
      <body><AppShell initialDark={dark}>{children}</AppShell></body>
    </html>
  );
}
