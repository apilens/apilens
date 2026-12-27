import { Accordion, Accordions } from "fumadocs-ui/components/accordion";
import { Callout } from "fumadocs-ui/components/callout";
import { Card, Cards } from "fumadocs-ui/components/card";
import { Step as FumaStep, Steps } from "fumadocs-ui/components/steps";
import { Tab as FumaTab, Tabs as FumaTabs } from "fumadocs-ui/components/tabs";
import defaultMdxComponents from "fumadocs-ui/mdx";
import {
  ChartLine,
  Cloud,
  Code,
  Feather,
  FlaskConical,
  type LucideIcon,
  Network,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  Zap,
} from "lucide-react";
import type { MDXComponents } from "mdx/types";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";

// The pages were written for Mintlify. These components keep its MDX
// vocabulary (Note, Step title, Tab title, Frame, CardGroup, ...) working on
// Fumadocs, so the content did not have to be rewritten.

const cardIcons: Record<string, LucideIcon> = {
  bolt: Zap,
  "chart-line": ChartLine,
  cloud: Cloud,
  code: Code,
  "diagram-project": Network,
  feather: Feather,
  flask: FlaskConical,
  "node-js": Code,
  python: Code,
  "shield-halved": ShieldCheck,
  sliders: SlidersHorizontal,
  star: Star,
};

function iconFor(name: unknown): ReactNode {
  if (typeof name !== "string") return name as ReactNode;
  const Icon = cardIcons[name];
  return Icon ? <Icon /> : undefined;
}

type CalloutProps = { title?: ReactNode; children?: ReactNode };

const callout = (type: "info" | "warn" | "error" | "success" | "idea") =>
  function MintlifyCallout({ title, children }: CalloutProps) {
    return (
      <Callout type={type} title={title}>
        {children}
      </Callout>
    );
  };

function Step({ title, children }: { title?: ReactNode; children?: ReactNode }) {
  return (
    <FumaStep>
      {title ? <h3>{title}</h3> : null}
      {children}
    </FumaStep>
  );
}

type TabProps = { title?: string; value?: string; children?: ReactNode };

function Tab({ title, value, children }: TabProps) {
  return <FumaTab value={value ?? title}>{children}</FumaTab>;
}

function Tabs({ children }: { children?: ReactNode }) {
  const items = Children.toArray(children)
    .filter((child): child is ReactElement<TabProps> => isValidElement(child))
    .map((child) => child.props.value ?? child.props.title ?? "");
  return <FumaTabs items={items}>{children}</FumaTabs>;
}

function MintlifyCard({
  icon,
  title,
  href,
  children,
}: {
  icon?: string;
  title: ReactNode;
  href?: string;
  children?: ReactNode;
}) {
  return (
    <Card icon={iconFor(icon)} title={title} href={href}>
      {children}
    </Card>
  );
}

function CardGroup({ cols, children }: { cols?: number; children?: ReactNode }) {
  return <Cards className={cols === 3 ? "lg:grid-cols-3" : undefined}>{children}</Cards>;
}

function MintlifyAccordion({
  title,
  defaultOpen: _defaultOpen,
  icon: _icon,
  children,
}: {
  title: ReactNode;
  defaultOpen?: boolean;
  icon?: string;
  children?: ReactNode;
}) {
  return <Accordion title={title}>{children}</Accordion>;
}

function AccordionGroup({ children }: { children?: ReactNode }) {
  return <Accordions multiple>{children}</Accordions>;
}

/**
 * A screenshot in the reader's theme: `src` is the light picture and the dark one sits beside it as
 * `<name>-dark.png`. Both are rendered and CSS shows one (`.dark` on <html>, set by the theme toggle),
 * so it switches instantly and works without JavaScript. scripts/check-images.mjs fails the build when
 * a dark picture is missing.
 */
function ThemeImage({ src, alt }: { src: string; alt: string }) {
  const dark = src.replace(/\.png$/, "-dark.png");
  return (
    <>
      <img src={src} alt={alt} className="dark:hidden" decoding="async" />
      <img src={dark} alt={alt} className="hidden dark:block" decoding="async" />
    </>
  );
}

function Frame({ caption, children }: { caption?: ReactNode; children?: ReactNode }) {
  return (
    <figure className="not-prose my-6 overflow-hidden rounded-xl border bg-fd-card p-2">
      <div className="[&_img]:rounded-lg [&_img]:m-0">{children}</div>
      {caption ? (
        <figcaption className="px-2 pt-2 text-center text-sm text-fd-muted-foreground">
          {caption}
        </figcaption>
      ) : null}
    </figure>
  );
}

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    Note: callout("info"),
    Info: callout("info"),
    Tip: callout("idea"),
    Check: callout("success"),
    Warning: callout("warn"),
    Danger: callout("error"),
    Steps,
    Step,
    Tabs,
    Tab,
    Card: MintlifyCard,
    CardGroup,
    Accordion: MintlifyAccordion,
    AccordionGroup,
    Frame,
    ThemeImage,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
