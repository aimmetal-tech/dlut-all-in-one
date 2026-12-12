import { Button } from "tdesign-react/lib";
import { ArrowRightUpIcon, InternetIcon } from "tdesign-icons-react";

export default function WebVpnLink({ action = false }: { action?: boolean }) {
  const url = "https://webvpn.dlut.edu.cn/";
  return action ? (
    <Button href={url} target="_blank" rel="noopener noreferrer" theme="primary">打开 WebVPN</Button>
  ) : (
    <a href={url} target="_blank" rel="noopener noreferrer" title="校外访问 · 在新标签页打开大工 WebVPN" className="vpn-link">
      <InternetIcon size={18} />WebVPN<ArrowRightUpIcon size={14} />
    </a>
  );
}
