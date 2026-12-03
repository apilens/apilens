# APILens

APILens observes the HTTP APIs of the apps that report to it: every request, its consumer, its trace and its errors. It detects when an API degrades and explains why.

## Language

### Telemetry

**Consumer**:
The identified caller of an API, reported by the SDK with an id, an optional name and an optional group.
_Avoid_: User, customer, client

### Incidents and issues

**Incident**:
A time-bounded episode of degraded service in a project. It has a start, a recovery and an impact, and is opened by detection.
_Avoid_: Alert, outage, problem

**Issue**:
A distinct fault identified by its Fingerprint, with occurrences over time. A fix resolves it, and it can regress.
_Avoid_: Error group, exception group, bug

**Fingerprint**:
The identity of a fault. For an exception it is the type plus the top in-app frame, or the normalized message when there is no in-app frame. For an error response it is the status plus the normalized response message.
_Avoid_: Hash, signature, group key

**Regression**:
An Issue occurring again after it was resolved.
_Avoid_: Reopen, recurrence

**Recurrence**:
A new Incident with the same cause as an earlier resolved Incident, opened after the reopen window has passed. It is linked to the earlier one.
_Avoid_: Regression, repeat incident

**Severity**:
How urgent an Incident is: Critical, High, Medium or Low. It is computed from the Incident's Impact unless a person overrides it.
_Avoid_: Priority, level

**Alert**:
One source's breach, from the moment it triggered until it resolved. The source is an Alert rule, a Detector, a health check or an uptime monitor. Alerts are grouped into Incidents.
_Avoid_: Alert event, signal, incident

**Alert rule**:
A user-defined condition on a metric, with a threshold and a window, that raises Alerts.
_Avoid_: Monitor, policy

**Detector**:
A built-in check, on by default, that watches traffic for one kind of abnormal pattern and raises Alerts without any setup.
_Avoid_: Monitor, built-in rule

**Mute**:
A time-boxed silencing of a Detector or Alert rule. It suppresses notifications, but Incidents are still recorded.
_Avoid_: Snooze, ignore, disable

**Exclusion**:
A permanent Detector setting that keeps an app, an endpoint or a status code out of that Detector's view.
_Avoid_: Ignore rule, allowlist

**Notification channel**:
A destination that Incident notifications are sent to: email, Slack, Microsoft Teams or a webhook.
_Avoid_: Alert channel, integration

**Baseline**:
How an endpoint normally behaves at a comparable time. A Detector judges what is abnormal against it.
_Avoid_: Normal, average

**Learning period**:
The time after an app first reports when it does not yet have enough history for a Baseline. Only fixed-threshold detection applies during it.
_Avoid_: Warm-up, cold start

**Server-caused client error**:
A 4xx response whose message shows the server was at fault, for example "Insufficient disk space". It counts as a server failure.
_Avoid_: Fake 4xx, misclassified error

**Impact**:
The Consumers, endpoints and requests an Incident affected.
_Avoid_: Blast radius, scope

**Affected consumer**:
A Consumer that received at least one failed or degraded response during an Incident.
_Avoid_: Affected user, impacted customer

**Cause**:
The Issue that explains most of an Incident's failures. A person can change it.
_Avoid_: Root cause (reserved for the outcome of an investigation), culprit

**Related issue**:
An Issue that explains a meaningful share of an Incident's failures, but not most of them.
_Avoid_: Secondary cause

**Sensitivity**:
How readily a Detector raises Alerts: Low, Medium or High.
_Avoid_: Threshold, tolerance

**Timeline**:
The append-only record of everything that happened to an Incident, with who or what did it.
_Avoid_: Activity log, history

**External link**:
A record tying an Incident or an Issue to an item in another system, such as a GitHub issue, along with that item's state.
_Avoid_: Integration, ticket

**Anonymous traffic**:
Requests that carry no Consumer. Impact counts them as a single bucket.
_Avoid_: Unknown users, guests

**Breakdown**:
A ranking of which values of a dimension, such as endpoint, release or Consumer, explain an Incident's failures.
_Avoid_: Drill-down, attribution, root cause

**Evidence**:
What is attached to an Incident to explain it: redacted samples of failing requests, their traces, and breakdowns of what changed. It is captured while the Incident happens.
_Avoid_: Context, attachments
