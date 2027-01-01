package ingest

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// Ingest outcomes are the durable record of what the edge did with the
// records it was sent (table ingest_outcomes, migration 00027): accepted,
// filtered, rate limited, invalid, refused by the catalog, or answered 503.
// The edge counts each call's outcomes in the call's tally, as it does for
// the Valkey counters, and Outcomes sums them per project, app, minute,
// signal, outcome and reason in memory and writes the sums through the sink
// every outcomesFlushEvery. Unlike the Valkey counters they are kept without
// Valkey and for 400 days.
//
// Records not tied to a known app count on the project-level row only when
// they carry the call's bytes; otherwise they are in Prometheus only, as for
// the Valkey counters.

// Outcome values of ingest_outcomes.
const (
	OutcomeAccepted           = "accepted"
	OutcomeFiltered           = "filtered"
	OutcomeRateLimited        = "rate_limited"
	OutcomeInvalid            = "invalid"
	OutcomeRejected           = "rejected"
	OutcomeStorageUnavailable = "storage_unavailable"
	// OutcomeLimited counts accepted records stored as base records only
	// (spike protection); they are in accepted too.
	OutcomeLimited = "limited"
)

const (
	// outcomesFlushEvery is how often the summed outcomes are written.
	outcomesFlushEvery = 10 * time.Second
	// outcomesFlushTimeout bounds one write, the last one at shutdown too.
	outcomesFlushTimeout = 10 * time.Second
)

// outcomeOf maps a rejection reason to its outcome.
func outcomeOf(reason string) string {
	switch {
	case reason == ReasonRecordsPerMinute || reason == ReasonBytesPerDay || reason == ReasonKeyRecordsPerMinute:
		return OutcomeRateLimited
	case strings.HasPrefix(reason, "filtered_"):
		return OutcomeFiltered
	case reason == ReasonInvalid:
		return OutcomeInvalid
	case reason == ReasonStorageUnavailable:
		return OutcomeStorageUnavailable
	default:
		// The catalog's refusals: unknown or deleted app, app or environment limits.
		return OutcomeRejected
	}
}

// categoryOf maps an edge signal to the category of its outcomes: the OTLP
// signals count with their native ones.
func categoryOf(signal string) string {
	switch signal {
	case "otlp_spans":
		return "spans"
	case "otlp_logs":
		return "logs"
	case signalRum:
		return "rum_events"
	case signalRumReplay:
		return "rum_replay_segments"
	default:
		return signal
	}
}

type outcomeKey struct {
	project, app              uuid.UUID
	bucket                    time.Time
	category, outcome, reason string
}

type outcomeSum struct {
	quantity, bytes uint64
}

// Outcomes sums ingest outcomes in memory and writes them through the sink.
// Run it as a service; without Run nothing is written.
type Outcomes struct {
	sink   pipeline.OutcomeSink
	logger *slog.Logger
	now    func() time.Time

	mu   sync.Mutex
	sums map[outcomeKey]*outcomeSum
}

// NewOutcomes returns an Outcomes writing through sink.
func NewOutcomes(sink pipeline.OutcomeSink, logger *slog.Logger) *Outcomes {
	return &Outcomes{sink: sink, logger: logger, now: time.Now, sums: map[outcomeKey]*outcomeSum{}}
}

// WithOutcomes makes the edge record the outcome of every record in o; nil
// records none.
func (e *Edge) WithOutcomes(o *Outcomes) *Edge {
	e.outcomes = o
	return e
}

// record adds a call's tally under signal.
func (o *Outcomes) record(signal string, t tally) {
	if o == nil || len(t) == 0 {
		return
	}
	call := t[uuid.Nil]
	if call == nil || call.project == uuid.Nil {
		return
	}
	bucket := o.now().UTC().Truncate(time.Minute)
	category := categoryOf(signal)
	key := func(app uuid.UUID, outcome, reason string) outcomeKey {
		return outcomeKey{project: call.project, app: app, bucket: bucket, category: category, outcome: outcome, reason: reason}
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	add := func(k outcomeKey, quantity, bytes int64) {
		if quantity <= 0 && bytes <= 0 {
			return
		}
		s, ok := o.sums[k]
		if !ok {
			s = &outcomeSum{}
			o.sums[k] = s
		}
		s.quantity += uint64(max(quantity, 0))
		s.bytes += uint64(max(bytes, 0))
	}
	add(key(uuid.Nil, OutcomeAccepted, ""), 0, call.bytes)
	for app, a := range t {
		if app == uuid.Nil {
			continue
		}
		add(key(app, OutcomeAccepted, ""), a.Accepted, 0)
		for reason, n := range a.RejectedBy {
			add(key(app, outcomeOf(reason), reason), n, 0)
		}
		for reason, n := range a.LimitedBy {
			add(key(app, OutcomeLimited, reason), n, 0)
		}
	}
}

// Run writes the sums every outcomesFlushEvery until ctx is cancelled, then
// writes what is left.
func (o *Outcomes) Run(ctx context.Context) error {
	ticker := time.NewTicker(outcomesFlushEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			o.flush(ctx)
		case <-ctx.Done():
			o.flush(context.WithoutCancel(ctx))
			return nil
		}
	}
}

// flush writes and clears the sums. A failed write puts them back, so they
// go with the next one.
func (o *Outcomes) flush(ctx context.Context) {
	o.mu.Lock()
	sums := o.sums
	o.sums = map[outcomeKey]*outcomeSum{}
	o.mu.Unlock()
	if len(sums) == 0 {
		return
	}
	rows := make([]pipeline.OutcomeRow, 0, len(sums))
	for k, s := range sums {
		rows = append(rows, pipeline.OutcomeRow{
			ProjectID: k.project, AppID: k.app, Bucket: k.bucket, Category: k.category,
			Outcome: k.outcome, Reason: k.reason, Quantity: s.quantity, Bytes: s.bytes,
		})
	}
	ctx, cancel := context.WithTimeout(ctx, outcomesFlushTimeout)
	defer cancel()
	if err := o.sink.SubmitOutcomes(ctx, rows); err != nil {
		o.logger.Warn("ingest outcomes not written; kept for the next write", "rows", len(rows), "error", err)
		o.mu.Lock()
		for k, s := range sums {
			if cur, ok := o.sums[k]; ok {
				cur.quantity += s.quantity
				cur.bytes += s.bytes
			} else {
				o.sums[k] = s
			}
		}
		o.mu.Unlock()
	}
}
