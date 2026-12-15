import { describe, expect, it } from "vitest";
import type { ReleaseDetail, ReleaseEndpoint, ReleaseEnvironment, ReleaseMetrics, ReleaseSummary } from "./identity";
import {
  authorCount,
  axisTicks,
  commitsLead,
  compact,
  defaultReleaseEnv,
  endpointRows,
  errorChange,
  faultySentence,
  isReleaseOrdering,
  listStats,
  markerAt,
  markerX,
  p95Change,
  parseReleaseQuery,
  parseReleasesQuery,
  pct,
  rateTop,
  releaseActionYaml,
  releaseEnv,
  releaseHref,
  releaseMarkers,
  releaseMeta,
  releaseTiles,
  releasesHref,
  serverBarKinds,
  sinceDeployRange,
  suspectsBySha,
  tooFewToJudge,
  waitingNote,
  waitingTiles,
} from "./releases";

const NOW = Date.parse("2026-12-14T04:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const APP = "6a1f0c2e-1b2c-4d3e-8f4a-5b6c7d8e9f01";

function env(name: string, o: Partial<ReleaseEnvironment> = {}): ReleaseEnvironment {
  return {
    name,
    first_seen: ago(60),
    last_seen: ago(1),
    first_deploy_at: null,
    stage: "low_adoption",
    adoption: 0,
    adopted_at: null,
    replaced_at: null,
    health: "unknown",
    checked_at: null,
    incident_id: null,
    ...o,
  };
}

function release(version: string, envs: ReleaseEnvironment[], o: Partial<ReleaseSummary> = {}): ReleaseSummary {
  return { id: `id-${version}`, app_id: APP, version, semver: true, commit: "a41c9e2f3c1d", previous_commit: "7be20f1aa11b", commit_count: 6, url: "", source: "api", first_seen: ago(60), last_seen: ago(1), environments: envs, ...o };
}

function metrics(o: Partial<ReleaseMetrics> = {}): ReleaseMetrics {
  return { requests: 61_204, error_free_rate: 0.958, client_error_rate: 0.01, server_error_rate: 0.042, p95_ms: 1900, consumers: 41, exceptions: 12, new_issues: 3, ...o };
}

const PREV = metrics({ requests: 58_900, error_free_rate: 0.999, server_error_rate: 0.001, p95_ms: 241, new_issues: 0 });

function detail(cur: ReleaseMetrics | null, prev: ReleaseMetrics | null): ReleaseDetail {
  return {
    release: release("v2.41.1", [env("production")]),
    ordering: "time",
    environment: "production",
    range: "24h",
    current: cur ? { from: ago(60), to: ago(0), metrics: cur } : null,
    previous: prev ? { id: "id-v2.41.0", version: "v2.41.0", from: ago(120), to: ago(60), metrics: prev } : null,
  };
}

describe("the list's URL", () => {
  it("opens on production, the last 7 days, and drops what it cannot read", () => {
    expect(parseReleasesQuery({}, "production")).toEqual({ app: "", env: "production", range: "7d", cursor: "" });
    expect(parseReleasesQuery({ env: "all", range: "30d", app: "not-a-uuid", cursor: "a b" }, "production")).toEqual({ app: "", env: "", range: "7d", cursor: "" });
    expect(parseReleasesQuery({ env: "staging", range: "6h", app: APP.toUpperCase(), cursor: "AAEC" })).toEqual({ app: APP, env: "staging", range: "6h", cursor: "AAEC" });
  });

  it("writes the scope back, every environment as env=all, and a new scope starts at page one", () => {
    expect(releasesHref("shop")).toBe("/project/shop/releases");
    expect(releasesHref("shop", { env: "production", range: "7d", app: "", cursor: "" })).toBe("/project/shop/releases?env=production");
    expect(releasesHref("shop", { env: "", range: "24h" })).toBe("/project/shop/releases?env=all&range=24h");
    expect(releasesHref("shop", { env: "production", cursor: "AAEC" }, { range: "1h" })).toBe("/project/shop/releases?env=production&range=1h");
    expect(releasesHref("shop", { env: "production" }, { cursor: "AAEC" })).toBe("/project/shop/releases?env=production&cursor=AAEC");
  });

  it("opens on production only when the project has it", () => {
    expect(defaultReleaseEnv(["staging", "production"])).toBe("production");
    expect(defaultReleaseEnv(["staging"])).toBe("");
  });
});

describe("a release's URL", () => {
  it("reads the tab, environment, range and the tabs' own state", () => {
    expect(parseReleaseQuery({})).toEqual({ tab: "overview", env: "", range: null, kind: "new", all: false, cursor: "" });
    expect(parseReleaseQuery({ tab: "issues", kind: "regressed", env: "staging", range: "1h" })).toMatchObject({ tab: "issues", kind: "regressed", env: "staging", range: "1h" });
    expect(parseReleaseQuery({ tab: "bogus", kind: "bogus", range: "2d" })).toMatchObject({ tab: "overview", kind: "new", range: null });
  });

  it("keeps the Overview at the plain URL and each tab's state only on that tab", () => {
    expect(releaseHref("shop", "r/1")).toBe("/project/shop/releases/r%2F1");
    expect(releaseHref("shop", "r1", { tab: "issues", kind: "all", env: "production" })).toBe("/project/shop/releases/r1?tab=issues&env=production&kind=all");
    expect(releaseHref("shop", "r1", { tab: "overview", kind: "all", all: true, cursor: "x" })).toBe("/project/shop/releases/r1");
    expect(releaseHref("shop", "r1", { tab: "endpoints", all: true, range: "6h" })).toBe("/project/shop/releases/r1?tab=endpoints&range=6h&all=1");
  });

  it("reads 'Since deploy' as the smallest range that reaches back past the deploy", () => {
    expect(sinceDeployRange(env("production", { first_deploy_at: new Date(NOW - 20 * 60_000).toISOString() }), NOW)).toBe("1h");
    expect(sinceDeployRange(env("production", { first_deploy_at: new Date(NOW - 50 * 60_000).toISOString() }), NOW)).toBe("6h");
    expect(sinceDeployRange(env("production", { first_seen: new Date(NOW - 30 * 3_600_000).toISOString() }), NOW)).toBe("7d");
    expect(sinceDeployRange(undefined, NOW)).toBe("24h");
  });
});

describe("environments and markers", () => {
  const r1 = release("v1", [env("staging", { last_seen: ago(30) }), env("production", { last_seen: ago(2), first_deploy_at: ago(40) })]);
  it("picks the environment asked for, else the one that saw the release last", () => {
    expect(releaseEnv(r1, "staging")?.name).toBe("staging");
    expect(releaseEnv(r1, "")?.name).toBe("production");
    expect(releaseEnv(r1, "dev")).toBeUndefined();
  });

  it("marks a release at its first deploy, else its first data", () => {
    expect(markerAt(env("p", { first_deploy_at: ago(40), first_seen: ago(45) }))).toBe(ago(40));
    expect(markerAt(env("p", { first_seen: ago(45) }))).toBe(ago(45));
  });

  it("flags each release once, inside the span, oldest first", () => {
    const r0 = release("v0", [env("production", { first_seen: ago(300) })]);
    const r2 = release("v2", [env("staging", { first_seen: ago(5) })]);
    const out = releaseMarkers([r1, r0, r2], "production", NOW - 360 * 60_000, NOW);
    expect(out.map((m) => m.version)).toEqual(["v0", "v1"]);
    expect(out[1].at).toBe(ago(40));
    expect(releaseMarkers([r1, r2], "", NOW - 60 * 60_000, NOW).map((m) => m.version)).toEqual(["v1", "v2"]);
    expect(releaseMarkers([r0], "production", NOW - 60 * 60_000, NOW)).toEqual([]);
  });

  it("places a marker on a plot", () => {
    expect(markerX(ago(30), NOW - 60 * 60_000, NOW, 1000)).toBe(500);
    expect(markerX(ago(90), NOW - 60 * 60_000, NOW, 1000)).toBeNull();
  });
});

describe("numbers", () => {
  it("reads rates with one decimal", () => {
    expect(pct(0.958)).toBe("95.8%");
    expect(pct(0.001)).toBe("0.1%");
    expect(pct(0)).toBe("0.0%");
    expect(pct(1)).toBe("100%");
    expect(pct(0.0001)).toBe("<0.1%");
    expect(pct(0.99999)).toBe(">99.9%");
  });

  it("shortens counts for tiles", () => {
    expect(compact(842)).toBe("842");
    expect(compact(61_204)).toBe("61.2k");
    expect(compact(58_900)).toBe("58.9k");
    expect(compact(1_400_000)).toBe("1.4M");
  });
});

describe("the list's tiles", () => {
  it("counts releases in range, names the adopted one and the faulty ones", () => {
    const list = [
      release("v2.41.1", [env("production", { stage: "adopted", adoption: 0.96, health: "faulty", incident_id: "inc" })]),
      release("v2.41.0", [env("production", { stage: "replaced", adoption: 0.04, last_seen: ago(60 * 24 * 3) })]),
      release("v1.0.0", [env("production", { last_seen: ago(60 * 24 * 9) })]),
      release("v0", [env("staging", { stage: "adopted", adoption: 1 })]),
    ];
    expect(listStats(list, "production", "7d", NOW)).toEqual({ inRange: 2, adopted: { version: "v2.41.1", adoption: 0.96 }, faulty: [{ version: "v2.41.1", incidentId: "inc" }] });
    expect(listStats(list, "production", "24h", NOW).inRange).toBe(1);
  });
});

describe("a release's tiles", () => {
  it("compares with the previous release and colours only what got worse", () => {
    const tiles = releaseTiles(detail(metrics(), PREV));
    expect(tiles.map((t) => [t.label, t.value, t.sub, t.tone])).toEqual([
      ["Error-free requests", "95.8%", "was 99.9% in v2.41.0", "worse"],
      ["5xx rate", "4.2%", "was 0.1%", "worse"],
      ["p95", "1.90 s", "was 241 ms", "worse"],
      ["Requests", "61.2k", "58.9k in v2.41.0, same length", "plain"],
      ["New issues", "3", "none in v2.41.0", "worse"],
    ]);
  });

  it("stays calm when nothing moved, and says when there is nothing to compare", () => {
    expect(releaseTiles(detail(PREV, PREV)).every((t) => t.tone === "plain")).toBe(true);
    const first = releaseTiles(detail(metrics(), null));
    expect(first[0].sub).toBe("no earlier release to compare");
    expect(first.every((t) => t.tone === "plain")).toBe(true);
    expect(releaseTiles(detail(null, PREV))).toEqual([]);
  });

  it("waits for enough traffic before judging (RL10)", () => {
    const few = metrics({ requests: 84 });
    expect(tooFewToJudge(env("production"), few)).toBe(true);
    expect(tooFewToJudge(env("production", { health: "healthy" }), few)).toBe(false);
    expect(tooFewToJudge(env("production"), metrics())).toBe(false);
    const tiles = waitingTiles(few, env("production", { adoption: 0.07 }), "v2.41.1");
    expect(tiles.map((t) => [t.label, t.value, t.sub])).toEqual([
      ["Error-free requests", "—", "needs 200 requests, has 84"],
      ["5xx rate", "—", "needs 200 requests, has 84"],
      ["p95", "—", "needs 200 requests, has 84"],
      ["Share of requests", "7.0%", "v2.41.1 serves the rest"],
    ]);
    expect(waitingNote("v2.41.1")).toBe("Health shows after 200 requests or 15 minutes of traffic, compared with v2.41.1 over the same amount. Until then it reads Unknown.");
  });
});

describe("the faulty banner", () => {
  it("names the signal that moved and the incident", () => {
    expect(faultySentence(detail(metrics(), PREV), { reference: "INC-2291", at: "03:12" })).toBe("5xx rose from 0.1% to 4.2% after v2.41.1 · Incident INC-2291 opened at 03:12");
    expect(faultySentence(detail(metrics({ server_error_rate: 0.001, error_free_rate: 0.9 }), PREV), null)).toBe("Error-free requests fell from 99.9% to 90.0% after v2.41.1");
    expect(faultySentence(detail(metrics({ server_error_rate: 0.001, error_free_rate: 0.999, new_issues: 1 }), PREV), null)).toBe("1 new issue after v2.41.1");
    expect(faultySentence(detail(metrics({ server_error_rate: 0.001, error_free_rate: 0.999, new_issues: 0 }), PREV), null)).toBe("p95 rose from 241 ms to 1.90 s after v2.41.1");
    expect(faultySentence(detail(metrics(), null), null)).toBe("v2.41.1 looks faulty");
  });
});

describe("the meta line", () => {
  it("says what the release is, in plain words", () => {
    const r = release("v2.41.1", []);
    const e = env("production", { first_deploy_at: "2026-12-14T03:02:00Z" });
    expect(releaseMeta(r, { appName: "checkout-api", env: e, tz: "UTC", authors: 3, previousVersion: "v2.41.0" })).toEqual([
      "checkout-api",
      "production",
      "commit a41c9e2",
      "deployed Dec 14, 03:02 by CI",
      "6 commits by 3 authors",
      "previous release v2.41.0",
    ]);
    expect(releaseMeta({ ...r, commit: "", commit_count: 0, source: "sdk" }, { appName: "", env: env("staging", { first_seen: "2026-12-14T01:10:00Z" }), tz: "UTC", authors: 0, previousVersion: "" })).toEqual([
      "staging",
      "first seen Dec 14, 01:10",
    ]);
  });
});

describe("endpoints", () => {
  const side = (requests: number, error_rate: number, p95_ms: number) => ({ requests, error_rate, p95_ms, client_errors: 0, server_errors: 0 });
  const ep = (path: string, change: ReleaseEndpoint["change"], before: ReturnType<typeof side>, after: ReturnType<typeof side>): ReleaseEndpoint => ({ method: "GET", path, change, before, after });

  it("reads changes in points and time, red past the steps", () => {
    const e = ep("/a", "compared", side(100, 0.002, 240), side(100, 0.069, 1900));
    expect(errorChange(e)).toEqual({ text: "+6.7 pts", worse: true });
    expect(p95Change(e)).toEqual({ text: "+1.66 s", worse: true });
    const calm = ep("/b", "compared", side(100, 0.004, 120), side(100, 0.002, 96));
    expect(errorChange(calm)).toEqual({ text: "−0.2 pts", worse: false });
    expect(p95Change(calm)).toEqual({ text: "−24 ms", worse: false });
    expect(errorChange(ep("/c", "new", side(0, 0, 0), side(10, 0, 9)))).toEqual({ text: "New", worse: false });
    expect(p95Change(ep("/c", "gone", side(10, 0, 9), side(0, 0, 0)))).toEqual({ text: "Gone", worse: false });
  });

  it("folds endpoints with no change past ten rows", () => {
    const moved = Array.from({ length: 3 }, (_, i) => ep(`/m${i}`, "compared", side(100, 0, 100), side(100, 0.05, 100)));
    const flat = Array.from({ length: 11 }, (_, i) => ep(`/f${i}`, "compared", side(100, 0, 100), side(100, 0, 101)));
    const { rows, folded } = endpointRows([...moved, ...flat], false);
    expect(rows).toHaveLength(10);
    expect(folded).toBe(4);
    expect(endpointRows([...moved, ...flat], true)).toEqual({ rows: [...moved, ...flat], folded: 0 });
  });
});

describe("commits", () => {
  it("counts authors and says the range", () => {
    expect(authorCount([{ author_email: "Dana@x.dev", author_name: "dana" }, { author_email: "dana@x.dev", author_name: "Dana" }, { author_email: "", author_name: "lee" }])).toBe(2);
    expect(commitsLead(6, { commit: "a41c9e2f3c1d", previous_commit: "7be20f1aa11b" }, "v2.41.0")).toBe("6 commits from 7be20f1 (v2.41.0) to a41c9e2 · sent by CI");
    expect(commitsLead(1, { commit: "a41c9e2f3c1d", previous_commit: "" }, "")).toBe("1 commit to a41c9e2 · sent by CI");
  });
});

describe("charts", () => {
  it("colours 5xx buckets before, after and above the previous release", () => {
    const pts = [
      { ts: ago(30), requests: 0, server_errors: 0 },
      { ts: ago(20), requests: 100, server_errors: 0 },
      { ts: ago(10), requests: 100, server_errors: 0 },
      { ts: ago(5), requests: 100, server_errors: 5 },
    ];
    expect(serverBarKinds(pts, ago(15), 0.001)).toEqual(["none", "before", "after", "above"]);
    expect(serverBarKinds(pts, ago(15), null)).toEqual(["none", "before", "after", "after"]);
  });

  it("rounds a rate axis up to a round percentage", () => {
    expect(rateTop([0.042, 0.01])).toBe(0.05);
    expect(rateTop([0])).toBe(0.01);
  });

  it("labels the axis with dates over days and times within one", () => {
    expect(axisTicks(Date.parse("2026-12-07T00:00:00Z"), Date.parse("2026-12-14T00:00:00Z"), "UTC", 8).map((t) => t.text)).toEqual(["Dec 7", "Dec 8", "Dec 9", "Dec 10", "Dec 11", "Dec 12", "Dec 13", "Dec 14"]);
    expect(axisTicks(Date.parse("2026-12-14T02:20:00Z"), Date.parse("2026-12-14T03:50:00Z"), "UTC", 4).map((t) => t.text)).toEqual(["02:20", "02:50", "03:20", "03:50"]);
  });
});

describe("settings", () => {
  it("knows the two orderings and writes the CI step from the action's README", () => {
    expect(isReleaseOrdering("semver")).toBe(true);
    expect(isReleaseOrdering("random")).toBe(false);
    const yaml = releaseActionYaml("checkout-api", "production");
    expect(yaml).toContain("fetch-depth: 0");
    expect(yaml).toContain("uses: apilens/apilens/packages/action-release@main");
    expect(yaml).toContain("api-key: ${{ secrets.APILENS_API_KEY }}");
    expect(yaml).toContain("app-id: checkout-api");
    expect(yaml).toContain("environment: production");
  });
});

describe("suspect commits", () => {
  it("counts the Issues each commit is the suspect of, leaving out the rest", () => {
    expect(suspectsBySha({ commits: [{ sha: "a41c9e2ff", issue_count: 2 }, { sha: "e7a90d2aa", issue_count: 0 }] })).toEqual({ a41c9e2ff: 2 });
  });
  it("reads an unknown answer as no suspects", () => {
    expect(suspectsBySha(null)).toEqual({});
    expect(suspectsBySha({ commits: null })).toEqual({});
  });
});
