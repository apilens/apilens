import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Chip, SaveBar, Segmented, SettingRow, SettingsCard, Switch } from "./settings";

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("settings anatomy", () => {
  it("a card names itself by its title and keeps its anchor", () => {
    const out = html(createElement(SettingsCard, { title: "Danger zone", tone: "danger", id: "danger" }));
    expect(out).toContain('id="danger"');
    expect(out).toContain('aria-labelledby="danger-title"');
    expect(out).toContain("st-card--danger");
  });

  it("a row puts the label left and the control right, and ties a label to its input", () => {
    const out = html(createElement(SettingRow, { label: "Name", description: "Shown in lists.", htmlFor: "n" }, createElement("input", { id: "n" })));
    expect(out).toMatch(/<label class="st-row__label" for="n">Name<\/label>/);
    expect(out).toContain('class="st-row__control"');
  });

  it("a switch is a labelled role=switch", () => {
    const out = html(createElement(Switch, { on: true, label: "Headers", onChange: () => {} }));
    expect(out).toContain('role="switch"');
    expect(out).toContain('aria-checked="true"');
    expect(out).toContain('aria-label="Headers"');
  });

  it("the save bar shows only while something changed or after a save", () => {
    expect(html(createElement(SaveBar, { dirty: false, onDiscard: () => {} }))).toBe("");
    expect(html(createElement(SaveBar, { dirty: true, text: "2 unsaved changes", onDiscard: () => {} }))).toContain("2 unsaved changes");
    expect(html(createElement(SaveBar, { dirty: false, status: { tone: "ok", text: "Saved." }, onDiscard: () => {} }))).toContain("Saved.");
  });

  it("the save bar shows a failed save's error while the changes are still unsaved", () => {
    const out = html(createElement(SaveBar, { dirty: true, text: "1 unsaved change", status: { tone: "err", text: "Couldn’t save." }, onDiscard: () => {} }));
    expect(out).toContain("Couldn’t save.");
    expect(out).not.toContain("1 unsaved change");
    expect(out).toContain('type="submit"');
  });

  it("a row shows a lead before its text and an error its control can point at", () => {
    const out = html(
      createElement(SettingRow, { label: "Sample rate", lead: createElement("span", { className: "st-dot" }), error: "Use 0 to 100.", errorId: "rate-err" }),
    );
    expect(out).toMatch(/^<div class="st-row"><span class="st-row__lead"><span class="st-dot"><\/span><\/span>/);
    expect(out).toContain('<span class="st-field-err" id="rate-err">Use 0 to 100.</span>');
  });

  it("a segmented control is one Tab stop: only the picked option is focusable", () => {
    const options = [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
      { value: "c", label: "C" },
    ] as const;
    const out = html(createElement(Segmented<"a" | "b" | "c">, { label: "Pick", value: "b", options, onChange: () => {} }));
    expect(out).toContain('role="radiogroup"');
    expect(out.match(/tabindex="0"/g)).toHaveLength(1);
    expect(out.match(/tabindex="-1"/g)).toHaveLength(2);
    expect(out).toMatch(/aria-checked="true" tabindex="0"[^>]*>B</);
  });

  it("a locked chip has no remove button; an own one does", () => {
    expect(html(createElement(Chip, { locked: true, children: "token" }))).not.toContain("<button");
    expect(html(createElement(Chip, { onRemove: () => {}, removeLabel: "Remove email", children: "email" }))).toContain('aria-label="Remove email"');
  });
});
