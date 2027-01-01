import { describe, expect, it } from "vitest";
import { REQUIRED_SETUP_PATH, orgNames, passkeyRemovalBlocked, turnOffBlocked, requiredSetupNext, requiredSetupRedirect, requirementCopy, requiringOrgs } from "./two-factor-required";

const acme = { name: "Acme", slug: "acme", require_two_factor: true };
const globex = { name: "Globex", slug: "globex", require_two_factor: true };
const free = { name: "Initech", slug: "initech", require_two_factor: false };
const old = { name: "Old", slug: "old" };

describe("requiringOrgs", () => {
  it("keeps the organizations that require it, ignoring older servers' missing field", () => {
    expect(requiringOrgs([acme, free, old, globex]).map((o) => o.slug)).toEqual(["acme", "globex"]);
  });
});

describe("orgNames", () => {
  it("lists names in plain English", () => {
    expect(orgNames([acme])).toBe("Acme");
    expect(orgNames([acme, globex])).toBe("Acme and Globex");
    expect(orgNames([acme, globex, free])).toBe("Acme, Globex and Initech");
    expect(orgNames([])).toBe("Your organization");
  });
});

describe("requiredSetupNext", () => {
  it("keeps a same-origin path", () => {
    expect(requiredSetupNext("/projects/shop?x=1")).toBe("/projects/shop?x=1");
  });
  it("never continues off the origin (#1278 L1)", () => {
    for (const raw of ["//evil.com", "/\\evil.com", "/%5Cevil.com", "/%2Fevil.com", "https://evil.com", ["/a"], undefined]) {
      expect(requiredSetupNext(raw)).toBe("/");
    }
  });
  it("never continues back to the setup itself", () => {
    expect(requiredSetupNext(`${REQUIRED_SETUP_PATH}?next=/x`)).toBe("/");
  });
});

describe("requiredSetupRedirect", () => {
  it("sends a restricted session to the setup, keeping where it was going", () => {
    expect(requiredSetupRedirect({ two_factor_setup_required: true }, "/projects/shop?x=1")).toBe(
      `${REQUIRED_SETUP_PATH}?next=%2Fprojects%2Fshop%3Fx%3D1`,
    );
  });
  it("leaves unrestricted sessions, older servers and the setup page itself alone", () => {
    expect(requiredSetupRedirect({ two_factor_setup_required: false }, "/")).toBeNull();
    expect(requiredSetupRedirect({}, "/")).toBeNull();
    expect(requiredSetupRedirect({ two_factor_setup_required: true }, `${REQUIRED_SETUP_PATH}?next=/`)).toBeNull();
  });
  it("tells the setup when a recovery turned two-factor off (R10), then goes on to the app", () => {
    expect(requiredSetupRedirect({ two_factor_setup_required: true }, "/auth/recovery/done")).toBe(
      `${REQUIRED_SETUP_PATH}?reason=recovered&next=%2F`,
    );
    expect(requiredSetupRedirect({ two_factor_setup_required: false }, "/auth/recovery/done")).toBeNull();
  });
  it("never keeps an off-site next", () => {
    expect(requiredSetupRedirect({ two_factor_setup_required: true }, "//evil.example.com")).toBe(`${REQUIRED_SETUP_PATH}?next=%2F`);
    expect(requiredSetupRedirect({ two_factor_setup_required: true }, "/\\evil.example.com")).toBe(`${REQUIRED_SETUP_PATH}?next=%2F`);
  });
});

describe("requirementCopy", () => {
  it("names the organization after sign-in (O1)", () => {
    expect(requirementCopy([acme], 1)).toEqual({
      title: "Acme requires two-step verification",
      lead: "Acme asks every member to use an authenticator app when signing in. It takes about a minute.",
      chip: "Required by Acme",
      chipLine: null,
    });
  });
  it("says other organizations are not affected and agrees in number", () => {
    const c = requirementCopy([acme, globex, free], 3);
    expect(c.title).toBe("Acme and Globex require two-step verification");
    expect(c.chipLine).toBe("Other organizations you belong to are not affected.");
  });
  it("explains why after a recovery (R10)", () => {
    expect(requirementCopy([acme], 2, true)).toMatchObject({
      title: "Set up two-factor to continue",
      lead: "Acme requires two-step verification. You turned it off to recover your account, so set it up again on your new phone.",
      chipLine: "Other organizations you belong to are not affected.",
    });
  });
});

describe("last-factor rules", () => {
  it("blocks turning the app off only when it is the last factor of a required account", () => {
    expect(turnOffBlocked("Acme", 0)).toBe(true);
    expect(turnOffBlocked("Acme", 1)).toBe(false);
    expect(turnOffBlocked(null, 0)).toBe(false);
  });
  it("blocks removing the only passkey when there is no app", () => {
    expect(passkeyRemovalBlocked("Acme", false, 1)).toBe(true);
    expect(passkeyRemovalBlocked("Acme", false, 2)).toBe(false);
    expect(passkeyRemovalBlocked("Acme", true, 1)).toBe(false);
    expect(passkeyRemovalBlocked(null, false, 1)).toBe(false);
  });
});
