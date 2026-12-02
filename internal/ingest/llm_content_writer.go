package ingest

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/pipeline"
)

// LLM content is written after the edge answers (plan P8.1, review): the
// calls are already stored and acknowledged, so a slow or failing content
// write never delays the SDK, never makes it retry, and so can never store a
// call twice. Writes go through a bounded queue, by bytes; what does not fit
// is dropped and counted, never waited for.
const (
	llmContentQueueBytes = 64 << 20 // content waiting to be written, all projects
	llmContentQueueJobs  = 256      // batches waiting to be written
	llmContentChunkBytes = 4 << 20  // most content one sink submission carries
	llmContentWriters    = 2
	llmContentTimeout    = 30 * time.Second // one batch, every chunk of it
)

type llmContentJob struct {
	rows  []*pipeline.LlmContentRow
	bytes int64
}

// llmContentWriter writes content in the background, started on first use.
type llmContentWriter struct {
	start   sync.Once
	jobs    chan llmContentJob
	queued  atomic.Int64 // bytes queued or being written
	pending sync.WaitGroup

	policy LlmContentPolicySource // nil: the key's switch is the only check
	pmu    sync.Mutex
	pcache map[uuid.UUID]llmPolicyEntry
}

// LlmContentPolicySource reads whether a project (and its organization)
// stores LLM call content now, and how many switch-offs reached it (its
// epoch); the control-plane store satisfies it through an adapter.
type LlmContentPolicySource interface {
	LlmContentPolicy(ctx context.Context, project uuid.UUID) (store bool, epoch int64, err error)
}

type llmPolicyEntry struct {
	store bool
	epoch int64
	at    time.Time
}

// llmPolicyTTL is how long the writer trusts a project's switch. The key the
// call came with was checked too, but a key stays cached far longer; this
// bounds how long content can still be written after a switch-off, and the
// second purge (purge.ContentRepurgeDelay) comes after it.
const llmPolicyTTL = 10 * time.Second

// WithLlmContentPolicy makes the content writer re-check a project's switch
// when it writes (cached for llmPolicyTTL): content of a project switched off
// since its key was cached is dropped, and the recently-written cache is keyed
// by the switch-off epoch, so messages a purge deleted are written again once
// storing is back on. It returns e.
func (e *Edge) WithLlmContentPolicy(src LlmContentPolicySource) *Edge {
	e.llmWriter.policy = src
	return e
}

// llmContentPolicy is a project's switch and epoch, from the cache when fresh.
// A lookup that fails stores nothing (fail closed).
func (e *Edge) llmContentPolicy(ctx context.Context, project uuid.UUID) (bool, int64) {
	w := &e.llmWriter
	if w.policy == nil {
		return true, 0
	}
	now := e.now()
	w.pmu.Lock()
	c, ok := w.pcache[project]
	w.pmu.Unlock()
	if ok && now.Sub(c.at) < llmPolicyTTL {
		return c.store, c.epoch
	}
	store, epoch, err := w.policy.LlmContentPolicy(ctx, project)
	if err != nil {
		e.logger.Warn("llm content switch unreadable; content not stored", "error", err)
		return false, 0
	}
	w.pmu.Lock()
	if w.pcache == nil || len(w.pcache) > 100_000 {
		w.pcache = map[uuid.UUID]llmPolicyEntry{}
	}
	w.pcache[project] = llmPolicyEntry{store, epoch, now}
	w.pmu.Unlock()
	return store, epoch
}

// enqueueLlmContent hands rows to the background writer; it never blocks.
// Rows that do not fit the queue are dropped and counted.
func (e *Edge) enqueueLlmContent(rows []*pipeline.LlmContentRow) {
	if len(rows) == 0 {
		return
	}
	w := &e.llmWriter
	w.start.Do(func() {
		w.jobs = make(chan llmContentJob, llmContentQueueJobs)
		for range llmContentWriters {
			go e.writeLlmContent()
		}
	})
	var size int64
	for _, r := range rows {
		size += int64(pipeline.LlmContentBytes(*r))
	}
	if w.queued.Add(size) > llmContentQueueBytes {
		w.queued.Add(-size)
		e.llmContent.WithLabelValues("dropped").Add(float64(len(rows)))
		return
	}
	w.pending.Add(1)
	select {
	case w.jobs <- llmContentJob{rows: rows, bytes: size}:
	default:
		w.queued.Add(-size)
		w.pending.Done()
		e.llmContent.WithLabelValues("dropped").Add(float64(len(rows)))
	}
}

func (e *Edge) writeLlmContent() {
	w := &e.llmWriter
	for job := range w.jobs {
		e.storeLlmContent(job.rows)
		w.queued.Add(-job.bytes)
		w.pending.Done()
	}
}

// storeLlmContent writes rows in chunks of at most llmContentChunkBytes,
// leaving out blobs written moments ago. A blob is remembered as written only
// once the sink confirms its chunk is stored (the content batcher acks on
// flush), so a lost chunk never hides a blob from later calls.
func (e *Edge) storeLlmContent(rows []*pipeline.LlmContentRow) {
	ctx, cancel := context.WithTimeout(context.Background(), llmContentTimeout)
	defer cancel()
	// The switch now, not when the key was cached.
	epochs := map[uuid.UUID]int64{}
	kept := rows[:0:0]
	for _, r := range rows {
		store, epoch := e.llmContentPolicy(ctx, r.ProjectID)
		if !store {
			e.llmContent.WithLabelValues("not_allowed").Inc()
			continue
		}
		epochs[r.ProjectID] = epoch
		kept = append(kept, r)
	}
	rows = kept
	e.llmBlobs.fresh(rows, epochs, e.now())
	for len(rows) > 0 {
		n, size := 0, int64(0)
		for n < len(rows) && (n == 0 || size+int64(pipeline.LlmContentBytes(*rows[n])) <= llmContentChunkBytes) {
			size += int64(pipeline.LlmContentBytes(*rows[n]))
			n++
		}
		chunk := rows[:n]
		rows = rows[n:]
		out := make([]pipeline.LlmContentRow, len(chunk))
		for i, r := range chunk {
			out[i] = *r
		}
		if err := e.sink.SubmitLlmContent(ctx, out); err != nil {
			e.llmContent.WithLabelValues("failed").Add(float64(len(chunk)))
			e.logger.Warn("llm call content not stored", "calls", len(chunk), "error", err)
			continue
		}
		e.llmBlobs.written(chunk, epochs, e.now())
		e.llmContent.WithLabelValues("stored").Add(float64(len(chunk)))
	}
}

// waitLlmContent blocks until the content queued so far is written (tests).
func (e *Edge) waitLlmContent() { e.llmWriter.pending.Wait() }
