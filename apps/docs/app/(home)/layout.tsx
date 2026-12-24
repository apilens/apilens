import { HomeLayout } from "fumadocs-ui/layouts/home";
import { baseOptions } from "@/lib/layout.shared";

export default function Layout({ children }: LayoutProps<"/">) {
  const base = baseOptions();
  return (
    <HomeLayout
      {...base}
      links={[{ text: "Documentation", url: "/getting-started/introduction" }, ...(base.links ?? [])]}
    >
      {children}
    </HomeLayout>
  );
}
