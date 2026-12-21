package ingest

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/valkey-io/valkey-go"

	"github.com/apilens/apilens/internal/pipeline"
)

// Project usage breakdowns. Next to the per app and day counters (stats.go)
// the edge keeps, in the same app and day hash:
//
//   - rejected:<reason>: rejected records by reason, the quota limit
//     (ReasonRecordsPerMinute, ReasonBytesPerDay), the catalog's app refusal
//     (catalog.Rejection.Reason), ReasonInvalid or ReasonStorageUnavailable;
//     they sum to rejected.
//   - dropped:<LEVEL>: log lines the app's log policy did not store, by
//     level. They are neither accepted nor rejected.
//   - env:<name>: accepted records by environment; they sum to accepted.
//
// and, per project and UTC day (UsageKeyPrefix), the decompressed body bytes
// of the ingest calls admitted, as charged to the bytes_per_day quota, and
// the Application log lines stored with the bytes of their message and
// payload (what the log policy kept, not what was sent).
// Counters written before the breakdowns existed have no reason or
// environment fields.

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
	statDroppedPrefix  = "dropped:"
	statEnvPrefix      = "env:"
	usageBytes         = "bytes"
	usageLogs          = "logs"
	usageLogBytes      = "log_bytes"
)

// Breakdown is the reason and environment split of one app's counters.
type Breakdown struct {
	// RejectedBy is rejected records by reason.
	RejectedBy map[string]int64
	// Environments is accepted records by environment.
	Environments map[string]int64
	// DroppedBy is log lines the log policy did not store, by level.
	DroppedBy map[string]int64
}

func (b *Breakdown) empty() bool {
	return len(b.RejectedBy) == 0 && len(b.Environments) == 0 && len(b.DroppedBy) == 0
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

// ProjectVolume is what one project's ingest calls added to its usage on a
// day.
type ProjectVolume struct {
	// Bytes is the decompressed body bytes admitted.
	Bytes int64
	// Logs is the Application log lines stored.
	Logs int64
	// LogBytes is the message and payload bytes of those lines.
	LogBytes int64
}

// UsageStore keeps the usage breakdowns; a StatsStore that also implements
// it (*ValkeyStats) gets them written by the edge.
type UsageStore interface {
	// AddUsage adds per-app breakdown deltas and the volume of one project on
	// the UTC day of day.
	AddUsage(ctx context.Context, day time.Time, projectID uuid.UUID, volume ProjectVolume, deltas map[uuid.UUID]Breakdown) error
}

// appTally is the per-app deltas of one ingest call; the uuid.Nil entry of
// a tally holds the call's project and volume instead.
type appTally struct {
	Counts
	Breakdown
	project uuid.UUID
	volume  ProjectVolume
	reason  string // the quota limit that refused the call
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
	c.project, c.volume.Bytes = projectID, c.volume.Bytes+int64(bytes)
}

// storeLogs records the log lines stored for the call's project.
func (t tally) storeLogs(rows []pipeline.LogRow) {
	c := t.call()
	for _, row := range rows {
		c.volume.Logs++
		c.volume.LogBytes += int64(len(row.Message) + len(row.Payload))
	}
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

// drop counts n log lines of appID at level that its log policy did not
// store.
func (t tally) drop(appID uuid.UUID, level string, n int64) {
	if appID == uuid.Nil || n == 0 {
		return
	}
	bump(&t.entry(appID).DroppedBy, level, n)
}

func usageKey(projectID uuid.UUID, day time.Time) string {
	return UsageKeyPrefix + projectID.String() + ":" + day.UTC().Format(time.DateOnly)
}

// AddUsage implements UsageStore.
func (v *ValkeyStats) AddUsage(ctx context.Context, day time.Time, projectID uuid.UUID, volume ProjectVolume, deltas map[uuid.UUID]Breakdown) error {
	ttl := int64(statsTTL.Seconds())
	var cmds valkey.Commands
	for appID, b := range deltas {
		key := statsKey(appID, day)
		for reason, n := range b.RejectedBy {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(statRejectedPrefix+reason).Increment(n).Build())
		}
		for level, n := range b.DroppedBy {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(statDroppedPrefix+level).Increment(n).Build())
		}
		for env, n := range b.Environments {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(statEnvPrefix+env).Increment(n).Build())
		}
		cmds = append(cmds, v.client.B().Expire().Key(key).Seconds(ttl).Build())
	}
	if projectID != uuid.Nil && volume != (ProjectVolume{}) {
		key := usageKey(projectID, day)
		for field, n := range map[string]int64{usageBytes: volume.Bytes, usageLogs: volume.Logs, usageLogBytes: volume.LogBytes} {
			if n > 0 {
				cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(field).Increment(n).Build())
			}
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
			case strings.HasPrefix(field, statDroppedPrefix):
				bump(&u.DroppedBy, strings.TrimPrefix(field, statDroppedPrefix), n)
			case strings.HasPrefix(field, statEnvPrefix):
				bump(&u.Environments, strings.TrimPrefix(field, statEnvPrefix), n)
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

// ProjectLogs returns the Application log lines stored by projectID, with
// their bytes, on each UTC day of days, in order.
func (v *ValkeyStats) ProjectLogs(ctx context.Context, projectID uuid.UUID, days []time.Time) ([]ProjectVolume, error) {
	cmds := make(valkey.Commands, len(days))
	for i, d := range days {
		cmds[i] = v.client.B().Hmget().Key(usageKey(projectID, d)).Field(usageLogs, usageLogBytes).Build()
	}
	out := make([]ProjectVolume, len(days))
	for i, res := range v.client.DoMulti(ctx, cmds...) {
		vals, err := res.ToArray()
		if err != nil {
			return nil, fmt.Errorf("ingest usage: %w", err)
		}
		for j, dst := range []*int64{&out[i].Logs, &out[i].LogBytes} {
			n, err := vals[j].AsInt64()
			if valkey.IsValkeyNil(err) {
				continue
			}
			if err != nil {
				return nil, fmt.Errorf("ingest usage: %w", err)
			}
			*dst = n
		}
	}
	return out, nil
}
