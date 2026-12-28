import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Chip, SaveBar, SettingRow, SettingsCard, Switch } from "./settings";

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

  it("a locked chip has no remove button; an own one does", () => {
    expect(html(createElement(Chip, { locked: true, children: "token" }))).not.toContain("<button");
    expect(html(createElement(Chip, { onRemove: () => {}, removeLabel: "Remove email", children: "email" }))).toContain('aria-label="Remove email"');
  });
});
