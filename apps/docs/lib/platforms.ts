import { siNodedotjs, siOpenjdk, siPython } from "simple-icons";

export interface Framework {
  name: string;
  href: string;
}

export interface Platform {
  id: string;
  name: string;
  /** Simple Icons path (24×24 viewBox) and the brand colour it is drawn in. */
  icon?: { path: string; color: string };
  /** A platform without frameworks links straight to one page. */
  href?: string;
  frameworks: Framework[];
}

const guide = (name: string, slug: string): Framework => ({ name, href: `/setup-guides/${slug}` });

/** The SDKs the docs home lists, each with the frameworks it has a setup guide for. */
export const platforms: Platform[] = [
  {
    id: "python",
    name: "Python",
    icon: { path: siPython.path, color: `#${siPython.hex}` },
    frameworks: [
      guide("FastAPI", "fastapi"),
      guide("Django", "django"),
      guide("Flask", "flask"),
      guide("Starlette", "starlette"),
      guide("Litestar", "litestar"),
      guide("BlackSheep", "blacksheep"),
    ],
  },
  {
    id: "node",
    name: "Node.js",
    icon: { path: siNodedotjs.path, color: `#${siNodedotjs.hex}` },
    frameworks: [
      guide("Express", "express"),
      guide("Fastify", "fastify"),
      guide("NestJS", "nestjs"),
      guide("Koa", "koa"),
      guide("Hono", "hono"),
    ],
  },
  {
    id: "java",
    name: "Java",
    // The OpenJDK mark is black; Java's orange reads in both themes.
    icon: { path: siOpenjdk.path, color: "#ED8B00" },
    frameworks: [guide("Spring MVC", "spring-mvc"), guide("Spring WebFlux", "spring-webflux")],
  },
  {
    id: "other",
    name: "Other frameworks",
    href: "/setup-guides/other-frameworks",
    frameworks: [],
  },
];
