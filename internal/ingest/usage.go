package ingest

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/valkey-io/valkey-go"
)

// Project usage breakdowns. Next to the per app and day counters (stats.go)
// the edge keeps, in the same app and day hash:
//
//   - rejected:<reason>: rejected records by reason, the quota limit
//     (ReasonRecordsPerMinute, ReasonBytesPerDay), the catalog's app refusal
//     (catalog.Rejection.Reason), ReasonInvalid or ReasonStorageUnavailable;
//     they sum to rejected.
//   - env:<name>: accepted records by environment; they sum to accepted.
//   - limited:<reason>: accepted request records stored capture-limited
//     (base record only, no headers or bodies) and why (ReasonSpike); part of
//     accepted.
//
// and, per project and UTC day (UsageKeyPrefix), the decompressed body bytes
// of the ingest calls admitted, as charged to the bytes_per_day quota, and
// the records accepted over the project's apps (spike protection's
// baseline). Counters written before the breakdowns existed have no reason,
// environment, limited or accepted fields.

const (
	// UsageKeyPrefix prefixes the per project and day usage hash:
	// UsageKeyPrefix + "<project id>:<YYYY-MM-DD>".
	UsageKeyPrefix = "apilens:ingest:usage:"
	// ReasonInvalid is the rejection reason of batch and OTLP records dropped as
	// invalid (bad ids, out-of-range timestamps, malformed fields).
	ReasonInvalid = "invalid"
	// ReasonStorageUnavailable is the rejection reason of records answered
	// 503 because the sink could not take or store them (queue full,
	// shutting down, insert retries exhausted); the SDKs retry them.
	ReasonStorageUnavailable = "storage_unavailable"

	statRejectedPrefix = "rejected:"
	statEnvPrefix      = "env:"
	statLimitedPrefix  = "limited:"
	usageBytes         = "bytes"
	usageAccepted      = "accepted"
)

// Breakdown is the reason and environment split of one app's counters.
type Breakdown struct {
	// RejectedBy is rejected records by reason.
	RejectedBy map[string]int64
	// Environments is accepted records by environment.
	Environments map[string]int64
	// LimitedBy is accepted records stored capture-limited, by reason.
	LimitedBy map[string]int64
}

func (b *Breakdown) empty() bool {
	return len(b.RejectedBy) == 0 && len(b.Environments) == 0 && len(b.LimitedBy) == 0
}

func bump(m *map[string]int64, k string, n int64) {
	if *m == nil {
		*m = map[string]int64{}
	}
	(*m)[k] += n
}

// AppUsage is the counters of one app on one UTC day with their breakdown.
type AppUsage struct {
	Counts
	Breakdown
}

// ProjectDelta is one call's per-project usage: the bytes admitted and the
// records accepted over the project's apps.
type ProjectDelta struct {
	Bytes, Accepted int64
}

// UsageStore keeps the usage breakdowns; a StatsStore that also implements
// it (*ValkeyStats) gets them written by the edge.
type UsageStore interface {
	// AddUsage adds per-app breakdown deltas and the project's bytes and
	// accepted records on the UTC day of day.
	AddUsage(ctx context.Context, day time.Time, projectID uuid.UUID, p ProjectDelta, deltas map[uuid.UUID]Breakdown) error
}

// appTally is the per-app deltas of one ingest call; the uuid.Nil entry of
// a tally holds the call's project and admitted bytes instead.
type appTally struct {
	Counts
	Breakdown
	project uuid.UUID
	bytes   int64
	reason  string // the quota limit that refused the call
	signal  string // the edge signal of the call, for its outcomes
}

// newTally returns the tally of one ingest call of signal for projectID.
func newTally(signal string, projectID uuid.UUID) tally {
	t := tally{}
	c := t.call()
	c.signal, c.project = signal, projectID
	return t
}

// call returns the call-level entry of t.
func (t tally) call() *appTally {
	c, ok := t[uuid.Nil]
	if !ok {
		c = &appTally{}
		t[uuid.Nil] = c
	}
	return c
}

// charge records bytes admitted for projectID.
func (t tally) charge(projectID uuid.UUID, bytes int) {
	c := t.call()
	c.project, c.bytes = projectID, c.bytes+int64(bytes)
}

// refuse records the quota limit that refused the call.
func (t tally) refuse(projectID uuid.UUID, reason string) {
	c := t.call()
	c.project, c.reason = projectID, reason
}

// accept counts one stored record of appID in env.
func (t tally) accept(appID uuid.UUID, env string) {
	if appID == uuid.Nil {
		return
	}
	a := t.entry(appID)
	a.Accepted++
	bump(&a.Environments, env, 1)
}

// reject counts n records of appID refused for reason.
func (t tally) reject(appID uuid.UUID, reason string, n int64) {
	if appID == uuid.Nil || n == 0 {
		return
	}
	a := t.entry(appID)
	a.Rejected += n
	bump(&a.RejectedBy, reason, n)
}

func usageKey(projectID uuid.UUID, day time.Time) string {
	return UsageKeyPrefix + projectID.String() + ":" + day.UTC().Format(time.DateOnly)
}

// limit counts one stored record of appID whose detail was dropped for
// reason.
func (t tally) limit(appID uuid.UUID, reason string) {
	if appID == uuid.Nil {
		return
	}
	bump(&t.entry(appID).LimitedBy, reason, 1)
}

// AddUsage implements UsageStore.
func (v *ValkeyStats) AddUsage(ctx context.Context, day time.Time, projectID uuid.UUID, p ProjectDelta, deltas map[uuid.UUID]Breakdown) error {
	ttl := int64(statsTTL.Seconds())
	var cmds valkey.Commands
	for appID, b := range deltas {
		key := statsKey(appID, day)
		for reason, n := range b.RejectedBy {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(statRejectedPrefix+reason).Increment(n).Build())
		}
		for env, n := range b.Environments {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(statEnvPrefix+env).Increment(n).Build())
		}
		for reason, n := range b.LimitedBy {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(statLimitedPrefix+reason).Increment(n).Build())
		}
		cmds = append(cmds, v.client.B().Expire().Key(key).Seconds(ttl).Build())
	}
	if projectID != uuid.Nil && (p.Bytes > 0 || p.Accepted > 0) {
		key := usageKey(projectID, day)
		if p.Bytes > 0 {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(usageBytes).Increment(p.Bytes).Build())
		}
		if p.Accepted > 0 {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(usageAccepted).Increment(p.Accepted).Build())
		}
		cmds = append(cmds, v.client.B().Expire().Key(key).Seconds(ttl).Build())
	}
	for _, res := range v.client.DoMulti(ctx, cmds...) {
		if err := res.Error(); err != nil {
			return fmt.Errorf("ingest usage: %w", err)
		}
	}
	return nil
}

// AppUsage returns the counters of appID with their breakdown on each UTC
// day of days, in order; a day without traffic is all zero.
func (v *ValkeyStats) AppUsage(ctx context.Context, appID uuid.UUID, days []time.Time) ([]AppUsage, error) {
	cmds := make(valkey.Commands, len(days))
	for i, d := range days {
		cmds[i] = v.client.B().Hgetall().Key(statsKey(appID, d)).Build()
	}
	out := make([]AppUsage, len(days))
	for i, res := range v.client.DoMulti(ctx, cmds...) {
		m, err := res.AsStrMap()
		if err != nil && !valkey.IsValkeyNil(err) {
			return nil, fmt.Errorf("ingest usage: %w", err)
		}
		u := &out[i]
		for field, s := range m {
			n, err := strconv.ParseInt(s, 10, 64)
			if err != nil {
				return nil, fmt.Errorf("ingest usage: field %s: %w", field, err)
			}
			switch {
			case field == statAccepted:
				u.Accepted = n
			case field == statRejected:
				u.Rejected = n
			case field == statTruncated:
				u.Truncated = n
			case field == statMasked:
				u.Masked = n
			case strings.HasPrefix(field, statRejectedPrefix):
				bump(&u.RejectedBy, strings.TrimPrefix(field, statRejectedPrefix), n)
			case strings.HasPrefix(field, statEnvPrefix):
				bump(&u.Environments, strings.TrimPrefix(field, statEnvPrefix), n)
			case strings.HasPrefix(field, statLimitedPrefix):
				bump(&u.LimitedBy, strings.TrimPrefix(field, statLimitedPrefix), n)
			}
		}
	}
	return out, nil
}

// ProjectBytes returns the admitted bytes of projectID on each UTC day of
// days, in order.
func (v *ValkeyStats) ProjectBytes(ctx context.Context, projectID uuid.UUID, days []time.Time) ([]int64, error) {
	cmds := make(valkey.Commands, len(days))
	for i, d := range days {
		cmds[i] = v.client.B().Hget().Key(usageKey(projectID, d)).Field(usageBytes).Build()
	}
	out := make([]int64, len(days))
	for i, res := range v.client.DoMulti(ctx, cmds...) {
		n, err := res.AsInt64()
		if valkey.IsValkeyNil(err) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("ingest usage: %w", err)
		}
		out[i] = n
	}
	return out, nil
}

// RejectedByReason returns the rejected records of the apps appIDs by
// reason, summed over the UTC days of days (the inbound filters' counts).
func (v *ValkeyStats) RejectedByReason(ctx context.Context, appIDs []uuid.UUID, days []time.Time) (map[string]int64, error) {
	out := map[string]int64{}
	if len(appIDs) == 0 || len(days) == 0 {
		return out, nil
	}
	cmds := make(valkey.Commands, 0, len(appIDs)*len(days))
	for _, appID := range appIDs {
		for _, d := range days {
			cmds = append(cmds, v.client.B().Hgetall().Key(statsKey(appID, d)).Build())
		}
	}
	for _, res := range v.client.DoMulti(ctx, cmds...) {
		m, err := res.AsStrMap()
		if err != nil && !valkey.IsValkeyNil(err) {
			return nil, fmt.Errorf("ingest usage: %w", err)
		}
		for field, s := range m {
			reason, ok := strings.CutPrefix(field, statRejectedPrefix)
			if !ok {
				continue
			}
			n, err := strconv.ParseInt(s, 10, 64)
			if err != nil {
				return nil, fmt.Errorf("ingest usage: field %s: %w", field, err)
			}
			out[reason] += n
		}
	}
	return out, nil
}
