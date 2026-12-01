package ingest

import (
	"encoding/json"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/pipeline"
)

// LLM call limits (ADR 0011).
const (
	maxLlmLabelChars = 128     // provider, model, operation, tiers, error type
	maxLlmTokens     = 1 << 32 // per bucket; more is a broken counter, not a call
	maxLlmToolCalls  = 32
	maxLlmAttempt    = 100
	llmDedupeWindow  = 10 * time.Minute
	llmDedupeEntries = 200_000 // per generation
)

// llmCallRecord is one LLM call on POST /v1/llm-calls. Token buckets never
// overlap: the SDK subtracts cached tokens from input and reasoning tokens
// from output before sending.
type llmCallRecord struct {
	ProjectSlug     string   `json:"project_slug"`
	AppID           string   `json:"app_id"`
	Timestamp       flexTime `json:"timestamp"`
	Environment     string   `json:"environment"`
	TraceID         string   `json:"trace_id"`
	SpanID          string   `json:"span_id"`
	ResponseID      string   `json:"response_id"`
	Attribution     string   `json:"attribution"`
	Method          string   `json:"method"`
	Path            string   `json:"path"`
	ConsumerID      string   `json:"consumer_id"`
	ConsumerName    string   `json:"consumer_name"`
	ConsumerGroup   string   `json:"consumer_group"`
	JobName         string   `json:"job_name"`
	Provider        string   `json:"provider"`
	RequestModel    string   `json:"request_model"`
	ResponseModel   string   `json:"response_model"`
	Operation       string   `json:"operation"`
	ServiceTier     string   `json:"service_tier"`
	Usage           llmUsage `json:"usage"`
	Units           float64  `json:"units"`
	UnitKind        string   `json:"unit_kind"`
	ProviderCostUSD *float64 `json:"provider_cost_usd"`
	Status          string   `json:"status"`
	ErrorType       string   `json:"error_type"`
	FinishReason    string   `json:"finish_reason"`
	Attempt         int      `json:"attempt"`
	Streaming       bool     `json:"streaming"`
	UsageEstimated  bool     `json:"usage_estimated"`
	AfterResponse   bool     `json:"after_response"`
	DurationMs      float64  `json:"duration_ms"`
	TTFTMs          *float64 `json:"ttft_ms"`
	AgentName       string   `json:"agent_name"`
	ConversationID  string   `json:"conversation_id"`
	ToolCalls       []string `json:"tool_calls"`
	CaptureLayer    string   `json:"capture_layer"`
	SDK             string   `json:"sdk"`
	Release         string   `json:"release"`
}

type llmUsage struct {
	Input        int64 `json:"input"`
	CacheRead    int64 `json:"cache_read"`
	CacheWrite5m int64 `json:"cache_write_5m"`
	CacheWrite1h int64 `json:"cache_write_1h"`
	Output       int64 `json:"output"`
	Reasoning    int64 `json:"reasoning"`
	AudioIn      int64 `json:"audio_in"`
	AudioOut     int64 `json:"audio_out"`
	ImageIn      int64 `json:"image_in"`
}

func (u llmUsage) valid() bool {
	for _, n := range []int64{u.Input, u.CacheRead, u.CacheWrite5m, u.CacheWrite1h, u.Output, u.Reasoning, u.AudioIn, u.AudioOut, u.ImageIn} {
		if n < 0 || n > maxLlmTokens {
			return false
		}
	}
	return true
}

func (e *Edge) handleLlmCalls(w http.ResponseWriter, r *http.Request) {
	const signal = "llm_calls"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	var body struct {
		LlmCalls []json.RawMessage `json:"llm_calls"`
	}
	size, aerr := e.decodeBatch(w, r, &body)
	if aerr == nil {
		aerr = e.checkCount(len(body.LlmCalls))
	}
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	t := tally{}
	defer e.flushStats(r.Context(), t)
	now := e.now()
	inv := &invalidRecords{}
	recs := parseRecords(body.LlmCalls, "llm_calls", func(rec llmCallRecord) string { return rec.AppID }, func(rec llmCallRecord) string {
		switch {
		case !validTimestamp(rec.Timestamp.Time, now):
			return ".timestamp is missing or out of range"
		case llmLabel(rec.Provider) == "":
			return ".provider is required"
		case llmLabel(rec.RequestModel) == "" && llmLabel(rec.ResponseModel) == "":
			return ": request_model or response_model is required"
		case !rec.Usage.valid():
			return ".usage buckets must be between 0 and 2^32"
		case rec.Units < 0 || math.IsNaN(rec.Units) || math.IsInf(rec.Units, 0):
			return ".units must be a non-negative number"
		case rec.ProviderCostUSD != nil && (*rec.ProviderCostUSD < 0 || math.IsNaN(*rec.ProviderCostUSD) || *rec.ProviderCostUSD > 1e6):
			return ".provider_cost_usd must be between 0 and 1000000"
		case rec.TraceID != "" && hexID(rec.TraceID, traceIDHexLen) == "":
			return ".trace_id must be a W3C hex id"
		case rec.SpanID != "" && hexID(rec.SpanID, spanIDHexLen) == "":
			return ".span_id must be a W3C hex id"
		}
		return ""
	}, inv)
	e.rejectInvalid(r.Context(), p.ProjectID, signal, inv, t)
	if len(recs) == 0 {
		e.answer(w, signal, 0, nil, inv)
		return
	}
	slugs, idents := make([]string, len(recs)), make([]string, len(recs))
	for i, rec := range recs {
		slugs[i], idents[i] = rec.ProjectSlug, rec.AppID
	}
	if aerr := e.admit(r.Context(), p, len(recs), size, t); aerr != nil {
		e.rejectRecords(r.Context(), p.ProjectID, signal, idents, t)
		e.fail(w, signal, aerr)
		return
	}
	envs := recordEnvs(recs, func(rec llmCallRecord) string { return rec.Environment })
	batch, aerr := e.resolveBatch(r.Context(), signal, p, slugs, idents, envs, false, t)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	recs = filterRecords(recs, func(rec llmCallRecord) string { return rec.AppID }, batch)
	apps := batch.apps

	cat, err := llmprice.Default()
	if err != nil {
		e.logger.Error("llm price catalog unavailable", "error", err)
	}
	rs := e.redactors(p.ProjectID)
	rows := make([]pipeline.LlmCallRow, 0, len(recs))
	var keys []string
	inBatch := map[string]bool{}
	for _, rec := range recs {
		appID := apps[strings.TrimSpace(rec.AppID)]
		responseID := short(rec.ResponseID)
		if responseID != "" {
			// The same call reported twice (the SDK and a framework instrumentor).
			key := p.ProjectID.String() + "\x00" + responseID
			if inBatch[key] || e.llmSeen.has(key, now) {
				continue
			}
			inBatch[key] = true
			keys = append(keys, key)
		}
		redactor, aerr := rs.get(r.Context(), appID)
		if aerr != nil {
			e.fail(w, signal, aerr)
			return
		}
		row := llmCallRow(rec)
		row.ProjectID, row.AppID = p.ProjectID, appID
		row.ResponseID = responseID
		row.Path = short(redactor.RawPath(rec.Path))
		if cat != nil {
			inputTotal := row.InputTokens + row.CacheRead + row.CacheWrite5m + row.CacheWrite1h
			model := row.ResponseModel
			if model == "" {
				model = row.RequestModel
			}
			row.PricingTier = cat.PricingTier(row.Provider, model, row.Operation, inputTotal)
		}
		rows = append(rows, row)
	}
	if len(rows) > 0 {
		if err := e.sink.SubmitLlmCalls(r.Context(), rows); err != nil {
			e.records.WithLabelValues(signal, "failed").Add(float64(len(rows)))
			for _, row := range rows {
				t.reject(row.AppID, ReasonStorageUnavailable, 1)
			}
			e.fail(w, signal, e.submitError(err))
			return
		}
	}
	// Only stored calls are remembered, so a retry after a failed write is not taken for a duplicate.
	e.llmSeen.add(keys, now)
	for _, row := range rows {
		t.accept(row.AppID, row.Environment)
	}
	e.answer(w, signal, len(rows), batch, inv)
}

// llmCallRow normalises a record. Project, app, response id, path and
// pricing tier are set by the caller.
func llmCallRow(rec llmCallRecord) pipeline.LlmCallRow {
	method := strings.ToUpper(truncate(strings.TrimSpace(rec.Method), 16))
	jobName := short(rec.JobName)
	row := pipeline.LlmCallRow{
		Environment:     environment(rec.Environment),
		Timestamp:       rec.Timestamp.Time,
		TraceID:         hexID(rec.TraceID, traceIDHexLen),
		SpanID:          hexID(rec.SpanID, spanIDHexLen),
		Attribution:     llmAttribution(rec.Attribution, method, rec.Path, jobName),
		Method:          method,
		ConsumerID:      short(rec.ConsumerID),
		ConsumerName:    short(rec.ConsumerName),
		ConsumerGroup:   short(rec.ConsumerGroup),
		JobName:         jobName,
		Provider:        strings.ToLower(llmLabel(rec.Provider)),
		RequestModel:    llmLabel(rec.RequestModel),
		ResponseModel:   llmLabel(rec.ResponseModel),
		Operation:       llmOperation(rec.Operation),
		ServiceTier:     llmprice.ServiceTier(rec.ServiceTier),
		InputTokens:     uint64(rec.Usage.Input),        // #nosec G115 -- validated 0..2^32
		CacheRead:       uint64(rec.Usage.CacheRead),    // #nosec G115
		CacheWrite5m:    uint64(rec.Usage.CacheWrite5m), // #nosec G115
		CacheWrite1h:    uint64(rec.Usage.CacheWrite1h), // #nosec G115
		OutputTokens:    uint64(rec.Usage.Output),       // #nosec G115
		ReasoningTokens: uint64(rec.Usage.Reasoning),    // #nosec G115
		AudioIn:         uint64(rec.Usage.AudioIn),      // #nosec G115
		AudioOut:        uint64(rec.Usage.AudioOut),     // #nosec G115
		ImageIn:         uint64(rec.Usage.ImageIn),      // #nosec G115
		Units:           rec.Units,
		UnitKind:        strings.ToLower(llmLabel(rec.UnitKind)),
		Status:          "ok",
		ErrorType:       llmLabel(rec.ErrorType),
		FinishReason:    strings.ToLower(llmLabel(rec.FinishReason)),
		Attempt:         uint16(min(max(rec.Attempt, 1), maxLlmAttempt)), // #nosec G115 -- clamped
		Streaming:       rec.Streaming,
		UsageEstimated:  rec.UsageEstimated,
		AfterResponse:   rec.AfterResponse,
		DurationMs:      nonNegative(rec.DurationMs),
		AgentName:       llmLabel(rec.AgentName),
		ConversationID:  short(rec.ConversationID),
		CaptureLayer:    llmCaptureLayer(rec.CaptureLayer),
		SDKName:         llmLabel(rec.SDK),
		Release:         release(rec.Release),
	}
	if row.Units == 0 {
		row.UnitKind = ""
	}
	if strings.EqualFold(strings.TrimSpace(rec.Status), "error") || row.ErrorType != "" {
		row.Status = "error"
	}
	if rec.ProviderCostUSD != nil {
		nusd := uint64(math.Round(*rec.ProviderCostUSD * 1e9)) // #nosec G115 -- validated 0..1e6 USD
		row.ProviderCostNUSD = &nusd
	}
	if rec.TTFTMs != nil && *rec.TTFTMs >= 0 && !math.IsNaN(*rec.TTFTMs) {
		ttft := *rec.TTFTMs
		row.TTFTMs = &ttft
	}
	for _, tool := range rec.ToolCalls {
		if len(row.ToolCalls) == maxLlmToolCalls {
			break
		}
		if name := llmLabel(tool); name != "" {
			row.ToolCalls = append(row.ToolCalls, name)
		}
	}
	return row
}

func llmLabel(s string) string { return truncate(strings.TrimSpace(s), maxLlmLabelChars) }

// llmAttribution keeps the SDK's attribution when it is one we know, else
// derives it: a request when the call names an endpoint, a job when it
// names one, none otherwise.
func llmAttribution(a, method, path, job string) string {
	switch a = strings.ToLower(strings.TrimSpace(a)); a {
	case "request", "job", "propagated", "none":
		return a
	}
	switch {
	case method != "" && strings.TrimSpace(path) != "":
		return "request"
	case job != "":
		return "job"
	}
	return "none"
}

// llmOperations are the operation names stored as is (GenAI semantic
// conventions plus the billing kinds the catalog prices); anything else is
// stored as "other".
var llmOperations = map[string]bool{
	"chat": true, "text_completion": true, "generate_content": true, "responses": true, "embeddings": true,
	"image_generation": true, "audio_speech": true, "audio_transcription": true, "rerank": true,
	"moderation": true, "batch_submit": true,
}

func llmOperation(op string) string {
	op = strings.ToLower(strings.TrimSpace(op))
	if op == "" {
		return "chat"
	}
	if llmOperations[op] {
		return op
	}
	return "other"
}

func llmCaptureLayer(l string) string {
	switch l = strings.ToLower(strings.TrimSpace(l)); l {
	case "client", "http", "otel":
		return l
	}
	return "client"
}

// llmDedupe remembers the response ids seen in roughly the last
// llmDedupeWindow per ingest process, in two generations so memory stays
// bounded without per-entry timestamps. A call reported by two
// instrumentations within the window is stored once; one reported across
// ingest replicas may be stored twice (best effort, ADR 0011).
type llmDedupe struct {
	mu        sync.Mutex
	cur, prev map[string]struct{}
	rotated   time.Time
}

func (d *llmDedupe) has(key string, now time.Time) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.rotate(now)
	_, inCur := d.cur[key]
	_, inPrev := d.prev[key]
	return inCur || inPrev
}

func (d *llmDedupe) add(keys []string, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, k := range keys {
		d.rotate(now)
		d.cur[k] = struct{}{}
	}
}

func (d *llmDedupe) rotate(now time.Time) {
	switch elapsed := now.Sub(d.rotated); {
	case d.cur == nil || elapsed >= llmDedupeWindow:
		d.prev, d.cur, d.rotated = nil, make(map[string]struct{}), now
	case elapsed >= llmDedupeWindow/2 || len(d.cur) >= llmDedupeEntries:
		d.prev, d.cur, d.rotated = d.cur, make(map[string]struct{}), now
	}
}
