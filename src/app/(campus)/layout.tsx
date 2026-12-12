export const dynamic = "force-dynamic";

export default function CampusLayout({ children }: { children: React.ReactNode }) {
  return <div className="campus-page">{children}</div>;
}
