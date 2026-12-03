# 0016 — Detectors are a separate Alert source, evaluated in Go over ClickHouse

**Context.** Alert rules are static thresholds stored in `alert_rules`. Detectors are on by default, judge against Baselines, run burst tests and have a Learning period. ADR 0007 placed anomaly detection in tiers, with tier 0 inside ClickHouse, and kept alert evaluation in Go. `apps/ai` has no detection code yet.

**Decision.** Detectors are a second kind of Alert source next to Alert rules. The same River evaluation job runs them in Go. Their statistics are computed in ClickHouse over the per-minute and hourly rollups. Detector settings (on or off, sensitivity, Mutes) are stored per project, with per-app overrides. Detectors are not rows in `alert_rules`.

**Rejected.**
- **Detectors as system-owned Alert rules:** the rule shape (metric, comparison, threshold) can't express Baselines, Learning periods or burst tests without bending every rule column.
- **Detection in the Python AI service:** it adds a network hop and a second scheduler for something that SQL plus Go handles. That service stays for forecasting and AI investigations.

**Revisit if** a Detector needs a model that ClickHouse SQL can't express, such as learned seasonality beyond hour-of-week.
