package ingest

import (
	"crypto/sha256"
	"encoding/json"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/pipeline"
)

// LLM call limits (ADR 0011).
const (
	maxLlmLabelChars = 128     // provider, model, operation, tiers, error type
	maxLlmTokens     = 1 << 32 // per bucket; more is a broken counter, not a call
	maxLlmToolCalls  = 32
	maxLlmAttempt    = 100
	maxLlmUnits      = 1e9
	maxLlmDurationMs = 24 * 60 * 60 * 1000 // one bad clock must not stretch every chart
	llmMaxAge        = 7 * 24 * time.Hour  // late rows would land in old partitions and rollups
	llmDedupeWindow  = 10 * time.Minute
	llmDedupeEntries = 500_000 // per generation, all projects
	llmDedupeProject = 100_000 // per generation and project, so one project cannot flush the others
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
		case now.Sub(rec.Timestamp.Time) > llmMaxAge:
			return ".timestamp is older than 7 days"
		case rec.Units < 0 || rec.Units > maxLlmUnits || math.IsNaN(rec.Units):
			return ".units must be between 0 and 1000000000"
		case rec.Units > 0 && llmLabel(rec.UnitKind) == "":
			return ".unit_kind is required with units"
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

	cat := e.llmCatalog()
	rs := e.redactors(p.ProjectID)
	rows := make([]pipeline.LlmCallRow, 0, len(recs))
	for _, rec := range recs {
		appID := apps[strings.TrimSpace(rec.AppID)]
		redactor, aerr := rs.get(r.Context(), appID)
		if aerr != nil {
			e.fail(w, signal, aerr)
			return
		}
		row := llmCallRow(rec)
		row.ProjectID, row.AppID = p.ProjectID, appID
		row.Path = short(redactor.RawPath(rec.Path))
		row.PricingTier = llmPricingTier(cat, row)
		rows = append(rows, row)
	}
	// The same call reported twice (the SDK and a framework instrumentor) is
	// stored once. Keys are reserved now and released if the write fails, so
	// a retry is not taken for a duplicate.
	keys := make([][]string, len(rows))
	for i := range rows {
		keys[i] = llmCallKeys(rows[i].TraceID, rows[i].SpanID, rows[i].ResponseID)
	}
	dup, reserved := e.llmSeen.reserveCalls(p.ProjectID, keys, now)
	fresh := rows[:0:0]
	for i, row := range rows {
		if dup[i] {
			e.llmDuplicates.Inc()
			t.accept(row.AppID, row.Environment) // already stored: accepted, not lost
			continue
		}
		fresh = append(fresh, row)
	}
	if len(fresh) > 0 {
		if err := e.sink.SubmitLlmCalls(r.Context(), fresh); err != nil {
			e.llmSeen.release(p.ProjectID, reserved)
			e.records.WithLabelValues(signal, "failed").Add(float64(len(fresh)))
			for _, row := range fresh {
				t.reject(row.AppID, ReasonStorageUnavailable, 1)
			}
			e.fail(w, signal, e.submitError(err))
			return
		}
	}
	for _, row := range fresh {
		t.accept(row.AppID, row.Environment)
	}
	e.answer(w, signal, len(rows), batch, inv)
}

// llmCatalog is the embedded price catalog, or nil (logged once) when it
// does not parse; calls are then stored without a pricing tier.
func (e *Edge) llmCatalog() *llmprice.Catalog {
	cat, err := llmprice.Default()
	if err != nil {
		e.llmCatalogLog.Do(func() { e.logger.Error("llm price catalog unavailable", "error", err) })
		return nil
	}
	return cat
}

// llmPricingTier is the call's context-length price tier (C3), from its
// whole input; "" without a catalog. Both the SDK path and framework spans
// use it.
func llmPricingTier(cat *llmprice.Catalog, row pipeline.LlmCallRow) string {
	if cat == nil {
		return ""
	}
	model := row.ResponseModel
	if model == "" {
		model = row.RequestModel
	}
	return cat.PricingTier(row.Provider, model, row.Operation, row.InputTokens+row.CacheRead+row.CacheWrite5m+row.CacheWrite1h)
}

// llmCallRow normalises a record. Project, app, path and pricing tier are
// set by the caller.
func llmCallRow(rec llmCallRecord) pipeline.LlmCallRow {
	method := strings.ToUpper(truncate(strings.TrimSpace(rec.Method), 16))
	jobName := short(rec.JobName)
	row := pipeline.LlmCallRow{
		Environment:     environment(rec.Environment),
		Timestamp:       rec.Timestamp.Time,
		TraceID:         hexID(rec.TraceID, traceIDHexLen),
		ResponseID:      llmLabel(rec.ResponseID),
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
		DurationMs:      min(nonNegative(rec.DurationMs), maxLlmDurationMs),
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

// llmDedupe remembers the response ids stored in roughly the last
// llmDedupeWindow per ingest process, in two generations so memory stays
// bounded without per-entry timestamps. Keys are a fixed 16-byte digest of
// project and response id. A project past llmDedupeProject ids in a
// generation stops being remembered rather than rotating everyone's window
// away. Best effort: a repeat landing on another replica is stored twice
// (ADR 0011).
type llmDedupe struct {
	mu        sync.Mutex
	cur, prev map[llmKey]struct{}
	perProj   map[uuid.UUID]int
	rotated   time.Time
}

type llmKey [16]byte

func llmDedupeKey(project uuid.UUID, responseID string) llmKey {
	h := sha256.New()
	h.Write(project[:])
	h.Write([]byte(responseID))
	var k llmKey
	copy(k[:], h.Sum(nil))
	return k
}

// reserve reports which ids were seen already (dup[i]) and remembers the
// rest, also within the batch. reserved is what release undoes.
func (d *llmDedupe) reserve(project uuid.UUID, ids []string, now time.Time) (dup []bool, reserved []llmKey) {
	keys := make([][]string, len(ids))
	for i, id := range ids {
		if id != "" {
			keys[i] = []string{id}
		}
	}
	return d.reserveCalls(project, keys, now)
}

// llmCallKeys are the identities one call is remembered by: its provider
// response id within its trace (a self-hosted server such as Ollama reuses
// ids, so an id alone across traces proves nothing) and its trace and span.
func llmCallKeys(traceID, spanID, responseID string) []string {
	var keys []string
	if responseID != "" {
		keys = append(keys, "r:"+traceID+"/"+responseID)
	}
	if traceID != "" && spanID != "" {
		keys = append(keys, "s:"+traceID+"/"+spanID)
	}
	return keys
}

// reserveCalls reports, per call, whether any of its keys was seen already
// (dup[i]); a new call's keys are remembered (reserved). Calls are checked
// in order, so a repeat within the batch is a duplicate too.
func (d *llmDedupe) reserveCalls(project uuid.UUID, keys [][]string, now time.Time) (dup []bool, reserved []llmKey) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.rotate(now)
	dup = make([]bool, len(keys))
	for i, ks := range keys {
		for _, id := range ks {
			k := llmDedupeKey(project, id)
			_, inCur := d.cur[k]
			_, inPrev := d.prev[k]
			if inCur || inPrev {
				dup[i] = true
				break
			}
		}
		if dup[i] {
			continue
		}
		for _, id := range ks {
			if d.perProj[project] >= llmDedupeProject {
				break
			}
			if len(d.cur) >= llmDedupeEntries {
				d.shift(now)
			}
			k := llmDedupeKey(project, id)
			if _, ok := d.cur[k]; ok {
				continue
			}
			d.cur[k] = struct{}{}
			d.perProj[project]++
			reserved = append(reserved, k)
		}
	}
	return dup, reserved
}

// release forgets reserved keys after a failed write.
func (d *llmDedupe) release(project uuid.UUID, keys []llmKey) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, k := range keys {
		if _, ok := d.cur[k]; ok {
			delete(d.cur, k)
			d.perProj[project]--
		}
		// A size rotation since the reserve moved it to prev; a retry must not find it there either.
		delete(d.prev, k)
	}
}

func (d *llmDedupe) rotate(now time.Time) {
	switch elapsed := now.Sub(d.rotated); {
	case d.cur == nil || elapsed >= llmDedupeWindow:
		d.cur = nil // both generations are older than the window
		d.shift(now)
	case elapsed >= llmDedupeWindow/2:
		d.shift(now)
	}
}

func (d *llmDedupe) shift(now time.Time) {
	d.prev, d.cur, d.perProj, d.rotated = d.cur, make(map[llmKey]struct{}), map[uuid.UUID]int{}, now
}
