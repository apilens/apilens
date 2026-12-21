import { describe, expect, it } from "vitest";
import { type Suspect, dismissError, firstLine, frameSource, pullRequestOf, suspectAuthor, suspectCount, suspectHeadline, suspectLocation, suspectReason } from "./suspects";

const s: Suspect = {
  sha: "a41c9e2d0c",
  short_sha: "a41c9e2",
  message: "moved the lock before payment.capture() (#412)\n\nLonger body.",
  author_name: "dana",
  author_email: "dana@example.com",
  committed_at: "2026-12-14T02:41:00Z",
  files_changed: 2,
  path: "/app/inventory/reserve.py",
  line: 88,
  function: "reserve_stock",
  commit_path: "inventory/reserve.py",
  release_id: "r1",
  release_version: "v2.41.1",
  url: "https://github.com/acme/shop/commit/a41c9e2d0c",
  source: "release_commits",
};

describe("suspectHeadline", () => {
  it("names the pull request, the author and the frame", () => {
    expect(suspectHeadline(s)).toBe("#412 by dana · inventory/reserve.py:88");
  });
  it("falls back to the short sha, the email's name and the frame's path", () => {
    expect(suspectHeadline({ ...s, message: "fix", author_name: " ", commit_path: "" })).toBe("a41c9e2 by dana · /app/inventory/reserve.py:88");
  });
});

describe("pullRequestOf", () => {
  it("reads a squash suffix or a merge commit", () => {
    expect(pullRequestOf("fix the lock (#7)")).toBe("#7");
    expect(pullRequestOf("Merge pull request #12 from acme/fix")).toBe("#12");
    expect(pullRequestOf("refs #9 in the middle")).toBeNull();
  });
});

describe("small helpers", () => {
  it("cuts the message to its first line", () => {
    expect(firstLine(s.message)).toBe("moved the lock before payment.capture() (#412)");
  });
  it("names someone when the commit names no one", () => {
    expect(suspectAuthor({ author_name: "", author_email: "" })).toBe("someone");
  });
  it("leaves the line off when it is not known", () => {
    expect(suspectLocation({ commit_path: "a.py", path: "/app/a.py", line: 0 })).toBe("a.py");
  });
  it("counts issues in words", () => {
    expect(suspectCount(0)).toBeNull();
    expect(suspectCount(1)).toBe("Suspect for 1 issue");
    expect(suspectCount(2)).toBe("Suspect for 2 issues");
  });
  it("maps dismiss errors to sentences", () => {
    expect(dismissError("forbidden")).toMatch(/editors and admins/);
    expect(dismissError("whatever")).toMatch(/Try again/);
  });
});

describe("suspectReason", () => {
  it("says how the suspect was found", () => {
    expect(suspectReason(s)).toBe("This commit changed the file of the top app frame in v2.41.1.");
    expect(suspectReason({ ...s, source: "blame" })).toBe("GitHub blame: this commit last changed line 88 of inventory/reserve.py in v2.41.1.");
  });
});

describe("frameSource", () => {
  const trace = [
    "Traceback (most recent call last):",
    '  File "/app/checkout/views.py", line 142, in confirm',
    "    hold = reserve_stock(order)",
    '  File "/app/inventory/reserve.py", line 88, in reserve_stock',
    "    with stock_lock(order.id, timeout=2):",
    "LockTimeoutError: could not get stock lock",
  ].join("\n");
  it("reads the source line under the frame", () => {
    expect(frameSource(trace, "/app/inventory/reserve.py", 88)).toBe("with stock_lock(order.id, timeout=2):");
  });
  it("answers null for another frame, no source or no trace", () => {
    expect(frameSource(trace, "/app/inventory/reserve.py", 87)).toBeNull();
    expect(frameSource('  File "/app/a.py", line 1, in f\nKeyError: x', "/app/a.py", 1)).toBeNull();
    expect(frameSource(undefined, "/app/a.py", 1)).toBeNull();
  });
});
