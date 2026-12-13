import { describe, expect, it } from "vitest";
import type { InviteChip } from "./invite-input";
import { attentionLabel, chipReason, chipState, commonRole, readyChips, refusedChips, sendLabel, sendProblem, setAllRoles, teamSummary } from "./invite-team";

const chip = (email: string, role: InviteChip["role"] = "member", valid = true): InviteChip => ({ email, role, valid });
const members = new Set(["sana@acme.dev"]);

describe("chip states", () => {
  it("flags invalid red and existing members amber", () => {
    expect(chipState(chip("amit@acme.dev"), members)).toBe("ready");
    expect(chipState(chip("karan@acme", "member", false), members)).toBe("invalid");
    expect(chipState(chip("Sana@acme.dev"), members)).toBe("member");
    expect(chipReason(chip("karan@acme", "member", false), members, "Acme")).toBe("Not a valid email");
    expect(chipReason(chip("sana@acme.dev"), members, "Acme")).toBe("Already in Acme");
    expect(chipReason(chip("amit@acme.dev"), members, "Acme")).toBeNull();
  });
});

describe("teamSummary", () => {
  it("78:742: everyone ready, counted by role", () => {
    const chips = [chip("a@acme.dev"), chip("b@acme.dev", "admin"), chip("c@acme.dev")];
    expect(teamSummary(chips, members)).toEqual({ people: "3 people", detail: "2 Members, 1 Admin", attention: 0 });
  });

  it("108:1666: some need attention", () => {
    const chips = [chip("a@acme.dev"), chip("karan@acme", "member", false), chip("sana@acme.dev")];
    expect(teamSummary(chips, members)).toEqual({ people: "3 people", detail: "1 ready", attention: 2 });
    expect(attentionLabel(2)).toBe("2 need attention");
    expect(attentionLabel(1)).toBe("1 needs attention");
  });
});

describe("set all, send", () => {
  it("sets every role and knows when they agree", () => {
    const chips = setAllRoles([chip("a@acme.dev"), chip("b@acme.dev", "admin")], "viewer");
    expect(chips.map((c) => c.role)).toEqual(["viewer", "viewer"]);
    expect(commonRole(chips)).toBe("viewer");
    expect(commonRole([chip("a@acme.dev"), chip("b@acme.dev", "admin")])).toBeNull();
  });

  it("sends only the ready ones", () => {
    const chips = [chip("a@acme.dev"), chip("karan@acme", "member", false)];
    expect(readyChips(chips, members).map((c) => c.email)).toEqual(["a@acme.dev"]);
    expect(sendLabel(10)).toBe("Send 10 invitations");
    expect(sendLabel(1)).toBe("Send 1 invitation");
    expect(sendProblem(chips, members)).toBeNull();
    expect(sendProblem([chip("karan@acme", "member", false)], members)).toMatch(/^Nobody here/);
    expect(sendProblem([], members)).toBe("Enter at least one email address.");
  });

  it("keeps the refused ones after sending, flagged", () => {
    const chips = [chip("a@acme.dev"), chip("b@acme.dev"), chip("c@acme")];
    const left = refusedChips(
      chips,
      [
        { email: "a@acme.dev", status: "invited" },
        { email: "b@acme.dev", status: "already_member" },
        { email: "c@acme", status: "invalid_email" },
      ],
      "Acme",
    );
    expect(left).toEqual([
      { email: "b@acme.dev", role: "member", valid: true, problem: "Already in Acme" },
      { email: "c@acme", role: "member", valid: false },
    ]);
  });
});
