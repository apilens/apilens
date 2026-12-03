# 0017 — Issue fingerprints are computed at ingest; Issue state lives in Postgres

**Context.** Exception groups are currently fingerprinted at read time (`cityHash64(type, top in-app frame or normalized message)` in `exception_groups.go`), and nothing is stored. Issues need durable state (resolved, ignored, regressed), and listing them must not re-hash 90 days of logs. Issues also come from error responses (status plus normalized response message), not just from exceptions.

**Decision.**
- The Fingerprint is computed at ingest and stored on the exception and error-response rows.
- Issue state lives in Postgres: status, first and last seen, counts. A minute job keeps the counts fresh from ClickHouse.
- An Issue is scoped to project and app, across environments, with counts per environment. The same defect in staging and production is one Issue. Incidents, by contrast, never mix environments.

**Rejected.**
- **Keep read-time fingerprinting:** too slow for lists and for the per-minute escalation checks.
- **One Issue per environment:** splits one defect and doubles triage work.

**Consequences.** Changing the fingerprint algorithm needs a version on the Fingerprint, and existing Issues keep their old Fingerprints. Rows written before this change need a backfill.

**Revisit if** fingerprint changes become frequent enough that versioning becomes painful.
