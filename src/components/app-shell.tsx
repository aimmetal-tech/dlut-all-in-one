"use client";

import "tdesign-react/lib/_util/react-19-adapter";
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { siteFetch } from "@/lib/site/navigation";
import { usePathname } from "next/navigation";
import { Button, Drawer, Layout, Menu } from "tdesign-react/lib";
import {
  ArrowRightUpIcon, BookOpenIcon, CalendarIcon, ChatBubbleSmileIcon, CloseIcon, CreditcardIcon, EducationIcon, HomeIcon,
  InstitutionIcon, LocationIcon, MenuFoldIcon, MenuUnfoldIcon, MoonIcon, SunnyIcon,
  NotificationIcon, SettingIcon, TaskCheckedIcon, TaskIcon, UsergroupIcon, ViewListIcon, ViewModuleIcon,
} from "tdesign-icons-react";
import icon from "@/app/icon.svg";
import { services, studentHome, portalHome } from "./service-links";
import Account, { AccountProvider } from "./account";
import WebVpnLink, { useCampusUrl } from "./webvpn-link";

const groups = [
  { title: "教务服务", items: [
    { ...services.timetable, icon: CalendarIcon },
    { ...services.courses, icon: BookOpenIcon },
    { name: "培养方案完成情况", url: "/program", icon: TaskCheckedIcon },
    { name: "学生选课", url: studentHome, icon: EducationIcon },
  ] },
  { title: "个人生活", items: [
    { ...services.affairs, icon: UsergroupIcon },
    { ...services.affairsApps, icon: ViewModuleIcon },
    { ...services.door, icon: CreditcardIcon },
    { name: "工具箱账号", url: "/account", icon: SettingIcon },
  ] },
  { title: "常用网站", items: [
    { ...services.notices, icon: NotificationIcon },
    { ...services.management, icon: TaskIcon },
    { name: "校园门户", url: portalHome, icon: InstitutionIcon },
  ] },
];

function Brand({ compact = false, onClick }: { compact?: boolean; onClick?: () => void }) {
  return (
    <Link href="/" onClick={onClick} className="brand" aria-label="大工工具箱首页">
      <Image src={icon} width={34} height={34} unoptimized alt="" />
      {!compact && <span>大工工具箱</span>}
    </Link>
  );
}

function Navigation({ collapsed, onSelect }: { collapsed: boolean; onSelect?: () => void }) {
  const path = usePathname();
  const campusUrl = useCampusUrl();
  function entry({ name, url, icon: Icon }: { name: string; url: string; icon: typeof HomeIcon }) {
    const external = !url.startsWith("/");
    return (
      <Menu.MenuItem key={url} value={url} icon={<Icon size={20} />} tooltipProps={{ content: name }}>
        <Link href={external ? campusUrl(url) : url} aria-current={path === url ? "page" : undefined} aria-label={name}
          className="nav-target" onClick={onSelect}
          {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
          {!collapsed && <>{name}{external && <ArrowRightUpIcon aria-hidden size={15} />}</>}
        </Link>
      </Menu.MenuItem>
    );
  }

  return (
    <nav aria-label="主导航" className="shell-nav">
      <Menu value={path} collapsed={collapsed} width={["100%", "100%"]} className="side-menu">
        {entry({ name: "首页", url: "/", icon: HomeIcon })}
        {entry({ name: "智能助手", url: "/agent", icon: ChatBubbleSmileIcon })}
        {entry({ name: "主动助手", url: "/proactive", icon: TaskCheckedIcon })}
        {groups.map(({ title, items }) => (
          <Menu.MenuGroup key={title} title={title}>
            {items.map(entry)}
          </Menu.MenuGroup>
        ))}
      </Menu>
    </nav>
  );
}

function ThemeToggle({ initialDark }: { initialDark: boolean }) {
  const [dark, setDark] = useState(initialDark);
  const label = dark ? "切换到浅色模式" : "切换到深色模式";
  function toggle() {
    const theme = dark ? "light" : "dark";
    const root = document.documentElement;
    // 切换这一帧让 TDesign 控件与页面背景一起换色。
    root.classList.add("changing-theme");
    root.setAttribute("theme-mode", theme);
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("changing-theme")));
    document.cookie = `dlut-theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax`;
    setDark(!dark);
  }
  return (
    <Button className="theme-toggle" theme="default" variant="text" shape="circle"
      title={label} aria-label={label} onClick={toggle}
      icon={dark ? <SunnyIcon size={20} /> : <MoonIcon size={20} />} />
  );
}

type ShellProps = { children: ReactNode; initialDark: boolean };

export default function AppShell(props: ShellProps) {
  return <AccountProvider><Workspace {...props} /></AccountProvider>;
}

function Workspace({ children, initialDark }: ShellProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const toggle = useRef<HTMLElement>(null);
  const [unread,setUnread]=useState(0);
  useEffect(()=>{
    let controller:AbortController|undefined;
    async function refresh(){
      controller?.abort();
      if(document.hidden)return;
      controller=new AbortController();
      const {signal}=controller;
      try {
        const response=await siteFetch("/api/agent/proactive?unread=1",{signal,cache:"no-store"});
        if(response.ok) {
          const result=await response.json();
          if(!signal.aborted)setUnread(result.unread);
        }
      } catch {
        // 离线时保留上次计数，恢复联网后立即更新。
      }
    }
    void refresh();
    const timer=setInterval(refresh,60_000);
    document.addEventListener("visibilitychange",refresh);
    window.addEventListener("online",refresh);
    window.addEventListener("dlut-inbox-change",refresh);
    return ()=>{
      clearInterval(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange",refresh);
      window.removeEventListener("online",refresh);
      window.removeEventListener("dlut-inbox-change",refresh);
    };
  },[]);
  const close = () => setDrawer(false);

  useEffect(() => {
    if (!drawer) return;
    const desktop = window.matchMedia("(min-width: 1024px)");
    // 抽屉的入场动画结束前，键盘焦点还不在抽屉内。
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", escape);
    desktop.addEventListener("change", close);
    return () => {
      document.removeEventListener("keydown", escape);
      desktop.removeEventListener("change", close);
    };
  }, [drawer]);

  return (
    <Layout className="toolbox-shell" direction="horizontal">
      <Layout.Aside className="desktop-nav" width={collapsed ? "72px" : "232px"}>
        <div className={collapsed ? "brand-row compact" : "brand-row"}><Brand compact={collapsed} /></div>
        <Navigation collapsed={collapsed} />
        {!collapsed && <div aria-hidden className="campus-lineart" />}
        <div className="sidebar-account">
          <Suspense><Account compact={collapsed} /></Suspense>
        </div>
      </Layout.Aside>
      <Layout className="workspace" direction="vertical" inert={drawer}>
        <Layout.Header className="toolbar">
          <div className="toolbar-start">
            <Button className="desktop-toggle" theme="default" variant="text" shape="square"
              aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"} aria-expanded={!collapsed}
              icon={collapsed ? <MenuUnfoldIcon size={20} /> : <MenuFoldIcon size={20} />}
              onClick={() => setCollapsed(!collapsed)} />
            <Button className="mobile-toggle" theme="default" variant="text" shape="square" ref={toggle}
              aria-label="打开导航" aria-haspopup="dialog" aria-expanded={drawer}
              icon={<ViewListIcon size={21} />} onClick={() => setDrawer(true)} />
            <span className="mobile-brand"><Brand /></span>
            <span className="campus-name"><LocationIcon size={17} />开发区校区</span>
          </div>
          <div className="toolbar-end">
            {unread>0 && <Link href="/proactive" aria-label={"主动助手，"+unread+" 条未读提醒"}
              className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-sm font-medium text-brand hover:bg-subtle">
              <NotificationIcon size={18} />{unread>99?"99+":unread}
            </Link>}
            <WebVpnLink />
            <ThemeToggle initialDark={initialDark} />
          </div>
        </Layout.Header>
        <Layout.Content className="workspace-body">{children}</Layout.Content>
      </Layout>
      <Drawer className="nav-drawer" visible={drawer} onClose={close} placement="left" closeOnEscKeydown={false}
        onBeforeClose={() => toggle.current?.focus({ preventScroll: true })}
        header={false} closeBtn={false} footer={false} size="min(278px, 88vw)" destroyOnClose>
        <div className="flex min-h-0 flex-1 flex-col" role="dialog" aria-modal="true" aria-label="侧边导航">
          <div className="brand-row justify-between border-b border-line">
            <Brand onClick={close} />
            <Button shape="square" variant="text" theme="default" icon={<CloseIcon size={20} />}
              aria-label="关闭导航" onClick={close} />
          </div>
          <Navigation collapsed={false} onSelect={close} />
          <div className="sidebar-account">
            <Suspense><Account onSelect={close} /></Suspense>
          </div>
        </div>
      </Drawer>
    </Layout>
  );
}
