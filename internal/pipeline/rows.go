// Package pipeline moves validated telemetry rows from the edge into
// ClickHouse. In direct mode (M1) rows are batched in-process; the Kafka
// sink (M3) uses the same row types and the protobuf contracts in
// proto/apilens/event/v1 on the wire.
package pipeline

import (
	"time"

	"github.com/google/uuid"
)

// RequestRow is one API request record (table api_requests).
type RequestRow struct {
	ProjectID       uuid.UUID
	AppID           uuid.UUID
	Environment     string
	Timestamp       time.Time
	Method          string
	Path            string
	RawPath         string
	StatusCode      uint16
	ResponseTimeMs  float64
	RequestSize     uint64
	ResponseSize    uint64
	IPAddress       string
	UserAgent       string
	ConsumerID      string
	ConsumerName    string
	ConsumerGroup   string
	RequestPayload  string
	ResponsePayload string
	RequestHeaders  string
	ResponseHeaders string
	BaseURL         string
	TraceID         string
	SpanID          string
	Release         string
	Commit          string
	// InstanceID is the SDK process (heartbeat instance_id); "" from
	// older SDKs.
	InstanceID string
	// Sampled is false when the SDK sampled the request out: the base
	// record still counts in metrics but carries no headers or bodies.
	// Producers must set it; the zero value means "sampled out".
	Sampled          bool
	Attributes       map[string]string
	ValidationErrors []ValidationError
	// Fingerprint groups an error response (status 400 and above) by its
	// status and normalised message; empty for other responses.
	Fingerprint        string
	FingerprintVersion uint8
	// Deps is the request's dependency summary: every database and outbound
	// HTTP call it made, grouped by dependency (ADR 0012). It is exact for
	// sampled-out requests too, since it rides on the request record.
	Deps []Dependency
}

// Dependency is one group of a request's dependency summary: the calls it
// made to one (kind, system, target, operation).
type Dependency struct {
	Kind      string // db, http, cache, queue or other
	System    string // postgresql, redis, http, ...
	Target    string // database name or remote host
	Operation string // SELECT, GET, ...
	Calls     uint32
	TotalMs   float64
	MaxMs     float64
	Errors    uint32
}

// ValidationError is one structured field error of a rejected (422)
// request. Stored as a JSON array in api_requests.validation_errors.
type ValidationError struct {
	Loc  string `json:"loc"`
	Msg  string `json:"msg"`
	Type string `json:"type"`
}

// LogRow is one log record (table api_logs).
type LogRow struct {
	ProjectID      uuid.UUID
	AppID          uuid.UUID
	Environment    string
	Timestamp      time.Time
	Level          string
	Message        string
	LoggerName     string
	EndpointMethod string
	EndpointPath   string
	StatusCode     uint16
	ConsumerID     string
	ConsumerName   string
	ConsumerGroup  string
	TraceID        string
	SpanID         string
	Payload        string
	Attributes     map[string]string
	Release        string
	Commit         string
	// Fingerprint groups the occurrences of one exception (internal/fingerprint),
	// set at ingest on exception logs only; FingerprintVersion is 0 without one.
	Fingerprint        string
	FingerprintVersion uint8
	// LogID identifies the log (UUIDv7, stamped at ingest when absent).
	LogID uuid.UUID
	// SeverityNumber is the OTel severity, 1-24; 0 when unknown.
	SeverityNumber  uint8
	MessageTemplate string
	// Origin is what produced the log: manual, auto.log.<library>, otlp.
	Origin string
	// RequestSpanID is the span id of the request the log was written in.
	RequestSpanID string
	// AttrNumber holds the attributes whose value is a number; they are in
	// Attributes as text too.
	AttrNumber   map[string]float64
	CodeFile     string
	CodeLine     uint32
	CodeFunction string
}

// SpanRow is one span (table api_spans).
type SpanRow struct {
	ProjectID    uuid.UUID
	AppID        uuid.UUID
	Environment  string
	Timestamp    time.Time
	TraceID      string
	SpanID       string
	ParentSpanID string
	Name         string
	Kind         string
	ServiceName  string
	DurationMs   float64
	Status       string
	StatusCode   uint16
	Attributes   map[string]string
	Release      string
	Commit       string
	// StatusMessage is the status description, e.g. why the span failed.
	StatusMessage string
	Events        []SpanEventRow
	Links         []SpanLink
	// The request the span ran in (ADR 0012): its endpoint and consumer, and
	// Attribution "request", "job" or "" when not known.
	RootMethod    string
	RootPath      string
	ConsumerID    string
	ConsumerGroup string
	Attribution   string
	// The dependency the span calls, normalised at ingest; DepKind is ""
	// for a span that is not a dependency call.
	DepKind      string
	DepSystem    string
	DepTarget    string
	DepOperation string
	// SamplingWeight is how many calls the stored span stands for (ADR 0018):
	// 1 / the probability that its request's detail was kept, from 1 to
	// MaxSamplingWeight. Zero means not set and is stored as 1.
	SamplingWeight float64
}

// MaxSamplingWeight caps a span's sampling weight: one stored span never
// stands for more than this many calls, whatever rate it reports.
const MaxSamplingWeight = 10000

// StoredSamplingWeight is the weight stored for w: w from 1 to
// MaxSamplingWeight, and 1 for anything that is not a weight (zero, below 1,
// NaN).
func StoredSamplingWeight(w float64) float64 {
	if !(w >= 1) { // also NaN
		return 1
	}
	return min(w, MaxSamplingWeight)
}

// SpanEventRow is one timestamped event inside a span (the Nested column
// api_spans.events), e.g. an `exception` event.
type SpanEventRow struct {
	Time       time.Time
	Name       string
	Attributes map[string]string
}

// SpanLink points at another span (an element of api_spans.links). The ch
// tags name the tuple elements.
type SpanLink struct {
	TraceID string `ch:"trace_id"`
	SpanID  string `ch:"span_id"`
}

// ResourceRow is one SDK heartbeat's runtime resources (table
// app_instance_resources, M7). Metrics holds the measured values by dotted
// name; a metric that was not measured is absent, never zero.
type ResourceRow struct {
	ProjectID    uuid.UUID
	AppID        uuid.UUID
	Environment  string
	InstanceID   string
	Timestamp    time.Time
	WindowS      float32
	Samples      uint32
	ContainerID  string
	Hostname     string
	PodName      string
	Namespace    string
	NodeName     string
	Platform     string
	LimitSource  string
	SDKName      string
	Runtime      string
	Release      string
	Metrics      map[string]float64
	Capabilities []string
	Flags        []string
	Processes    string // JSON array, "" when not sent
	Pools        string // JSON array, "" when not sent
}

// RumEventRow is one browser event (table rum_events, ADR 0019): a page
// view, a web vital, a fetch/XHR call or an uncaught error. Type says which
// of the type-specific fields are set.
type RumEventRow struct {
	ProjectID   uuid.UUID
	AppID       uuid.UUID
	Environment string
	Timestamp   time.Time
	Type        string // view, vital, resource, error
	EventID     string
	SessionID   uuid.UUID
	ViewID      uuid.UUID
	ViewName    string // route template
	ViewPath    string

	NavigationType string // view, vital
	ReferrerHost   string // view

	VitalName  string // LCP, INP, CLS, FCP, TTFB
	VitalValue float64

	// resource
	Method     string
	URLHost    string
	URLPath    string
	StatusCode uint16 // 0: the call got no response
	DurationMs float64
	TraceID    string
	SpanID     string

	// error
	ErrorType string
	Message   string
	Stack     string
	Handled   bool

	Attributes map[string]string
	Release    string
	SDKName    string
	Origin     string // the page's origin, as the key allows it

	// The User-Agent, reduced at the edge.
	BrowserName    string
	BrowserVersion string // major version
	OSName         string
	DeviceType     string // desktop, mobile, tablet, bot or ""

	// SamplingWeight is 1 / the session's sample rate.
	SamplingWeight float64
}

// DeployRow is one deploy/release event (table api_deploys). AppID is the
// zero UUID for project-wide deploys.
type DeployRow struct {
	ProjectID   uuid.UUID
	AppID       uuid.UUID
	Environment string
	Release     string
	Commit      string
	URL         string
	DeployedAt  time.Time
}

// LlmCallRow is one call an app made to an LLM provider (table
// api_llm_calls, ADR 0011). Token buckets never overlap: Input excludes the
// cached and cache-written tokens, Output excludes Reasoning. Cost is not
// stored; the query layer prices the buckets. ProviderCostNUSD is the cost a
// gateway reported (OpenRouter, LiteLLM), in nano-USD, or nil.
type LlmCallRow struct {
	ProjectID   uuid.UUID
	AppID       uuid.UUID
	Environment string
	Timestamp   time.Time
	TraceID     string
	SpanID      string
	ResponseID  string
	// Attribution is "request", "job", "propagated" or "none" (D4, B1).
	Attribution      string
	Method           string
	Path             string
	ConsumerID       string
	ConsumerName     string
	ConsumerGroup    string
	JobName          string
	Provider         string
	RequestModel     string
	ResponseModel    string
	Operation        string
	PricingTier      string
	ServiceTier      string
	InputTokens      uint64
	CacheRead        uint64
	CacheWrite5m     uint64
	CacheWrite1h     uint64
	OutputTokens     uint64
	ReasoningTokens  uint64
	AudioIn          uint64
	AudioOut         uint64
	ImageIn          uint64
	Units            float64
	UnitKind         string
	ProviderCostNUSD *uint64
	Status           string
	ErrorType        string
	FinishReason     string
	Attempt          uint16
	Streaming        bool
	UsageEstimated   bool
	AfterResponse    bool
	DurationMs       float64
	// TTFTMs is the time to first token of a streamed call; nil otherwise.
	TTFTMs         *float64
	AgentName      string
	ConversationID string
	ToolCalls      []string
	CaptureLayer   string
	SDKName        string
	Release        string
	// RootEndpoint is "METHOD /path" of the trace's root request when it is
	// not the call's own (B7), filled by the reconcile job; empty otherwise.
	RootEndpoint string
}

// LlmPendingRow is a call reported as a framework span (OTLP, capture layer
// "otel") waiting in api_llm_calls_pending for the reconcile job to link it
// to its request (D8). ParentSpanID is the span's parent, to find the
// request and the agent above it; ReceivedAt when ingest took it.
type LlmPendingRow struct {
	LlmCallRow
	ParentSpanID string
	ReceivedAt   time.Time
}

// LlmContentRow is the prompt and reply content of one LLM call (tables
// api_llm_content and api_llm_content_blobs, plan P8.1), already redacted and
// capped by the edge. It names its call by the call identity the query layer
// reads (app, start, attempt, trace, span, model asked for, response id).
// Hashes and ReplyHash are the sha256 (hex) of each message's canonical JSON,
// in order; Blobs holds the messages to write, by hash (the edge leaves out
// those it wrote moments ago).
type LlmContentRow struct {
	ProjectID      uuid.UUID
	AppID          uuid.UUID
	Environment    string
	Timestamp      time.Time
	Attempt        uint16
	TraceID        string
	SpanID         string
	RequestModel   string
	ResponseID     string
	ConversationID string
	Method         string
	Path           string
	Roles          []string
	Hashes         []string
	ReplyHash      string // "" without a reply
	Truncated      bool
	Blobs          []LlmContentBlob
}

// LlmContentBlob is one message of LLM call content, stored once per project
// by the sha256 of Message (its canonical JSON). At is when the edge wrote it
// plus the window it skips rewriting it, so a blob never expires before a
// call that named it without writing it again.
type LlmContentBlob struct {
	Hash    string
	Message string
	At      time.Time
}

// RumReplaySegmentRow is one segment of a session replay (table
// rum_replay_segments, ADR 0020): a few seconds of one browser session's
// recording. Payload is the recorder's events, a JSON array, as the SDK sent
// them; when they are kept in an object store instead (ADR 0021) Payload is
// empty and PayloadKey names the object.
type RumReplaySegmentRow struct {
	ProjectID       uuid.UUID
	AppID           uuid.UUID
	Environment     string
	SessionID       uuid.UUID // the RUM session the recording belongs to
	SegmentID       uint32    // 0, 1, 2, ... per session
	FirstTimestamp  time.Time
	LastTimestamp   time.Time
	EventCount      uint32
	SizeBytes       uint64 // of the recorder events, uncompressed
	HasFullSnapshot bool
	ReplayType      string // session, buffer
	Payload         string
	PayloadKey      string // replaystore key; empty when Payload holds the events
	Release         string
	SDKName         string
	Origin          string

	// The User-Agent, reduced at the edge.
	BrowserName    string
	BrowserVersion string
	OSName         string
	DeviceType     string

	// What the edge copied out of the events so that the list can search
	// recordings without reading a payload (ADR 0024).
	Clicks  []RumReplayClick
	Console []RumReplayConsoleLine
}

// RumReplayClick is one click of a replay segment.
type RumReplayClick struct {
	At     time.Time
	Target string // the element, as a selector
	Text   string // what it said; empty when text is masked
}

// RumReplayConsoleLine is one console line of a replay segment.
type RumReplayConsoleLine struct {
	At      time.Time
	Level   string // log, info, warn, error, debug
	Message string
}
