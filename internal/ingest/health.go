package ingest

import (
	"context"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/valkey-io/valkey-go"

	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
)

// Ingest health per project and minute (Incidents: ingest-trouble holdback).
// The edge counts, per project and UTC minute, the records it stored, the
// records it refused and the records it could not take because the sink was
// overloaded or unavailable. The alerts engine reads the last few minutes to
// tell an outage of APILens itself from silence of an app, and the Incidents
// page shows a notice while it lasts.

const (
	// HealthKeyPrefix prefixes the per project and minute hash:
	// HealthKeyPrefix + "<project id>:<YYYY-MM-DDTHH:MM>", fields accepted,
	// rejected and backpressure.
	HealthKeyPrefix = "apilens:ingest:health:"

	// HealthWindow is how many minutes, the current one included, a project
	// stays degraded after trouble.
	HealthWindow = 5

	// DegradedMinRejected and DegradedRejectedShare: a minute with at least
	// this many refused records, more than this share of all the records the
	// edge saw, is trouble. Invalid records (the SDK's fault) never count.
	DegradedMinRejected   = 10
	DegradedRejectedShare = 0.2

	healthMinuteFormat = "2006-01-02T15:04"
	healthTTL          = time.Hour

	healthAccepted     = "accepted"
	healthRejected     = "rejected"
	healthBackpressure = "backpressure"
)

// MinuteHealth is what the edge did to the records of one project in one
// minute.
type MinuteHealth struct {
	Accepted int64
	// Rejected is the records refused for a reason other than being invalid
	// or dropped by an inbound filter: over quota, of a refused app, or not
	// taken because the sink was unavailable.
	Rejected int64
	// Backpressure is the part of Rejected the sink could not take (queue
	// full, shutting down, insert retries exhausted).
	Backpressure int64
}

// Degraded reports whether the minutes show ingest trouble: any minute with
// backpressure, or a minute whose refused records exceed the share fixed by
// DegradedMinRejected and DegradedRejectedShare.
func Degraded(minutes []MinuteHealth) bool {
	for _, m := range minutes {
		if m.Backpressure > 0 {
			return true
		}
		if m.Rejected >= DegradedMinRejected && float64(m.Rejected) > DegradedRejectedShare*float64(m.Accepted+m.Rejected) {
			return true
		}
	}
	return false
}

// HealthStore keeps the per project and minute health; a StatsStore that
// also implements it (*ValkeyStats) gets it written by the edge.
type HealthStore interface {
	AddHealth(ctx context.Context, minute time.Time, projectID uuid.UUID, h MinuteHealth) error
}

// health is the project health delta of a call: the records stored and the
// records refused for a reason that is not the SDK's fault.
func (t tally) health() MinuteHealth {
	var h MinuteHealth
	for id, c := range t {
		if id == uuid.Nil {
			continue
		}
		h.Accepted += c.Accepted
		for reason, n := range c.RejectedBy {
			if reason == ReasonInvalid || inboundfilters.IsReason(reason) {
				continue
			}
			h.Rejected += n
			if reason == ReasonStorageUnavailable {
				h.Backpressure += n
			}
		}
	}
	return h
}

// flushHealth writes the call's project health. Like the other counters it
// fails open.
func (e *Edge) flushHealth(ctx context.Context, call *appTally, t tally) {
	store, ok := e.stats.(HealthStore)
	if !ok || call == nil || call.project == uuid.Nil {
		return
	}
	h := t.health()
	if h == (MinuteHealth{}) {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), statsWriteTimeout)
	defer cancel()
	if err := store.AddHealth(ctx, e.now(), call.project, h); err != nil {
		e.logger.Warn("ingest health counters unavailable", "project_id", call.project, "error", err)
	}
}

func healthKey(projectID uuid.UUID, minute time.Time) string {
	return HealthKeyPrefix + projectID.String() + ":" + minute.UTC().Format(healthMinuteFormat)
}

// AddHealth implements HealthStore.
func (v *ValkeyStats) AddHealth(ctx context.Context, minute time.Time, projectID uuid.UUID, h MinuteHealth) error {
	key := healthKey(projectID, minute)
	var cmds valkey.Commands
	for field, n := range map[string]int64{healthAccepted: h.Accepted, healthRejected: h.Rejected, healthBackpressure: h.Backpressure} {
		if n != 0 {
			cmds = append(cmds, v.client.B().Hincrby().Key(key).Field(field).Increment(n).Build())
		}
	}
	if len(cmds) == 0 {
		return nil
	}
	cmds = append(cmds, v.client.B().Expire().Key(key).Seconds(int64(healthTTL.Seconds())).Build())
	for _, res := range v.client.DoMulti(ctx, cmds...) {
		if err := res.Error(); err != nil {
			return fmt.Errorf("ingest health: %w", err)
		}
	}
	return nil
}

// Degraded reports whether the project's ingest is in trouble at now: the
// last HealthWindow minutes, the current one included, are judged by Degraded.
func (v *ValkeyStats) Degraded(ctx context.Context, projectID uuid.UUID, now time.Time) (bool, error) {
	minute := now.UTC().Truncate(time.Minute)
	cmds := make(valkey.Commands, HealthWindow)
	for i := range cmds {
		cmds[i] = v.client.B().Hgetall().Key(healthKey(projectID, minute.Add(-time.Duration(i)*time.Minute))).Build()
	}
	minutes := make([]MinuteHealth, 0, HealthWindow)
	for _, res := range v.client.DoMulti(ctx, cmds...) {
		m, err := res.AsStrMap()
		if err != nil && !valkey.IsValkeyNil(err) {
			return false, fmt.Errorf("ingest health: %w", err)
		}
		var h MinuteHealth
		for field, s := range m {
			n, err := strconv.ParseInt(s, 10, 64)
			if err != nil {
				return false, fmt.Errorf("ingest health: field %s: %w", field, err)
			}
			switch field {
			case healthAccepted:
				h.Accepted = n
			case healthRejected:
				h.Rejected = n
			case healthBackpressure:
				h.Backpressure = n
			}
		}
		minutes = append(minutes, h)
	}
	return Degraded(minutes), nil
}
