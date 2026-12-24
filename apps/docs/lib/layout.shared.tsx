import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { appName, links } from "./shared";

function Wordmark() {
  return (
    <span className="inline-flex items-center gap-2">
      <img src="/brand/eagle-light-64.png" alt="" width={24} height={24} className="dark:hidden" />
      <img
        src="/brand/eagle-dark-64.png"
        alt=""
        width={24}
        height={24}
        className="hidden dark:block"
      />
      <span className="font-wordmark text-lg font-bold">{appName}</span>
    </span>
  );
}

export function baseOptions(): BaseLayoutProps {
  return {
    nav: { title: <Wordmark />, url: "/" },
    githubUrl: links.github,
    links: [
      { text: "Website", url: links.website, external: true },
      { text: "Discord", url: links.discord, external: true },
      { type: "button", text: "Open app", url: links.app, external: true },
    ],
  };
}
