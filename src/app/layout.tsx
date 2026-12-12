import type { Metadata } from "next";
import AppShell from "@/components/app-shell";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "大工工具箱 · 开发区校区", template: "%s · 大工工具箱" },
  description: "大连理工大学开发区校区教学通知、选课信息和常用服务。",
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body><AppShell>{children}</AppShell></body>
    </html>
  );
}
