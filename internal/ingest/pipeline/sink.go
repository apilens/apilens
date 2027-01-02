package pipeline

import (
	"context"
	"log/slog"
	"sync"

	"github.com/apilens/apilens/internal/platform/config"
)

// Sink accepts validated rows from the edge.
type Sink interface {
	SubmitRequests(ctx context.Context, rows []RequestRow) error
	SubmitLogs(ctx context.Context, rows []LogRow) error
	SubmitSpans(ctx context.Context, rows []SpanRow) error
	SubmitDeploys(ctx context.Context, rows []DeployRow) error
	SubmitResources(ctx context.Context, rows []ResourceRow) error
	SubmitRumEvents(ctx context.Context, rows []RumEventRow) error
	SubmitRumReplaySegments(ctx context.Context, rows []RumReplaySegmentRow) error
}

// OutcomeSink accepts the edge's ingest outcomes (table ingest_outcomes).
type OutcomeSink interface {
	SubmitOutcomes(ctx context.Context, rows []OutcomeRow) error
}

// Inserters bundles the per-table writers used by the direct sink.
type Inserters struct {
	Requests  Inserter[RequestRow]
	Logs      Inserter[LogRow]
	Spans     Inserter[SpanRow]
	Deploys   Inserter[DeployRow]
	Resources Inserter[ResourceRow]
	// RumEvents writes browser events (ADR 0019).
	RumEvents Inserter[RumEventRow]
	// RumReplaySegments writes session replay segments (ADR 0020).
	RumReplaySegments Inserter[RumReplaySegmentRow]
	// Outcomes writes what the edge did with the records it was sent.
	Outcomes Inserter[OutcomeRow]
}

// DirectSink batches rows in-process and writes them straight to ClickHouse.
type DirectSink struct {
	requests   *Batcher[RequestRow]
	logs       *Batcher[LogRow]
	spans      *Batcher[SpanRow]
	deploys    *Batcher[DeployRow]
	resources  *Batcher[ResourceRow]
	rumEvents  *Batcher[RumEventRow]
	rumReplays *Batcher[RumReplaySegmentRow]
	outcomes   *Batcher[OutcomeRow]
}

// NewDirectSink builds the sink; Run starts its batchers.
func NewDirectSink(cfg config.SinkConfig, ins Inserters, logger *slog.Logger, m *Metrics) *DirectSink {
	opts := BatcherOptions{
		BatchSize:     cfg.BatchSize,
		FlushInterval: cfg.FlushInterval,
		QueueSize:     cfg.QueueSize,
		Workers:       2,
		InsertTimeout: cfg.InsertTimeout,
		RetryWindow:   cfg.RetryWindow,
		WaitForFlush:  cfg.Ack == "flush",
	}
	small := opts
	small.Workers = 1
	return &DirectSink{
		requests:   NewBatcher("api_requests", ins.Requests, opts, logger, m),
		logs:       NewBatcher("api_logs", ins.Logs, opts, logger, m),
		spans:      NewBatcher("api_spans", ins.Spans, opts, logger, m),
		deploys:    NewBatcher("api_deploys", ins.Deploys, small, logger, m),
		resources:  NewBatcher("app_instance_resources", ins.Resources, small, logger, m),
		rumEvents:  NewBatcher("rum_events", ins.RumEvents, opts, logger, m),
		rumReplays: NewBatcher("rum_replay_segments", ins.RumReplaySegments, replayOpts(small), logger, m).WithSize(RumReplaySegmentBytes),
		outcomes:   NewBatcher("ingest_outcomes", ins.Outcomes, small, logger, m),
	}
}

// WithSpool makes every batcher of the sink keep the batches ClickHouse
// could not take in spool, and replay them (see Spool). Call it before Run.
func (s *DirectSink) WithSpool(spool *Spool) error {
	for _, with := range []func(*Spool) error{
		spoolOf(s.requests), spoolOf(s.logs), spoolOf(s.spans), spoolOf(s.deploys), spoolOf(s.resources),
		spoolOf(s.rumEvents), spoolOf(s.rumReplays), spoolOf(s.outcomes),
	} {
		if err := with(spool); err != nil {
			return err
		}
	}
	return nil
}

func spoolOf[T any](b *Batcher[T]) func(*Spool) error {
	return func(spool *Spool) error {
		_, err := b.WithSpool(spool)
		return err
	}
}

// Run runs all batchers until ctx is cancelled and they have drained.
func (s *DirectSink) Run(ctx context.Context) error {
	var wg sync.WaitGroup
	for _, run := range []func(context.Context) error{s.requests.Run, s.logs.Run, s.spans.Run, s.deploys.Run, s.resources.Run, s.rumEvents.Run, s.rumReplays.Run, s.outcomes.Run} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = run(ctx)
		}()
	}
	wg.Wait()
	return nil
}

// SubmitRequests implements Sink.
func (s *DirectSink) SubmitRequests(ctx context.Context, rows []RequestRow) error {
	return s.requests.Submit(ctx, rows)
}

// SubmitLogs implements Sink.
func (s *DirectSink) SubmitLogs(ctx context.Context, rows []LogRow) error {
	return s.logs.Submit(ctx, rows)
}

// SubmitSpans implements Sink.
func (s *DirectSink) SubmitSpans(ctx context.Context, rows []SpanRow) error {
	return s.spans.Submit(ctx, rows)
}

// SubmitDeploys implements Sink.
func (s *DirectSink) SubmitDeploys(ctx context.Context, rows []DeployRow) error {
	return s.deploys.Submit(ctx, rows)
}

// SubmitResources implements Sink.
func (s *DirectSink) SubmitResources(ctx context.Context, rows []ResourceRow) error {
	return s.resources.Submit(ctx, rows)
}

// SubmitRumEvents implements Sink.
func (s *DirectSink) SubmitRumEvents(ctx context.Context, rows []RumEventRow) error {
	return s.rumEvents.Submit(ctx, rows)
}

// SubmitRumReplaySegments implements Sink.
func (s *DirectSink) SubmitRumReplaySegments(ctx context.Context, rows []RumReplaySegmentRow) error {
	return s.rumReplays.Submit(ctx, rows)
}

// SubmitOutcomes implements OutcomeSink.
func (s *DirectSink) SubmitOutcomes(ctx context.Context, rows []OutcomeRow) error {
	return s.outcomes.Submit(ctx, rows)
}

// replayOpts are the replay segment batcher's options: a segment carries its
// recording (up to a few MiB), so the batcher flushes at 8 MiB and queues few
// submissions, which keeps queued recordings bounded in bytes.
func replayOpts(o BatcherOptions) BatcherOptions {
	o.BatchBytes = 8 << 20
	o.QueueSize = min(max(o.QueueSize, 1), 32)
	return o
}

// RumReplaySegmentBytes is what a replay segment weighs in a batch.
func RumReplaySegmentBytes(r RumReplaySegmentRow) int {
	n := len(r.Payload) + 256
	for _, c := range r.Clicks {
		n += len(c.Target) + len(c.Text) + 16
	}
	for _, l := range r.Console {
		n += len(l.Message) + 16
	}
	return n
}
