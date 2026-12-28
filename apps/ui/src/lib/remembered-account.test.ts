import { describe, expect, it } from "vitest";
import {
  REMEMBERED_ACCOUNT_KEY,
  emailInitials,
  fitsMaskedEmail,
  MAX_REMEMBERED_ACCOUNTS,
  canRemoveAccounts,
  forgetAccount,
  readRememberedAccount,
  readRememberedAccounts,
  relativeDay,
  renameRememberedAccount,
  rememberAccount,
  rememberPasskeySignIn,
} from "./remembered-account";

function memory() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const blocked = {
  getItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
  setItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
  removeItem: () => {
    throw new DOMException("denied", "SecurityError");
  },
};

describe("remembered account storage", () => {
  it("round-trips email and timestamp, and 'Not you?' forgets it", () => {
    const s = memory();
    expect(readRememberedAccount(s)).toBeNull();
    rememberAccount("  ada@example.com ", undefined, 1_700_000_000_000, s);
    expect(readRememberedAccount(s)).toEqual({ email: "ada@example.com", at: 1_700_000_000_000 });
    forgetAccount(undefined, s);
    expect(readRememberedAccount(s)).toBeNull();
  });

  it("remembers how the account signed in", () => {
    const s = memory();
    rememberAccount("ada@example.com", "passkey", 1, s);
    expect(readRememberedAccount(s)).toEqual({ email: "ada@example.com", at: 1, method: "passkey" });
    rememberAccount("ada@example.com", "email", 2, s);
    expect(readRememberedAccount(s)?.method).toBe("email");
  });

  it("keeps the account but drops a method it does not know", () => {
    const s = memory();
    s.m.set(REMEMBERED_ACCOUNT_KEY, '{"email":"ada@example.com","at":1,"method":"carrier-pigeon"}');
    expect(readRememberedAccount(s)).toEqual({ email: "ada@example.com", at: 1 });
  });

  it("remembers up to three accounts, newest first (D5)", () => {
    const s = memory();
    rememberAccount("a@example.com", "email", 1, s);
    rememberAccount("b@example.com", "passkey", 2, s);
    rememberAccount("c@example.com", "email", 3, s);
    expect(readRememberedAccounts(s).map((a) => a.email)).toEqual(["c@example.com", "b@example.com", "a@example.com"]);
    rememberAccount("d@example.com", "email", 4, s);
    expect(readRememberedAccounts(s).map((a) => a.email)).toEqual(["d@example.com", "c@example.com", "b@example.com"]);
    expect(MAX_REMEMBERED_ACCOUNTS).toBe(3);
  });

  it("moves an account signing in again to the front, once", () => {
    const s = memory();
    rememberAccount("a@example.com", "email", 1, s);
    rememberAccount("b@example.com", "email", 2, s);
    rememberAccount("A@Example.com", "passkey", 3, s);
    expect(readRememberedAccounts(s)).toEqual([
      { email: "A@Example.com", at: 3, method: "passkey" },
      { email: "b@example.com", at: 2, method: "email" },
    ]);
  });

  it("reads an older build's single account as a list of one, and skips bad entries", () => {
    const s = memory();
    s.m.set(REMEMBERED_ACCOUNT_KEY, '{"email":"ada@example.com","at":1}');
    expect(readRememberedAccounts(s)).toEqual([{ email: "ada@example.com", at: 1 }]);
    s.m.set(REMEMBERED_ACCOUNT_KEY, '[{"email":"ada@example.com","at":1},{"email":"junk"},7]');
    expect(readRememberedAccounts(s)).toEqual([{ email: "ada@example.com", at: 1 }]);
  });

  it("removes one account from this device and keeps the rest in order (E2)", () => {
    const s = memory();
    rememberAccount("a@example.com", "email", 1, s);
    rememberAccount("b@example.com", "email", 2, s);
    rememberAccount("c@example.com", "email", 3, s);
    forgetAccount("B@example.com", s);
    expect(readRememberedAccounts(s).map((a) => a.email)).toEqual(["c@example.com", "a@example.com"]);
    forgetAccount("c@example.com", s);
    forgetAccount("a@example.com", s);
    expect(readRememberedAccounts(s)).toEqual([]);
    expect(s.m.has(REMEMBERED_ACCOUNT_KEY)).toBe(false);
  });

  it("offers removal only with several accounts (76:134 vs E1)", () => {
    const one = [{ email: "a@example.com", at: 1 }];
    expect(canRemoveAccounts([])).toBe(false);
    expect(canRemoveAccounts(one)).toBe(false);
    expect(canRemoveAccounts([...one, { email: "b@example.com", at: 2 }])).toBe(true);
  });

  it("follows an email change in place", () => {
    const s = memory();
    rememberAccount("a@example.com", "passkey", 1, s);
    rememberAccount("b@example.com", "email", 2, s);
    renameRememberedAccount("A@example.com", "new@example.com", s);
    expect(readRememberedAccounts(s)).toEqual([
      { email: "b@example.com", at: 2, method: "email" },
      { email: "new@example.com", at: 1, method: "passkey" },
    ]);
    renameRememberedAccount("nobody@example.com", "x@example.com", s);
    expect(readRememberedAccounts(s)).toHaveLength(2);
  });

  it("falls back to nothing when storage is blocked", () => {
    expect(() => rememberAccount("ada@example.com", "email", 1, blocked)).not.toThrow();
    expect(readRememberedAccount(blocked)).toBeNull();
    expect(() => forgetAccount(undefined, blocked)).not.toThrow();
    expect(() => forgetAccount("ada@example.com", blocked)).not.toThrow();
    expect(readRememberedAccount(null)).toBeNull();
  });

  it("falls back to nothing without a window (server render)", () => {
    expect(readRememberedAccount()).toBeNull();
    expect(() => rememberAccount("ada@example.com")).not.toThrow();
  });

  it.each(["{nope", "null", "[]", '{"email":"ada"}', '{"email":"a@b.co"}', '{"email":"a@b.co","at":"x"}', '{"email":1,"at":1}'])(
    "ignores a malformed value %s",
    (raw) => {
      const s = memory();
      s.m.set(REMEMBERED_ACCOUNT_KEY, raw);
      expect(readRememberedAccount(s)).toBeNull();
    },
  );

  it("ignores a blank email", () => {
    const s = memory();
    rememberAccount("   ", "email", 1, s);
    expect(s.m.size).toBe(0);
  });
});

describe("rememberPasskeySignIn", () => {
  it("a passkey stored on this device makes Continue open it next time", () => {
    const s = memory();
    rememberPasskeySignIn(" neel@acme.dev ", true, 5, s);
    expect(readRememberedAccounts(s)).toEqual([{ email: "neel@acme.dev", at: 5, method: "passkey", onDevice: true }]);
  });

  it("a phone or security-key passkey is remembered as a sign-in only", () => {
    const s = memory();
    rememberAccount("neel@acme.dev", "email", 1, s);
    rememberPasskeySignIn("neel@acme.dev", false, 5, s);
    expect(readRememberedAccounts(s)).toEqual([{ email: "neel@acme.dev", at: 5 }]);
  });

  it("a passkey entry from before onDevice was known reads without it", () => {
    const s = memory();
    s.setItem(REMEMBERED_ACCOUNT_KEY, JSON.stringify([{ email: "neel@acme.dev", at: 1, method: "passkey" }]));
    expect(readRememberedAccounts(s)).toEqual([{ email: "neel@acme.dev", at: 1, method: "passkey" }]);
  });

  it("an email sign-in afterwards drops the on-device shortcut", () => {
    const s = memory();
    rememberPasskeySignIn("neel@acme.dev", true, 1, s);
    rememberAccount("neel@acme.dev", "email", 2, s);
    expect(readRememberedAccounts(s)).toEqual([{ email: "neel@acme.dev", at: 2, method: "email" }]);
  });
});

describe("relativeDay", () => {
  const now = new Date(2026, 10, 4, 10, 0).getTime();
  const at = (y: number, mo: number, d: number, h = 12) => new Date(y, mo, d, h).getTime();

  it.each([
    [at(2026, 10, 4, 1), "today"],
    [at(2026, 10, 4, 23), "today"],
    [at(2026, 10, 3, 23), "yesterday"],
    [at(2026, 10, 1), "3 days ago"],
    [at(2026, 9, 22), "13 days ago"],
    [at(2026, 9, 21), "2 weeks ago"],
    [at(2026, 8, 20), "6 weeks ago"],
    [at(2026, 8, 1), "2 months ago"],
    [at(2026, 4, 4), "6 months ago"],
    [at(2025, 10, 4), "1 year ago"],
    [at(2023, 10, 1), "3 years ago"],
  ])("%s → %s", (t, want) => {
    expect(relativeDay(t, now)).toBe(want);
  });
});

describe("emailInitials", () => {
  it.each([
    ["amit.mehta@motadata.com", "AM"],
    ["neel@example.com", "NE"],
    ["a@example.com", "A"],
    ["j_doe+x@example.com", "JD"],
    ["n***@example.com", "N"],
  ])("%s → %s", (email, want) => {
    expect(emailInitials(email)).toBe(want);
  });
});

describe("fitsMaskedEmail", () => {
  it("matches the first letter and the domain of a masked address, ignoring case", () => {
    expect(fitsMaskedEmail("wrong.1@example.com", "w***@example.com")).toBe(true);
    expect(fitsMaskedEmail("Wrong.1@Example.com", "w***@example.com")).toBe(true);
  });
  it("rejects another account", () => {
    expect(fitsMaskedEmail("exist.1@example.com", "w***@example.com")).toBe(false);
    expect(fitsMaskedEmail("wrong.1@other.com", "w***@example.com")).toBe(false);
  });
});
