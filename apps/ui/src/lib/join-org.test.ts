import { describe, expect, it } from "vitest";
import { joinError } from "./join-org";

describe("joinError", () => {
  it("names the organization when it can no longer be joined, without the removed email-domain join", () => {
    expect(joinError("forbidden", "Globex")).not.toMatch(/domain/i);
    expect(joinError("forbidden", "Globex")).toContain("You can no longer join Globex.");
    expect(joinError("not_found", "Globex")).toContain("You can no longer join Globex.");
  });

  it("maps transport failures and anything else", () => {
    expect(joinError("unavailable", "Globex")).toBe("We couldn’t reach APILens. Check your connection and try again.");
    expect(joinError("server_error", "Globex")).toBe("Something went wrong. Try again in a moment.");
  });
});
