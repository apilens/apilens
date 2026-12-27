import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import("next").NextConfig} */
const config = {
  reactStrictMode: true,
  // The search route builds the page tree at request time, which reads the generated
  // OpenAPI file; ship it with every server function.
  outputFileTracingIncludes: { "/**": ["./openapi/**"] },
  // Old Mintlify URLs, kept so existing links still land.
  async redirects() {
    return [
      // The self-host installer: `curl -fsSL https://docs.apilens.ai/install.sh | sh`.
      // Temporary (307), so the target can move; curl -L follows it.
      {
        source: "/install.sh",
        destination: "https://raw.githubusercontent.com/apilens/apilens/main-sandbox/deploy/install.sh",
        permanent: false,
      },
      { source: "/customer/troubleshooting", destination: "/support/troubleshooting", permanent: true },
      { source: "/sdk/python-setup", destination: "/sdk-reference/python-configuration", permanent: true },
      { source: "/customer/create-your-first-app", destination: "/getting-started/quickstart", permanent: true },
      { source: "/customer/monitor-endpoints-and-logs", destination: "/dashboard/explore", permanent: true },
      { source: "/customer/introduction", destination: "/getting-started/introduction", permanent: true },
      { source: "/customer/sign-in-and-access", destination: "/auth/passwordless-and-password", permanent: true },
      { source: "/sdk/building-an-sdk", destination: "/ingest/ingest-api", permanent: true },
      { source: "/getting-started/architecture", destination: "/getting-started/how-it-works", permanent: true },
      { source: "/dashboard/request-logs", destination: "/dashboard/explore", permanent: true },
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
