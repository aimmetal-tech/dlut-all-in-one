import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import AppShell from "@/components/app-shell";
import { SiteSession } from "@/components/site-session";
import { serverData, type SiteUser } from "@/api/server";

export default async function Dashboard({ children }: { children:React.ReactNode }) {
  const user = await serverData<SiteUser>("site/session");
  if (!user) redirect("/sign-in");
  const dark = (await cookies()).get("dlut-theme")?.value === "dark";
  return <div style={{display:"contents"}} data-site-user={user.id}>
    <SiteSession user={user}>
      <AppShell initialDark={dark}>{children}</AppShell>
    </SiteSession>
  </div>;
}
