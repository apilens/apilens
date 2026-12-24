import { HomeLayout } from "fumadocs-ui/layouts/home";
import { baseOptions } from "@/lib/layout.shared";

export default function Layout({ children }: LayoutProps<"/">) {
  const base = baseOptions();
  return (
    <HomeLayout
      {...base}
      links={[
        { text: "Get Started", url: "/getting-started/introduction" },
        { text: "SDKs", url: "/setup-guides/fastapi" },
        { text: "API", url: "/ingest/ingest-api" },
        ...(base.links ?? []),
      ]}
    >
      {children}
    </HomeLayout>
  );
}
