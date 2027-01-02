package ingest

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/hashicorp/golang-lru/v2/expirable"
	"github.com/valkey-io/valkey-go"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

// Spike protection (pricing plan, "Quotas"). A billing cap never answers
// 429; neither does a traffic spike. While a project ingests far more
// records in a minute than it usually does, the edge keeps taking its
// request records but stores the successful ones (status below 400) as base
// records only: no headers or bodies, sampled false, so they still count in
// every metric. Errors, logs and spans keep their full detail. The answer
// carries X-APILens-Capture: limited and X-APILens-Capture-Reason: spike.
//
// The baseline is the project's average accepted records per minute over
// the last 7 complete UTC days, from the per project and day usage counter
// (usage.go); the current minute is the per project and minute health
// counter (health.go). Both live in Valkey: without it, or while it does not
// answer, there is no spike protection (fail open).

const (
	// ReasonSpike is the capture-limited reason of request records stored
	// as base records during a spike: the `reason` label of
	// apilens_ingest_capture_limited_total and the limited:<reason> usage
	// field.
	ReasonSpike = "spike"

	// HeaderCapture and HeaderCaptureReason tell the SDK its detail was
	// dropped ("limited") and why.
	HeaderCapture       = "X-APILens-Capture"
	HeaderCaptureReason = "X-APILens-Capture-Reason"
	captureLimited      = "limited"

	// spikeBaselineDays is how many complete UTC days the baseline averages.
	spikeBaselineDays = 7
	// spikeBaselineTTL is how long a project's baseline is kept in process.
	spikeBaselineTTL = 10 * time.Minute
	// spikeCacheSize bounds the projects whose baseline is cached.
	spikeCacheSize = 10000
)

// SpikeDetector tells whether a project's traffic is spiking.
type SpikeDetector interface {
	// Spiking reports whether incoming more records in the current minute
	// of now would put the project over its spike threshold.
	Spiking(ctx context.Context, projectID uuid.UUID, now time.Time, incoming int) (bool, error)
}

// WithSpikes turns spike protection on; nil turns it off.
func (e *Edge) WithSpikes(d SpikeDetector) *Edge {
	e.spikes = d
	return e
}

// spikeBaseline returns the average accepted records per minute over the
// days (oldest first, spikeBaselineDays complete UTC days) and whether there
// is enough history for one. present tells the days the counter has a value
// for; history starts at the oldest such day. That day may be partial (the
// counter started mid-day) unless it is the oldest of the window, so it is
// left out then, and at least one complete day must remain.
func spikeBaseline(accepted []int64, present []bool) (float64, bool) {
	first := -1
	for i, ok := range present {
		if ok {
			first = i
			break
		}
	}
	if first > 0 {
		first++ // possibly partial
	}
	if first < 0 || first >= len(accepted) {
		return 0, false
	}
	var sum int64
	for _, n := range accepted[first:] {
		sum += n
	}
	minutes := float64(len(accepted)-first) * 24 * 60
	return float64(sum) / minutes, true
}

// spikeThreshold is the most records a minute may accept before it is a
// spike: multiplier times the baseline, never below the floor.
func spikeThreshold(cfg config.SpikeConfig, baseline float64) int64 {
	return max(cfg.FloorPerMinute, int64(math.Ceil(cfg.Multiplier*baseline)))
}

// ValkeySpikes detects spikes from the usage and health counters that
// *ValkeyStats keeps in Valkey.
type ValkeySpikes struct {
	client valkey.Client
	cfg    config.SpikeConfig
	// baselines caches each project's baseline; !ok means not enough history.
	baselines *expirable.LRU[uuid.UUID, cachedBaseline]
}

type cachedBaseline struct {
	perMinute float64
	ok        bool
	day       time.Time // the UTC day it was computed on
}

// NewValkeySpikes returns a detector over client with cfg's thresholds.
func NewValkeySpikes(client valkey.Client, cfg config.SpikeConfig) *ValkeySpikes {
	return &ValkeySpikes{
		client:    client,
		cfg:       cfg,
		baselines: expirable.NewLRU[uuid.UUID, cachedBaseline](spikeCacheSize, nil, spikeBaselineTTL),
	}
}

// Spiking implements SpikeDetector. A project without a day of history is
// never spiking. The baseline is cached for spikeBaselineTTL (and recomputed
// when the UTC day changes), so the hot path reads one counter per call.
func (v *ValkeySpikes) Spiking(ctx context.Context, projectID uuid.UUID, now time.Time, incoming int) (bool, error) {
	b, err := v.baseline(ctx, projectID, now)
	if err != nil || !b.ok {
		return false, err
	}
	current, err := v.client.Do(ctx, v.client.B().Hget().Key(healthKey(projectID, now)).Field(healthAccepted).Build()).AsInt64()
	if err != nil && !valkey.IsValkeyNil(err) {
		return false, fmt.Errorf("ingest spikes: %w", err)
	}
	return current+int64(incoming) > spikeThreshold(v.cfg, b.perMinute), nil
}

func (v *ValkeySpikes) baseline(ctx context.Context, projectID uuid.UUID, now time.Time) (cachedBaseline, error) {
	today := now.UTC().Truncate(24 * time.Hour)
	if b, ok := v.baselines.Get(projectID); ok && b.day.Equal(today) {
		return b, nil
	}
	cmds := make(valkey.Commands, spikeBaselineDays)
	for i := range cmds {
		day := today.AddDate(0, 0, i-spikeBaselineDays)
		cmds[i] = v.client.B().Hget().Key(usageKey(projectID, day)).Field(usageAccepted).Build()
	}
	accepted := make([]int64, spikeBaselineDays)
	present := make([]bool, spikeBaselineDays)
	for i, res := range v.client.DoMulti(ctx, cmds...) {
		n, err := res.AsInt64()
		if valkey.IsValkeyNil(err) {
			continue
		}
		if err != nil {
			return cachedBaseline{}, fmt.Errorf("ingest spikes: %w", err)
		}
		accepted[i], present[i] = n, true
	}
	b := cachedBaseline{day: today}
	b.perMinute, b.ok = spikeBaseline(accepted, present)
	v.baselines.Add(projectID, b)
	return b, nil
}

// spikeLimited reports whether the request records of a call of projectID
// that brings incoming records are stored capture-limited, and marks the
// answer. It fails open: a detector that does not answer means no spike.
func (e *Edge) spikeLimited(ctx context.Context, w http.ResponseWriter, projectID uuid.UUID, incoming int) bool {
	if e.spikes == nil || incoming <= 0 {
		return false
	}
	spiking, err := e.spikes.Spiking(ctx, projectID, e.now(), incoming)
	if err != nil {
		e.logSpikesUnavailable(err)
		return false
	}
	if spiking {
		w.Header().Set(HeaderCapture, captureLimited)
		w.Header().Set(HeaderCaptureReason, ReasonSpike)
	}
	return spiking
}

// limitRequestRows stores the successful requests of rows as base records
// only (stripDetail) and counts each, per app, under ReasonSpike. Errors
// (status 400 and above) keep their detail.
func (e *Edge) limitRequestRows(rows []pipeline.RequestRow, t tally) {
	for i := range rows {
		if rows[i].StatusCode >= 400 {
			continue
		}
		stripDetail(&rows[i])
		e.limited.WithLabelValues(ReasonSpike).Inc()
		t.limit(rows[i].AppID, ReasonSpike)
	}
}

// stripDetail turns a request row into a base record: no headers or bodies,
// sampled out, as if the SDK had sampled it out. Its metrics (status,
// latency, sizes, consumer, dependencies) are kept.
func stripDetail(row *pipeline.RequestRow) {
	row.RequestHeaders, row.ResponseHeaders = "", ""
	row.RequestPayload, row.ResponsePayload = "", ""
	row.Sampled = false
}

func (e *Edge) logSpikesUnavailable(err error) {
	now := e.now().UnixNano()
	last := e.spikeLog.Load()
	if last != 0 && now-last < int64(quotaLogEvery) {
		return
	}
	if e.spikeLog.CompareAndSwap(last, now) {
		e.logger.Warn("ingest spike detection unavailable; storing full detail (fail open)", "error", err)
	}
}
