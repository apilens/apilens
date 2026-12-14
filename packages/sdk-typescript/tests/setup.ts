import { RELEASE_ENV_VARS } from "../src/release.js";

// Heartbeats and the metadata report are background POSTs that would show up
// in every test's fetch mock. Off by default here; tests/heartbeat.test.ts and
// tests/metadata.test.ts turn them back on.
process.env.APILENS_SEND_HEARTBEAT = "false";
process.env.APILENS_SEND_METADATA = "false";
// Tracing adds /v1/traces and /v1/logs POSTs; tests/tracing.test.ts turns it back on.
process.env.APILENS_CAPTURE_SPANS = "false";
// Release / commit are auto-detected from CI variables (GITHUB_SHA and the
// like); a CI run would otherwise stamp its own SHA on every test record.
// tests/release.test.ts sets them itself.
for (const name of RELEASE_ENV_VARS) {
  delete process.env[name];
}
