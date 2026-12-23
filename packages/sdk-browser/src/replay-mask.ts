/**
 * What the recorder's own masking leaves readable: attributes that carry text
 * (a placeholder, a tooltip, a button's label), the name of a chosen file, and
 * images named in CSS: an inline style, a stylesheet, a rule the page adds
 * later. They are rewritten in each event before it is kept.
 */

/** An element as the recorder writes it. */
interface Recorded {
  type?: number;
  id?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  textContent?: unknown;
  childNodes?: Recorded[];
}

/** A rule of a stylesheet as the recorder writes it. */
interface RecordedRule {
  rule?: unknown;
}

/** The part of a snapshot or a DOM change this module reads. */
export interface Maskable {
  type: number;
  data?: {
    source?: number;
    node?: unknown;
    adds?: Array<{ node?: unknown; rule?: unknown }>;
    texts?: Array<{ id?: number; value?: unknown }>;
    attributes?: Array<{ id?: number; attributes?: Record<string, unknown> }>;
    /** A stylesheet replaced as a whole. */
    replace?: unknown;
    replaceSync?: unknown;
    /** One property set on a rule. */
    set?: { value?: unknown };
    /** Stylesheets a document or a shadow root adopted. */
    styles?: Array<{ rules?: RecordedRule[] }>;
  };
}

export interface AttributeRules {
  /** Text is masked: so are the attributes that carry text. */
  text: boolean;
  /** Media is blocked: so are the images CSS names. */
  media: boolean;
  /** Whether the element's text was asked to stay readable. */
  unmasked?(el: Element): boolean;
  /** Masks what the app's patterns match in text that stays readable. */
  scrub?(text: string): string;
  /** The page's element behind a recorded id, when the recorder can tell. */
  element?(id: number): Element | undefined;
  /** Whether the recorded id is the text of a `<style>` element. */
  styleText?(id: number): boolean;
}

const TEXT_ATTRIBUTES = ["placeholder", "title", "aria-label"];
const BUTTON_TYPE = /^(submit|button|reset)$/i;
const CSS_URL = /url\((?:[^)"']|"[^"]*"|'[^']*')*\)/gi;

export const stars = (text: string): string => text.replace(/\S/g, "*");

/** Masks whatever one of the patterns matches; nothing when there are none. */
export function scrubber(patterns: RegExp[] | undefined): ((text: string) => string) | undefined {
  if (!patterns || !patterns.length) return undefined;
  // Every match, from the start of the text, whatever flags the app gave.
  const all = patterns.map((p) => new RegExp(p.source, p.flags.replace(/[gy]/g, "") + "g"));
  return (text) => all.reduce((out, p) => out.replace(p, stars), text);
}

/** Whether the element, or one above it, matches. A shadow root counts as inside its host. */
export function isWithin(el: Element, selector: string): boolean {
  for (let at: Element | undefined = el; at; at = (at.getRootNode() as ShadowRoot).host) {
    if (at.closest(selector)) return true;
  }
  return false;
}

/**
 * Whether the element's text was asked to stay readable. The closest mark
 * wins: what is marked private inside an unmasked element stays masked, and so
 * does an element that is marked both ways. A selector that is not one unmasks
 * nothing.
 */
export function isUnmasked(el: Element | null, unmask: string | undefined, mask: string): boolean {
  if (!unmask || !el) return false;
  try {
    const open = el.closest(unmask);
    const shut = el.closest(mask);
    return !!open && (!shut || (shut !== open && shut.contains(open)));
  } catch {
    return false;
  }
}

/** What CSS keeps of its URLs: fonts, imported stylesheets and references into the page itself. */
const CSS_KEPT = /@font-face\s*\{[^}]*\}|@import\b[^;]*;/gi;
const LOCAL_REF = /^url\(\s*["']?#/i;

const noImage = (url: string): string => (LOCAL_REF.test(url) ? url : "none");

/**
 * CSS without the images it names: every `url()` becomes `none`. A font, an
 * imported stylesheet and a reference to something in the page (`url(#clip)`)
 * are not images and stay.
 */
export function noCssImages(css: string): string {
  if (!/url\(/i.test(css)) return css;
  let out = "";
  let last = 0;
  CSS_KEPT.lastIndex = 0;
  for (let kept = CSS_KEPT.exec(css); kept; kept = CSS_KEPT.exec(css)) {
    out += css.slice(last, kept.index).replace(CSS_URL, noImage) + kept[0];
    last = kept.index + kept[0].length;
  }
  return out + css.slice(last).replace(CSS_URL, noImage);
}

const noUrl = (value: unknown): unknown => (typeof value === "string" ? noCssImages(value) : value);

function noRuleImages(rules: RecordedRule[] | undefined): void {
  for (const r of rules || []) if (r && typeof r.rule === "string") r.rule = noCssImages(r.rule);
}

function maskElement(tag: string, type: unknown, attributes: Record<string, unknown>, el: Element | undefined, rules: AttributeRules): void {
  const input = tag === "input";
  // A file input's value is the name of a file on the person's machine.
  if (input && /^file$/i.test(String(type)) && "value" in attributes) attributes.value = "";
  // A stylesheet the recorder read into the element.
  if (rules.media && typeof attributes._cssText === "string") attributes._cssText = noCssImages(attributes._cssText);
  if (rules.media && "style" in attributes) {
    const style = attributes.style;
    if (style && typeof style === "object") {
      // A change to single properties: each is a value, or a value and its priority.
      const properties = style as Record<string, unknown>;
      for (const name of Object.keys(properties)) {
        const value = properties[name];
        properties[name] = Array.isArray(value) ? value.map(noUrl) : noUrl(value);
      }
    } else {
      attributes.style = noUrl(style);
    }
  }
  const readable = !rules.text || !!(el && rules.unmasked && rules.unmasked(el));
  const mask = readable ? rules.scrub : stars;
  if (!mask) return;
  for (const name of TEXT_ATTRIBUTES) {
    if (typeof attributes[name] === "string") attributes[name] = mask(attributes[name] as string);
  }
  // A button made of an input shows its value as its label.
  if (input && BUTTON_TYPE.test(String(type)) && typeof attributes.value === "string") attributes.value = mask(attributes.value);
}

function maskTree(root: unknown, rules: AttributeRules): void {
  const stack: unknown[] = [root];
  while (stack.length) {
    const node = stack.pop() as Recorded | undefined;
    if (!node || typeof node !== "object") continue;
    // The text of a `<style>` element, added with it or on its own.
    if (rules.media && node.type === 3 && typeof node.textContent === "string" && typeof node.id === "number" && rules.styleText && rules.styleText(node.id)) {
      node.textContent = noCssImages(node.textContent);
    }
    if (rules.media && node.tagName && String(node.tagName).toLowerCase() === "style" && Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) if (child && typeof child.textContent === "string") child.textContent = noCssImages(child.textContent);
    }
    if (node.tagName && node.attributes) {
      const el = rules.element && typeof node.id === "number" ? rules.element(node.id) : undefined;
      maskElement(String(node.tagName).toLowerCase(), node.attributes.type, node.attributes, el, rules);
    }
    if (Array.isArray(node.childNodes)) for (const child of node.childNodes) stack.push(child);
  }
}

/**
 * Rewrites, in place, what a full snapshot (2) or a DOM change (3, source 0) would show of masked attributes,
 * and what a change to a stylesheet (3, sources 8, 13 and 15) would show of blocked images.
 */
export function maskAttributes(event: Maskable, rules: AttributeRules): void {
  const data = event.data;
  if (!data) return;
  if (event.type === 2) return maskTree(data.node, rules);
  if (event.type !== 3) return;
  if (rules.media && data.source === 8) {
    noRuleImages(data.adds);
    data.replace = noUrl(data.replace);
    data.replaceSync = noUrl(data.replaceSync);
    return;
  }
  if (rules.media && data.source === 13) {
    if (data.set) data.set.value = noUrl(data.set.value);
    return;
  }
  if (rules.media && data.source === 15) {
    for (const sheet of data.styles || []) noRuleImages(sheet && sheet.rules);
    return;
  }
  if (data.source !== 0) return;
  for (const added of data.adds || []) maskTree(added && added.node, rules);
  if (rules.media && rules.styleText) {
    for (const text of data.texts || []) {
      if (text && typeof text.id === "number" && typeof text.value === "string" && rules.styleText(text.id)) text.value = noCssImages(text.value);
    }
  }
  for (const change of data.attributes || []) {
    if (!change || !change.attributes) continue;
    const el = rules.element && typeof change.id === "number" ? rules.element(change.id) : undefined;
    // A change names no tag: the page's element says what it is.
    const tag = el ? el.tagName.toLowerCase() : "";
    maskElement(tag, el ? el.getAttribute("type") : undefined, change.attributes, el, rules);
  }
}
