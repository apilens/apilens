/**
 * What the recorder's own masking leaves readable: attributes that carry text
 * (a placeholder, a tooltip, a button's label), the name of a chosen file, and
 * images named in an inline style. They are rewritten in each event before it
 * is kept.
 */

/** An element as the recorder writes it. */
interface Recorded {
  type?: number;
  id?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: Recorded[];
}

/** The part of a snapshot or a DOM change this module reads. */
export interface Maskable {
  type: number;
  data?: {
    source?: number;
    node?: unknown;
    adds?: Array<{ node?: unknown }>;
    attributes?: Array<{ id?: number; attributes?: Record<string, unknown> }>;
  };
}

export interface AttributeRules {
  /** Text is masked: so are the attributes that carry text. */
  text: boolean;
  /** Media is blocked: so are the images of an inline style. */
  media: boolean;
  /** Elements whose text stays readable, as a CSS selector. */
  unmask?: string;
  /** The page's element behind a recorded id, when the recorder can tell. */
  element?(id: number): Element | undefined;
}

const TEXT_ATTRIBUTES = ["placeholder", "title", "aria-label"];
const BUTTON_TYPE = /^(submit|button|reset)$/i;
const CSS_URL = /url\((?:[^)"']|"[^"]*"|'[^']*')*\)/gi;

export const stars = (text: string): string => text.replace(/\S/g, "*");

const noUrl = (value: unknown): unknown => (typeof value === "string" ? value.replace(CSS_URL, "none") : value);

function maskElement(tag: string, type: unknown, attributes: Record<string, unknown>, el: Element | undefined, rules: AttributeRules): void {
  const input = tag === "input";
  // A file input's value is the name of a file on the person's machine.
  if (input && /^file$/i.test(String(type)) && "value" in attributes) attributes.value = "";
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
  if (!rules.text) return;
  if (rules.unmask && el) {
    try {
      if (el.closest(rules.unmask)) return;
    } catch {
      // not a selector: nothing is unmasked
    }
  }
  for (const name of TEXT_ATTRIBUTES) {
    if (typeof attributes[name] === "string") attributes[name] = stars(attributes[name] as string);
  }
  // A button made of an input shows its value as its label.
  if (input && BUTTON_TYPE.test(String(type)) && typeof attributes.value === "string") attributes.value = stars(attributes.value);
}

function maskTree(root: unknown, rules: AttributeRules): void {
  const stack: unknown[] = [root];
  while (stack.length) {
    const node = stack.pop() as Recorded | undefined;
    if (!node || typeof node !== "object") continue;
    if (node.tagName && node.attributes) {
      const el = rules.element && typeof node.id === "number" ? rules.element(node.id) : undefined;
      maskElement(String(node.tagName).toLowerCase(), node.attributes.type, node.attributes, el, rules);
    }
    if (Array.isArray(node.childNodes)) for (const child of node.childNodes) stack.push(child);
  }
}

/** Rewrites, in place, what a full snapshot (2) or a DOM change (3, source 0) would show of masked attributes. */
export function maskAttributes(event: Maskable, rules: AttributeRules): void {
  const data = event.data;
  if (!data) return;
  if (event.type === 2) return maskTree(data.node, rules);
  if (event.type !== 3 || data.source !== 0) return;
  for (const added of data.adds || []) maskTree(added && added.node, rules);
  for (const change of data.attributes || []) {
    if (!change || !change.attributes) continue;
    const el = rules.element && typeof change.id === "number" ? rules.element(change.id) : undefined;
    // A change names no tag: the page's element says what it is.
    const tag = el ? el.tagName.toLowerCase() : "";
    maskElement(tag, el ? el.getAttribute("type") : undefined, change.attributes, el, rules);
  }
}
