import Image from "next/image";
import Link from "next/link";
import icon from "@/app/icon.svg";

export default function Header({ children }: { children?: React.ReactNode }) {
  return (
    <header className="border-b border-line">
      <div className="container-page flex h-[68px] items-center justify-between sm:h-20">
        <div className="flex items-center">
          <Link href="/" className="flex items-center gap-2 text-lg font-bold tracking-tight sm:gap-3 sm:text-[22px]">
            <Image src={icon} width={38} height={38} unoptimized className="size-8 sm:size-[38px]" alt="" />
            大工工具箱
          </Link>
          <span className="ml-3 flex items-center gap-1 border-l border-[#d8dfeb] pl-3 text-xs text-muted sm:ml-5 sm:pl-5 sm:text-[15px]">
            <svg aria-hidden="true" className="hidden size-[17px] sm:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 0 1 16 0Z" />
              <circle cx="12" cy="10" r="2.8" />
            </svg>
            开发区校区
          </span>
        </div>
        {children}
      </div>
    </header>
  );
}
