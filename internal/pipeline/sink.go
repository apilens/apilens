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
	SubmitLlmCalls(ctx context.Context, rows []LlmCallRow) error
	SubmitLlmContent(ctx context.Context, rows []LlmContentRow) error
	SubmitLlmPending(ctx context.Context, rows []LlmPendingRow) error
	SubmitRumEvents(ctx context.Context, rows []RumEventRow) error
	SubmitRumReplaySegments(ctx context.Context, rows []RumReplaySegmentRow) error
}

// Inserters bundles the per-table writers used by the direct sink.
type Inserters struct {
	Requests  Inserter[RequestRow]
	Logs      Inserter[LogRow]
	Spans     Inserter[SpanRow]
	Deploys   Inserter[DeployRow]
	Resources Inserter[ResourceRow]
	LlmCalls  Inserter[LlmCallRow]
	// LlmContent writes the message blobs, then the call to message mapping.
	LlmContent Inserter[LlmContentRow]
	// LlmPending holds framework-span calls until the reconcile job links them.
	LlmPending Inserter[LlmPendingRow]
	// RumEvents writes browser events (ADR 0019).
	RumEvents Inserter[RumEventRow]
	// RumReplaySegments writes session replay segments (ADR 0020).
	RumReplaySegments Inserter[RumReplaySegmentRow]
}

// DirectSink batches rows in-process and writes them straight to ClickHouse.
type DirectSink struct {
	requests   *Batcher[RequestRow]
	logs       *Batcher[LogRow]
	spans      *Batcher[SpanRow]
	deploys    *Batcher[DeployRow]
	resources  *Batcher[ResourceRow]
	llmCalls   *Batcher[LlmCallRow]
	llmContent *Batcher[LlmContentRow]
	llmPending *Batcher[LlmPendingRow]
	rumEvents  *Batcher[RumEventRow]
	rumReplays *Batcher[RumReplaySegmentRow]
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
		llmCalls:   NewBatcher("api_llm_calls", ins.LlmCalls, opts, logger, m),
		llmContent: NewBatcher("api_llm_content", ins.LlmContent, contentOpts(small), logger, m).WithSize(LlmContentBytes),
		llmPending: NewBatcher("api_llm_calls_pending", ins.LlmPending, small, logger, m),
		rumEvents:  NewBatcher("rum_events", ins.RumEvents, opts, logger, m),
		rumReplays: NewBatcher("rum_replay_segments", ins.RumReplaySegments, replayOpts(small), logger, m).WithSize(RumReplaySegmentBytes),
	}
}

// Run runs all batchers until ctx is cancelled and they have drained.
func (s *DirectSink) Run(ctx context.Context) error {
	var wg sync.WaitGroup
	for _, run := range []func(context.Context) error{s.requests.Run, s.logs.Run, s.spans.Run, s.deploys.Run, s.resources.Run, s.llmCalls.Run, s.llmContent.Run, s.llmPending.Run, s.rumEvents.Run, s.rumReplays.Run} {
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

// SubmitLlmCalls implements Sink.
func (s *DirectSink) SubmitLlmCalls(ctx context.Context, rows []LlmCallRow) error {
	return s.llmCalls.Submit(ctx, rows)
}

// SubmitLlmPending implements Sink.
func (s *DirectSink) SubmitLlmPending(ctx context.Context, rows []LlmPendingRow) error {
	return s.llmPending.Submit(ctx, rows)
}

// SubmitRumEvents implements Sink.
func (s *DirectSink) SubmitRumEvents(ctx context.Context, rows []RumEventRow) error {
	return s.rumEvents.Submit(ctx, rows)
}

// SubmitRumReplaySegments implements Sink.
func (s *DirectSink) SubmitRumReplaySegments(ctx context.Context, rows []RumReplaySegmentRow) error {
	return s.rumReplays.Submit(ctx, rows)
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

// SubmitLlmContent implements Sink.
func (s *DirectSink) SubmitLlmContent(ctx context.Context, rows []LlmContentRow) error {
	return s.llmContent.Submit(ctx, rows)
}

// contentOpts are the LLM content batcher's options: it always acks on flush
// (the edge writes content after answering and remembers a blob as written
// only once it is stored), flushes at 8 MiB, and queues few submissions (each
// at most a few MiB), so queued content stays bounded in bytes.
func contentOpts(o BatcherOptions) BatcherOptions {
	o.WaitForFlush = true
	o.BatchBytes = 8 << 20
	o.QueueSize = min(max(o.QueueSize, 1), 16)
	return o
}

// LlmContentBytes is what a content row weighs in a batch.
func LlmContentBytes(r LlmContentRow) int {
	n := len(r.Path) + 256
	for _, h := range r.Hashes {
		n += len(h)
	}
	for _, b := range r.Blobs {
		n += len(b.Message) + len(b.Hash)
	}
	return n
}
