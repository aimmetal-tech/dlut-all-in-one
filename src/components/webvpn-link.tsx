export default function WebVpnLink({ action = false }: { action?: boolean }) {
  return (
    <a
      href="https://webvpn.dlut.edu.cn/"
      target="_blank"
      rel="noopener noreferrer"
      title="校外访问 · 在新标签页打开大工 WebVPN"
      className={action ? "button-primary" : "inline-flex items-center gap-1 py-2 text-[13px] font-medium text-brand hover:underline sm:text-sm"}
    >
      {!action && (
        <svg aria-hidden="true" className="mr-0.5 hidden size-[17px] sm:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
          <circle cx="12" cy="12" r="9.5" />
          <ellipse cx="12" cy="12" rx="4" ry="9.5" />
          <path d="M3 9h18M3 15h18" />
        </svg>
      )}
      {action ? "打开 WebVPN" : "WebVPN"}
      <svg aria-hidden="true" className="size-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.5 12.5 12 4M5 4h7v7" />
      </svg>
    </a>
  );
}
