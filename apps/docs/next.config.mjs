import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import("next").NextConfig} */
const config = {
  reactStrictMode: true,
  // Old Mintlify URLs, kept so existing links still land.
  async redirects() {
    return [
      { source: "/getting-started/introduction", destination: "/", permanent: true },
      { source: "/customer/troubleshooting", destination: "/support/troubleshooting", permanent: true },
      { source: "/sdk/python-setup", destination: "/sdk-reference/python-configuration", permanent: true },
      { source: "/customer/create-your-first-app", destination: "/getting-started/quickstart", permanent: true },
      { source: "/customer/monitor-endpoints-and-logs", destination: "/dashboard/request-logs", permanent: true },
      { source: "/customer/introduction", destination: "/", permanent: true },
      { source: "/customer/sign-in-and-access", destination: "/auth/passwordless-and-password", permanent: true },
      { source: "/sdk/building-an-sdk", destination: "/ingest/ingest-api", permanent: true },
      { source: "/getting-started/architecture", destination: "/getting-started/how-it-works", permanent: true },
    ];
  },
  // `/page.md` and `/page.txt` serve the page as Markdown (llms.txt, "Copy page").
  async rewrites() {
    return [
      { source: "/:path*.md", destination: "/llms.mdx/:path*.md" },
      { source: "/:path*.txt", destination: "/llms.mdx/:path*.txt" },
    ];
  },
};

export default withMDX(config);
