import { describe, expect, it } from "vitest";

import { maskAttributes, noCssImages, type AttributeRules, type Maskable } from "../src/replay-mask";

const blocked: AttributeRules = { text: false, media: true, styleText: (id) => id === 7 };
const open: AttributeRules = { text: false, media: false, styleText: (id) => id === 7 };

describe("images named in CSS", () => {
  it("replaces every image with none", () => {
    expect(noCssImages(".a{background:url(/me.png) center}.b{background-image:url('x y.jpg'),url(\"z.webp\")}")).toBe(
      ".a{background:none center}.b{background-image:none,none}",
    );
    expect(noCssImages(".a{list-style-image:URL(/dot.svg);mask-image:url(data:image/png;base64,AAAA)}")).toBe(".a{list-style-image:none;mask-image:none}");
  });

  it("keeps fonts, imported stylesheets and references into the page", () => {
    const css = '@import url("/base.css");@font-face{font-family:Icons;src:url(/icons.woff2) format("woff2")}.a{clip-path:url(#clip);filter:url("#blur")}';
    expect(noCssImages(css)).toBe(css);
    expect(noCssImages(`${css}.b{background:url(/me.png)}@font-face{src:url(/b.woff)}.c{content:url(/c.png)}`)).toBe(
      `${css}.b{background:none}@font-face{src:url(/b.woff)}.c{content:none}`,
    );
  });

  it("returns CSS that names no URL as it is", () => {
    const css = ".a{color:red}";
    expect(noCssImages(css)).toBe(css);
  });
});

describe("stylesheets in a recording", () => {
  const sheet = ".hero{background:url(/me.png)}";

  it("strips the images of a stylesheet in a snapshot", () => {
    const link = { type: 2, id: 2, tagName: "link", attributes: { rel: "stylesheet", _cssText: sheet }, childNodes: [] };
    const style = { type: 2, id: 3, tagName: "style", attributes: {}, childNodes: [{ type: 3, id: 4, textContent: sheet }] };
    const text = { type: 3, id: 5, textContent: "url(/me.png) is how CSS names an image" };
    const event = { type: 2, data: { node: { type: 0, id: 1, childNodes: [link, style, text] } } };
    maskAttributes(event as Maskable, blocked);
    expect(link.attributes._cssText).toBe(".hero{background:none}");
    expect(style.childNodes[0].textContent).toBe(".hero{background:none}");
    // Text of the page is not CSS.
    expect(text.textContent).toContain("url(/me.png)");
  });

  it("strips the images of a stylesheet that arrives or changes later", () => {
    const event = {
      type: 3,
      data: {
        source: 0,
        adds: [{ node: { type: 3, id: 7, textContent: sheet } }, { node: { type: 3, id: 8, textContent: sheet } }],
        texts: [
          { id: 7, value: sheet },
          { id: 8, value: sheet },
        ],
        attributes: [{ id: 2, attributes: { _cssText: sheet } }],
      },
    };
    maskAttributes(event as Maskable, blocked);
    expect(event.data.adds[0].node.textContent).toBe(".hero{background:none}");
    expect(event.data.texts[0].value).toBe(".hero{background:none}");
    expect(event.data.attributes[0].attributes._cssText).toBe(".hero{background:none}");
    // Node 8 is text of the page, not of a style element.
    expect(event.data.adds[1].node.textContent).toBe(sheet);
    expect(event.data.texts[1].value).toBe(sheet);
  });

  it("strips the images of rules the page adds from script", () => {
    const rule = { type: 3, data: { source: 8, adds: [{ rule: sheet, index: 0 }], replaceSync: sheet } };
    const declaration = { type: 3, data: { source: 13, set: { property: "background", value: "url(/me.png) center", priority: "" } } };
    const adopted = { type: 3, data: { source: 15, styles: [{ styleId: 1, rules: [{ rule: sheet, index: 0 }] }] } };
    for (const event of [rule, declaration, adopted]) maskAttributes(event as Maskable, blocked);
    expect(rule.data.adds[0].rule).toBe(".hero{background:none}");
    expect(rule.data.replaceSync).toBe(".hero{background:none}");
    expect(declaration.data.set.value).toBe("none center");
    expect(adopted.data.styles[0].rules[0].rule).toBe(".hero{background:none}");
  });

  it("leaves stylesheets alone when media is not blocked", () => {
    const link = { type: 2, id: 2, tagName: "link", attributes: { _cssText: sheet }, childNodes: [] };
    const snapshot = { type: 2, data: { node: { type: 0, id: 1, childNodes: [link] } } };
    const rule = { type: 3, data: { source: 8, adds: [{ rule: sheet, index: 0 }] } };
    const change = { type: 3, data: { source: 0, texts: [{ id: 7, value: sheet }] } };
    for (const event of [snapshot, rule, change]) maskAttributes(event as Maskable, open);
    expect(JSON.stringify([snapshot, rule, change]).split("url(/me.png)").length - 1).toBe(3);
  });
});
