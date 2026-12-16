import Image from "next/image";
import { Suspense } from "react";
import icon from "@/app/icon.svg";
import SignInForm from "@/features/site/sign-in/sign-in-form";
import styles from "@/features/site/sign-in/sign-in.module.css";

export const metadata = { title: "工具箱账号" };

export default function SignIn() {
  return (
    <main className="grid min-h-dvh place-items-center px-4 py-6">
      <section aria-labelledby="toolbox-title"
        className="surface w-full max-w-[440px] overflow-hidden rounded-2xl shadow-[0_12px_48px_rgba(17,43,85,0.07)]">
        <header className={styles.banner}>
          <Image src={icon} alt="" width={42} height={42} unoptimized />
          <div>
            <h1 id="toolbox-title" className="text-[22px] font-bold leading-7">大工工具箱</h1>
            <p className="mt-1 text-sm text-secondary">开发区校区</p>
          </div>
        </header>
        <div className="px-5 py-6 sm:px-9 sm:py-8">
          <Suspense><SignInForm /></Suspense>
        </div>
      </section>
    </main>
  );
}
