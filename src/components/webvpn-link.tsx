import { usePathname } from "next/navigation";
import { Button } from "tdesign-react/lib";
import { ArrowRightUpIcon, InternetIcon } from "tdesign-icons-react";
import { webVpnOrigin, webVpnUrl } from "@/lib/campus/webvpn";
import { useWebVpn } from "./account";
import { campusOriginals } from "./service-links";

const portal = webVpnOrigin + "/";

export function useCampusUrl() {
  return useWebVpn() ? webVpnUrl : (url: string) => url;
}

export default function WebVpnLink() {
  const active = useWebVpn();
  return (
    <a href={portal} target="_blank" rel="noopener noreferrer" className="vpn-link"
      title={active ? "校外访问已启用 · 打开大工 WebVPN" : "打开大工 WebVPN"}>
      {active && <span className="size-2 shrink-0 rounded-full bg-[#23af71]"><span className="sr-only">校外访问已启用</span></span>}
      <InternetIcon size={18} aria-hidden />WebVPN<ArrowRightUpIcon size={14} aria-hidden />
    </a>
  );
}

export function WebVpnActions() {
  const original = campusOriginals[usePathname()];
  return (
    <>
      <Button href={webVpnUrl(original)} target="_blank" rel="noopener noreferrer" theme="primary">通过 WebVPN 查看原站</Button>
      <a href={portal} target="_blank" rel="noopener noreferrer" className="text-sm text-brand hover:underline">WebVPN 门户 ↗</a>
    </>
  );
}
