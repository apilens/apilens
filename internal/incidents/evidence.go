package incidents

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// Evidence is what explains an Incident, kept after the raw requests, traces
// and rollups it was read from expire (ADR 0014). It is captured when the
// Incident opens, refreshed while it stays open and frozen when it resolves;
// a reopened Incident captures into a new version.

const (
	// EvidenceSchemaVersion is the shape version of a bundle.
	EvidenceSchemaVersion = 3
	// EvidenceInterval is how often the capture job looks for Incidents to capture.
	EvidenceInterval = time.Minute
	// EvidenceEvery is how old an open Incident's Evidence may get before it is captured again.
	EvidenceEvery = 5 * time.Minute
	// EvidenceRetention is how long Evidence is kept.
	EvidenceRetention = 400 * 24 * time.Hour
	// EvidenceRetentionInterval is how often old Evidence is deleted.
	EvidenceRetentionInterval = 24 * time.Hour

	// The caps of a bundle (ADR 0014): the metric curve reads CurveMargin on
	// each side of the start and of the end of the Incident, each sample keeps
	// MaxTraceSpans spans and MaxSampleLogs Application logs of its trace, and a bundle is cut to fit MaxEvidenceBytes.
	CurveMargin          = 30 * time.Minute
	MaxTraceSpans        = 200
	MaxSampleLogs        = 200
	MaxEvidenceBytes     = 512 << 10
	MaxEvidenceConsumers = 100
	MaxEvidenceIssues    = 20

	curveResolutionS = 60
	// finalCaptureGrace is how long after it resolved an Incident that has no
	// Evidence at all is still captured: older ones were resolved before
	// Evidence existed, and their raw data is gone or about to be.
	finalCaptureGrace  = 24 * time.Hour
	evidencePayloadCut = 1 << 10
)

// SampleRole says why a request is in the Evidence.
type SampleRole string

// The roles of a sample.
const (
	SampleFirst  SampleRole = "first"
	SampleLatest SampleRole = "latest"
	SampleWorst  SampleRole = "worst"
)

// EvidenceRequest is a captured request, redacted with the policy current at capture.
type EvidenceRequest struct {
	Timestamp       time.Time `json:"timestamp"`
	AppID           uuid.UUID `json:"app_id"`
	Method          string    `json:"method"`
	Path            string    `json:"path"`
	RawPath         string    `json:"raw_path"`
	StatusCode      uint16    `json:"status_code"`
	ResponseTimeMs  float64   `json:"response_time_ms"`
	ConsumerID      string    `json:"consumer_id"`
	Release         string    `json:"release"`
	Instance        string    `json:"instance"`
	RequestHeaders  string    `json:"request_headers"`
	RequestPayload  string    `json:"request_payload"`
	ResponseHeaders string    `json:"response_headers"`
	ResponsePayload string    `json:"response_payload"`
	TraceID         string    `json:"trace_id"`
	SpanID          string    `json:"span_id"`
}

// EvidenceSpanEvent is an event inside a captured span.
type EvidenceSpanEvent struct {
	Time       time.Time         `json:"time"`
	Name       string            `json:"name"`
	Attributes map[string]string `json:"attributes"`
}

// EvidenceSpan is a span of a sample's trace.
type EvidenceSpan struct {
	SpanID        string              `json:"span_id"`
	ParentSpanID  string              `json:"parent_span_id"`
	Name          string              `json:"name"`
	Kind          string              `json:"kind"`
	ServiceName   string              `json:"service_name"`
	Start         time.Time           `json:"start"`
	DurationMs    float64             `json:"duration_ms"`
	Status        string              `json:"status"`
	StatusCode    uint16              `json:"status_code"`
	StatusMessage string              `json:"status_message"`
	Attributes    map[string]string   `json:"attributes"`
	Events        []EvidenceSpanEvent `json:"events"`
}

// EvidenceLog is an Application log of a sample's trace, redacted with the
// policies current at capture. The JSON names match the request drawer's trace log.
type EvidenceLog struct {
	Time           time.Time         `json:"timestamp"`
	Level          string            `json:"level"`
	SeverityNumber uint8             `json:"severity_number"`
	Logger         string            `json:"logger_name"`
	Message        string            `json:"message"`
	Attributes     map[string]string `json:"attributes"`
	TraceID        string            `json:"trace_id"`
	SpanID         string            `json:"span_id"`
	RequestSpanID  string            `json:"request_span_id"`
	AppID          uuid.UUID         `json:"-"`
}

// EvidenceSample is one of the three requests an Incident keeps, with its
// trace and the Application logs written in it. LogsCut says there were more
// than MaxSampleLogs.
type EvidenceSample struct {
	Role    SampleRole      `json:"role"`
	Request EvidenceRequest `json:"request"`
	Trace   []EvidenceSpan  `json:"trace"`
	Logs    []EvidenceLog   `json:"logs"`
	LogsCut bool            `json:"logs_cut"`
}

// CurvePoint is one minute of the metric curve; Failures counts 4xx and 5xx responses.
type CurvePoint struct {
	T        time.Time `json:"t"`
	Requests int64     `json:"requests"`
	Failures int64     `json:"failures"`
	P95Ms    float64   `json:"p95_ms"`
}

// CurveWindow is a stretch of the metric curve: around the start, around the
// end, or, for a short Incident, around both.
type CurveWindow struct {
	Around string       `json:"around"`
	From   time.Time    `json:"from"`
	To     time.Time    `json:"to"`
	Points []CurvePoint `json:"points"`
}

// AlertBand is when one of the Incident's Alerts fired; End is empty while it fires.
type AlertBand struct {
	AlertID uuid.UUID  `json:"alert_id"`
	Name    string     `json:"name"`
	Start   time.Time  `json:"start"`
	End     *time.Time `json:"end"`
}

// EvidenceCurve is the metric curve around the Incident with its Alert bands.
type EvidenceCurve struct {
	ResolutionS int           `json:"resolution_s"`
	Windows     []CurveWindow `json:"windows"`
	AlertBands  []AlertBand   `json:"alert_bands"`
}

// EvidenceConsumers are the Affected consumers at capture; Count is how many
// there were before the list was cut to MaxEvidenceConsumers.
type EvidenceConsumers struct {
	Consumers []AffectedConsumer `json:"consumers"`
	Count     int                `json:"count"`
	Anonymous AnonymousTraffic   `json:"anonymous"`
}

// EvidenceIssue summarises an Issue linked to the Incident.
type EvidenceIssue struct {
	ID          uuid.UUID `json:"id"`
	AppID       uuid.UUID `json:"app_id"`
	Title       string    `json:"title"`
	Fingerprint string    `json:"fingerprint"`
	Source      string    `json:"source"`
	Status      string    `json:"status"`
}

// EvidenceBundle is the content of one Evidence version.
type EvidenceBundle struct {
	// Diagnosis is absent from version 1 bundles and is never cut to fit MaxEvidenceBytes.
	Diagnosis *Diagnosis `json:"diagnosis,omitempty" doc:"The Origin, Suspect deploy and Code of the Incident. Absent from schema version 1 bundles."`
	// Links are the Incident's links in both directions when captured; they freeze with the Evidence.
	Links             []LinkedIncident  `json:"links,omitempty" doc:"The Incident's links to other Incidents when captured, in both directions. Absent from bundles captured before links existed."`
	Breakdowns        Breakdowns        `json:"breakdowns"`
	Samples           []EvidenceSample  `json:"samples"`
	Curve             EvidenceCurve     `json:"curve"`
	AffectedConsumers EvidenceConsumers `json:"affected_consumers"`
	Issues            []EvidenceIssue   `json:"issues"`
	// Truncated is true when the bundle was cut to fit MaxEvidenceBytes.
	Truncated bool `json:"truncated"`
}

// EvidenceWindow is the stretch of requests a capture read.
type EvidenceWindow struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

// EvidenceView is what the Evidence endpoint answers: one version, whole.
type EvidenceView struct {
	Captured         bool           `json:"captured" required:"true" doc:"False until the Incident's Evidence was first captured."`
	Version          int            `json:"version" required:"true" doc:"This version of the Evidence; a reopened Incident captures a new one."`
	Versions         []int          `json:"versions" required:"true" doc:"Every version kept, oldest first."`
	SchemaVersion    int            `json:"schema_version" required:"true" doc:"Shape version of the bundle."`
	CapturedAt       time.Time      `json:"captured_at" required:"true" doc:"When this version was last captured."`
	Frozen           bool           `json:"frozen" required:"true" doc:"True once the Incident resolved: a frozen version never changes."`
	RedactionVersion string         `json:"redaction_version" required:"true" doc:"Names the redaction policies applied at capture."`
	Window           EvidenceWindow `json:"window" required:"true" doc:"The stretch of requests the capture read."`
	EvidenceBundle
}

// emptyEvidenceView is the answer for an Incident nothing was captured for.
func emptyEvidenceView() EvidenceView {
	v := EvidenceView{Versions: []int{}}
	v.EvidenceBundle.normalise()
	return v
}

// linkFrames builds the url of each in-app frame from the stack's stored link
// template. Frames carry no URL in storage.
func (b *EvidenceBundle) linkFrames() {
	if b.Diagnosis == nil {
		return
	}
	for _, st := range []*EvidenceStack{b.Diagnosis.Code.Stack, b.Diagnosis.CauseStack} {
		if st != nil && st.Links != nil {
			st.Links.Link(&st.Stack)
		}
	}
}

func (b *EvidenceBundle) normalise() {
	if b.Diagnosis != nil {
		b.Diagnosis.normalise()
	}
	if b.Breakdowns.Dimensions == nil {
		b.Breakdowns.Dimensions = []BreakdownDimension{}
	}
	if b.Samples == nil {
		b.Samples = []EvidenceSample{}
	}
	for i := range b.Samples {
		if b.Samples[i].Trace == nil {
			b.Samples[i].Trace = []EvidenceSpan{}
		}
		if b.Samples[i].Logs == nil {
			b.Samples[i].Logs = []EvidenceLog{}
		}
	}
	if b.Curve.Windows == nil {
		b.Curve.Windows = []CurveWindow{}
	}
	for i := range b.Curve.Windows {
		if b.Curve.Windows[i].Points == nil {
			b.Curve.Windows[i].Points = []CurvePoint{}
		}
	}
	if b.Curve.AlertBands == nil {
		b.Curve.AlertBands = []AlertBand{}
	}
	if b.AffectedConsumers.Consumers == nil {
		b.AffectedConsumers.Consumers = []AffectedConsumer{}
	}
	if b.Issues == nil {
		b.Issues = []EvidenceIssue{}
	}
}

// fit cuts the bundle until its JSON is at most limit bytes: spans of each
// trace, then sample logs below ERROR (lowest level first), then Affected
// consumers, then request and response payloads, and ERROR and above last.
func (b *EvidenceBundle) fit(limit int) ([]byte, error) {
	for {
		raw, err := json.Marshal(b)
		if err != nil {
			return nil, fmt.Errorf("incidents: marshal evidence: %w", err)
		}
		if len(raw) <= limit {
			return raw, nil
		}
		b.Truncated = true
		switch {
		case cutSpans(b.Samples):
		case cutLowestLogLevel(b.Samples):
		case len(b.AffectedConsumers.Consumers) > 0:
			b.AffectedConsumers.Consumers = b.AffectedConsumers.Consumers[:len(b.AffectedConsumers.Consumers)/2]
		case cutPayloads(b.Samples):
		case cutErrorLogs(b.Samples):
		default:
			return raw, nil
		}
	}
}

func cutSpans(samples []EvidenceSample) bool {
	cut := false
	for i := range samples {
		if n := len(samples[i].Trace); n > 0 {
			samples[i].Trace = samples[i].Trace[:n/2]
			cut = true
		}
	}
	return cut
}

// severityError is the OTel severity number of ERROR; logs at or above it are cut last.
const severityError = 17

// cutLowestLogLevel drops every log of the lowest severity below ERROR, in
// all samples together so no sample is preferred.
func cutLowestLogLevel(samples []EvidenceSample) bool {
	lowest := uint8(severityError)
	for _, s := range samples {
		for _, l := range s.Logs {
			lowest = min(lowest, l.SeverityNumber)
		}
	}
	if lowest >= severityError {
		return false
	}
	for i := range samples {
		before := len(samples[i].Logs)
		samples[i].Logs = slices.DeleteFunc(samples[i].Logs, func(l EvidenceLog) bool {
			return l.SeverityNumber == lowest
		})
		if len(samples[i].Logs) < before {
			samples[i].LogsCut = true
		}
	}
	return true
}

// cutErrorLogs halves the logs left, which are all ERROR and above.
func cutErrorLogs(samples []EvidenceSample) bool {
	cut := false
	for i := range samples {
		if n := len(samples[i].Logs); n > 0 {
			samples[i].Logs = samples[i].Logs[:n/2]
			samples[i].LogsCut = true
			cut = true
		}
	}
	return cut
}

func cutPayloads(samples []EvidenceSample) bool {
	cut := false
	for i := range samples {
		r := &samples[i].Request
		for _, f := range []*string{&r.RequestPayload, &r.ResponsePayload, &r.RequestHeaders, &r.ResponseHeaders} {
			if len(*f) > evidencePayloadCut {
				*f, cut = (*f)[:evidencePayloadCut], true
			}
		}
	}
	return cut
}

// redactors are the compiled privacy policies current at capture.
type redactors struct {
	project *privacy.Redactor
	apps    map[uuid.UUID]*privacy.Redactor
	version string
}

func (r redactors) forApp(app uuid.UUID) *privacy.Redactor {
	if red, ok := r.apps[app]; ok {
		return red
	}
	return r.project
}

// loadRedactors compiles the project's policy and the policy of each app the
// Incident covers as they are now. Its version is a digest of the built-in
// deny lists and of those policies, so it changes when any of them does.
func loadRedactors(ctx context.Context, q *db.Queries, project uuid.UUID, apps []uuid.UUID) (redactors, error) {
	rows, err := q.ListProjectPrivacyPolicies(ctx, project)
	if err != nil {
		return redactors{}, fmt.Errorf("incidents: list privacy policies: %w", err)
	}
	var projectPolicy privacy.Policy
	appPolicies := map[uuid.UUID]privacy.Policy{}
	for _, row := range rows {
		pol := privacy.Policy{QueryParams: row.MaskQueryParams, Headers: row.MaskHeaders, BodyFields: row.MaskBodyFields}
		if row.AppID == nil {
			projectPolicy = pol
		} else {
			appPolicies[*row.AppID] = pol
		}
	}
	h := sha256.New()
	digest := func(label string, p privacy.Policy) {
		fmt.Fprintf(h, "%s|%q|%q|%q\n", label, p.QueryParams, p.Headers, p.BodyFields)
	}
	digest("defaults", privacy.Policy{QueryParams: privacy.DefaultQueryParams, Headers: privacy.DefaultHeaders, BodyFields: privacy.DefaultBodyFields})
	digest("project", projectPolicy)
	out := redactors{apps: map[uuid.UUID]*privacy.Redactor{}}
	if out.project, err = privacy.Compile(projectPolicy); err != nil {
		return redactors{}, fmt.Errorf("incidents: compile project policy: %w", err)
	}
	sorted := slices.SortedFunc(slices.Values(apps), func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
	for _, app := range sorted {
		pol, ok := appPolicies[app]
		if !ok {
			continue
		}
		digest(app.String(), pol)
		if out.apps[app], err = privacy.Compile(projectPolicy, pol); err != nil {
			return redactors{}, fmt.Errorf("incidents: compile app policy: %w", err)
		}
	}
	out.version = "p1-" + hex.EncodeToString(h.Sum(nil))[:12]
	return out, nil
}

func (r redactors) request(q EvidenceRequest) EvidenceRequest {
	red := r.forApp(q.AppID)
	q.RawPath = red.RawPath(q.RawPath)
	q.RequestHeaders, q.ResponseHeaders = red.Headers(q.RequestHeaders), red.Headers(q.ResponseHeaders)
	q.RequestPayload, q.ResponsePayload = red.Body(q.RequestPayload), red.Body(q.ResponsePayload)
	return q
}

func redactAttributes(red *privacy.Redactor, attrs map[string]string) map[string]string {
	out := make(map[string]string, len(attrs))
	for k, v := range attrs {
		name := k[strings.LastIndexByte(k, '.')+1:]
		switch {
		case strings.Contains(k, "header") && red.HeaderMatches(name), red.BodyField(name):
			out[k] = privacy.Redacted
		default:
			out[k] = red.Text(red.RawPath(v))
		}
	}
	return out
}

func (r redactors) span(app uuid.UUID, s EvidenceSpan) EvidenceSpan {
	red := r.forApp(app)
	s.StatusMessage = red.Text(s.StatusMessage)
	s.Attributes = redactAttributes(red, s.Attributes)
	for i := range s.Events {
		s.Events[i].Attributes = redactAttributes(red, s.Events[i].Attributes)
	}
	return s
}

func (r redactors) log(l EvidenceLog, app uuid.UUID) EvidenceLog {
	red := r.forApp(app)
	l.Message = red.Text(l.Message)
	l.Attributes = redactAttributes(red, l.Attributes)
	return l
}

// evidenceWhere is the SQL test and arguments that select an Incident's requests.
func (s Scope) evidenceWhere() (string, []any) {
	return `project_id = ? AND environment = ? AND app_id IN ? AND timestamp >= ? AND timestamp <= ?`,
		[]any{s.ProjectID, s.Environment, s.AppIDs, s.From.UTC(), s.To.UTC()}
}

// samples reads the first, the latest and the worst failing request of the
// scope: the worst is a server error over any other failure, then the slowest.
func (r *Reader) samples(ctx context.Context, s Scope) ([]EvidenceSample, error) {
	where, args := s.evidenceWhere()
	failed := "(" + s.Failure.condition() + ")"
	var out []EvidenceSample
	for _, role := range []struct {
		role  SampleRole
		order string
	}{
		{SampleFirst, "timestamp ASC"},
		{SampleLatest, "timestamp DESC"},
		{SampleWorst, "status_code >= 500 DESC, response_time_ms DESC, timestamp ASC"},
	} {
		var q EvidenceRequest
		err := r.conn.QueryRow(ctx, `SELECT app_id, timestamp, method, path, raw_path, status_code, response_time_ms, consumer_id, release, instance_id,
				request_headers, request_payload, response_headers, response_payload, trace_id, span_id
			FROM api_requests WHERE `+where+` AND `+failed+` ORDER BY `+role.order+` LIMIT 1`, args...).
			Scan(&q.AppID, &q.Timestamp, &q.Method, &q.Path, &q.RawPath, &q.StatusCode, &q.ResponseTimeMs, &q.ConsumerID, &q.Release, &q.Instance,
				&q.RequestHeaders, &q.RequestPayload, &q.ResponseHeaders, &q.ResponsePayload, &q.TraceID, &q.SpanID)
		if errors.Is(err, sql.ErrNoRows) {
			return out, nil
		}
		if err != nil {
			return nil, fmt.Errorf("incidents: %s sample: %w", role.role, err)
		}
		q.Timestamp = q.Timestamp.UTC()
		out = append(out, EvidenceSample{Role: role.role, Request: q, Trace: []EvidenceSpan{}})
	}
	return out, nil
}

// failingRequests counts the failing requests of the scope.
func (r *Reader) failingRequests(ctx context.Context, s Scope) (uint64, error) {
	where, args := s.evidenceWhere()
	var n uint64
	if err := r.conn.QueryRow(ctx, `SELECT count() FROM api_requests WHERE `+where+` AND (`+s.Failure.condition()+`)`, args...).Scan(&n); err != nil {
		return 0, fmt.Errorf("incidents: count failing requests: %w", err)
	}
	return n, nil
}

// trace reads the first MaxTraceSpans spans of a trace, oldest first.
func (r *Reader) trace(ctx context.Context, project uuid.UUID, traceID string) ([]EvidenceSpan, error) {
	spans := []EvidenceSpan{}
	if traceID == "" {
		return spans, nil
	}
	rows, err := r.conn.Query(ctx, `SELECT span_id, parent_span_id, name, kind, service_name, timestamp, duration_ms, status, status_code, status_message,
			attributes, events.time, events.name, events.attributes
		FROM api_spans WHERE project_id = ? AND trace_id = ? ORDER BY timestamp, span_id LIMIT ?`, project, traceID, MaxTraceSpans)
	if err != nil {
		return nil, fmt.Errorf("incidents: trace spans: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			sp         EvidenceSpan
			eventTimes []time.Time
			eventNames []string
			eventAttrs []map[string]string
		)
		if err := rows.Scan(&sp.SpanID, &sp.ParentSpanID, &sp.Name, &sp.Kind, &sp.ServiceName, &sp.Start, &sp.DurationMs, &sp.Status, &sp.StatusCode,
			&sp.StatusMessage, &sp.Attributes, &eventTimes, &eventNames, &eventAttrs); err != nil {
			return nil, fmt.Errorf("incidents: scan trace span: %w", err)
		}
		sp.Start = sp.Start.UTC()
		sp.Events = []EvidenceSpanEvent{}
		for i := range min(len(eventTimes), len(eventNames), len(eventAttrs)) {
			sp.Events = append(sp.Events, EvidenceSpanEvent{Time: eventTimes[i].UTC(), Name: eventNames[i], Attributes: eventAttrs[i]})
		}
		spans = append(spans, sp)
	}
	return spans, rows.Err()
}

// logSeverity is the severity of an api_logs row: its own number, or for logs
// stored before severity_number existed, the number of its level.
const logSeverity = "if(severity_number = 0, transform(level, ['TRACE','DEBUG','INFO','WARNING','ERROR','CRITICAL'], [1,5,9,13,17,21], 9), severity_number)"

// logs reads the Application logs of a trace, oldest first: at most
// MaxSampleLogs, WARNING and above first and then the lines nearest at; cut says there were more.
func (r *Reader) logs(ctx context.Context, project uuid.UUID, traceID string, at time.Time) (logs []EvidenceLog, cut bool, err error) {
	logs = []EvidenceLog{}
	if traceID == "" {
		return logs, false, nil
	}
	rows, err := r.conn.Query(ctx, `SELECT timestamp, level, `+logSeverity+`, logger_name, message, attributes, trace_id, span_id, request_span_id, app_id
		FROM api_logs WHERE project_id = ? AND trace_id = ?
		ORDER BY `+logSeverity+` >= 13 DESC, abs(toUnixTimestamp64Micro(timestamp) - ?), log_id LIMIT ?`,
		project, traceID, at.UnixMicro(), MaxSampleLogs+1)
	if err != nil {
		return nil, false, fmt.Errorf("incidents: trace logs: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var l EvidenceLog
		if err := rows.Scan(&l.Time, &l.Level, &l.SeverityNumber, &l.Logger, &l.Message, &l.Attributes, &l.TraceID, &l.SpanID, &l.RequestSpanID, &l.AppID); err != nil {
			return nil, false, fmt.Errorf("incidents: scan trace log: %w", err)
		}
		l.Time = l.Time.UTC()
		logs = append(logs, l)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if cut = len(logs) > MaxSampleLogs; cut {
		logs = logs[:MaxSampleLogs]
	}
	slices.SortStableFunc(logs, func(a, b EvidenceLog) int { return a.Time.Compare(b.Time) })
	return logs, cut, nil
}

// curve reads the per-minute rollup around the start and the end of the scope.
func (r *Reader) curve(ctx context.Context, s Scope, bands []AlertBand) (EvidenceCurve, error) {
	startFrom, startTo := s.From.Add(-CurveMargin), s.From.Add(CurveMargin)
	endFrom, endTo := s.To.Add(-CurveMargin), s.To.Add(CurveMargin)
	windows := []CurveWindow{{Around: "start", From: startFrom, To: startTo}, {Around: "end", From: endFrom, To: endTo}}
	if !endFrom.After(startTo) {
		windows = []CurveWindow{{Around: "incident", From: startFrom, To: endTo}}
	}
	out := EvidenceCurve{ResolutionS: curveResolutionS, Windows: windows, AlertBands: bands}
	for i := range out.Windows {
		w := &out.Windows[i]
		w.From, w.To, w.Points = w.From.UTC().Truncate(time.Minute), w.To.UTC().Truncate(time.Minute), []CurvePoint{}
		rows, err := r.conn.Query(ctx, `SELECT bucket, sum(requests), sum(client_errors) + sum(server_errors), toFloat64(quantilesTDigestMerge(0.95)(latency)[1])
			FROM api_requests_1m WHERE project_id = ? AND environment = ? AND app_id IN ? AND bucket >= ? AND bucket <= ?
			GROUP BY bucket ORDER BY bucket`, s.ProjectID, s.Environment, s.AppIDs, w.From, w.To)
		if err != nil {
			return EvidenceCurve{}, fmt.Errorf("incidents: metric curve: %w", err)
		}
		for rows.Next() {
			var p CurvePoint
			var requests, failures uint64
			if err := rows.Scan(&p.T, &requests, &failures, &p.P95Ms); err != nil {
				_ = rows.Close()
				return EvidenceCurve{}, fmt.Errorf("incidents: scan metric curve: %w", err)
			}
			p.T, p.Requests, p.Failures = p.T.UTC(), int64(requests), int64(failures)
			if math.IsNaN(p.P95Ms) || math.IsInf(p.P95Ms, 0) {
				p.P95Ms = 0
			}
			w.Points = append(w.Points, p)
		}
		err = rows.Err()
		_ = rows.Close()
		if err != nil {
			return EvidenceCurve{}, fmt.Errorf("incidents: metric curve: %w", err)
		}
	}
	return out, nil
}

// evidenceIssues summarises the Issues the Incident is about: those its
// Alerts fired for and those whose response message is in its Breakdowns.
func evidenceIssues(ctx context.Context, q db.DBTX, id, project uuid.UUID, apps []uuid.UUID, b Breakdowns, red redactors) ([]EvidenceIssue, error) {
	var fingerprints []string
	for _, d := range b.Dimensions {
		if d.Dimension == DimMessage {
			for _, v := range d.Values {
				fingerprints = append(fingerprints, v.Fingerprint)
			}
		}
	}
	rows, err := q.Query(ctx, `SELECT id, app_id, title, fingerprint, source, status FROM issues
		WHERE project_id = $1 AND app_id = ANY($2)
		  AND (fingerprint = ANY($3) OR fingerprint IN (SELECT fingerprint FROM alert_events WHERE incident_id = $4 AND fingerprint IS NOT NULL))
		ORDER BY last_seen DESC, id LIMIT $5`, project, apps, fingerprints, id, MaxEvidenceIssues)
	if err != nil {
		return nil, fmt.Errorf("incidents: evidence issues: %w", err)
	}
	defer rows.Close()
	out := []EvidenceIssue{}
	for rows.Next() {
		var i EvidenceIssue
		if err := rows.Scan(&i.ID, &i.AppID, &i.Title, &i.Fingerprint, &i.Source, &i.Status); err != nil {
			return nil, fmt.Errorf("incidents: scan evidence issue: %w", err)
		}
		i.Title = red.forApp(i.AppID).Text(i.Title)
		out = append(out, i)
	}
	return out, rows.Err()
}

// CaptureOptions configure a Capturer.
type CaptureOptions struct {
	// Now is the clock; time.Now when nil.
	Now func() time.Time
}

// Capturer captures the Evidence of every Incident that is due.
type Capturer struct {
	pool   *pgxpool.Pool
	reader *Reader
	logger *slog.Logger
	now    func() time.Time
}

// NewCapturer returns a Capturer over the Postgres pool and the ClickHouse reader.
func NewCapturer(pool *pgxpool.Pool, reader *Reader, logger *slog.Logger, opts CaptureOptions) *Capturer {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Capturer{pool: pool, reader: reader, logger: logger, now: opts.Now}
}

type dueEvidence struct {
	ID          uuid.UUID
	ProjectID   uuid.UUID
	Environment string
	AppIDs      []uuid.UUID
	StartedAt   time.Time
	ResolvedAt  *time.Time
}

// due lists the Incidents to capture: open ones with no Evidence, with
// Evidence last captured EvidenceEvery ago, or whose latest version is frozen
// (they were reopened); resolved ones whose latest version is not frozen yet,
// or that resolved within finalCaptureGrace and have none.
func (c *Capturer) due(ctx context.Context, now time.Time) ([]dueEvidence, error) {
	rows, err := c.pool.Query(ctx, `
		SELECT i.id, i.project_id, i.environment, i.app_ids, i.started_at, i.resolved_at
		FROM incidents i
		LEFT JOIN LATERAL (
			SELECT e.frozen, e.captured_at FROM incident_evidence e WHERE e.incident_id = i.id ORDER BY e.version DESC LIMIT 1
		) l ON true
		WHERE (i.state <> 'resolved' AND (l.captured_at IS NULL OR l.frozen OR l.captured_at <= $1))
		   OR (i.state = 'resolved' AND ((l.captured_at IS NOT NULL AND NOT l.frozen) OR (l.captured_at IS NULL AND i.resolved_at >= $2)))
		ORDER BY i.started_at
		LIMIT 200`, now.Add(-EvidenceEvery), now.Add(-finalCaptureGrace))
	if err != nil {
		return nil, fmt.Errorf("incidents: list due evidence: %w", err)
	}
	defer rows.Close()
	var out []dueEvidence
	for rows.Next() {
		var d dueEvidence
		if err := rows.Scan(&d.ID, &d.ProjectID, &d.Environment, &d.AppIDs, &d.StartedAt, &d.ResolvedAt); err != nil {
			return nil, fmt.Errorf("incidents: scan due evidence: %w", err)
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// Run captures the Incidents that are due. One Incident failing does not
// stop the others; the first error is returned after all were tried.
func (c *Capturer) Run(ctx context.Context) error {
	now := c.now().UTC()
	due, err := c.due(ctx, now)
	if err != nil {
		return err
	}
	var first error
	for _, inc := range due {
		if err := c.capture(ctx, inc, now); err != nil {
			c.logger.Error("incidents: capture evidence", "incident", inc.ID, "error", err)
			if first == nil {
				first = err
			}
		}
	}
	return first
}

// CaptureIncident captures one Incident now, as a due run would, so its first
// Diagnosis exists as soon as it opens.
func (c *Capturer) CaptureIncident(ctx context.Context, id uuid.UUID) error {
	var d dueEvidence
	err := c.pool.QueryRow(ctx, `SELECT id, project_id, environment, app_ids, started_at, resolved_at FROM incidents WHERE id = $1`, id).
		Scan(&d.ID, &d.ProjectID, &d.Environment, &d.AppIDs, &d.StartedAt, &d.ResolvedAt)
	if err != nil {
		return fmt.Errorf("incidents: read incident to capture: %w", err)
	}
	return c.capture(ctx, d, c.now().UTC())
}

// Evidence reads one version of an Incident's Evidence (0 is the latest).
func (c *Capturer) Evidence(ctx context.Context, id uuid.UUID, version int) (EvidenceView, error) {
	return LoadEvidence(ctx, c.pool, id, version)
}

func (c *Capturer) capture(ctx context.Context, inc dueEvidence, now time.Time) error {
	q := db.New(c.pool)
	failure, err := FailureForIncident(ctx, q, inc.ID, inc.ProjectID, inc.AppIDs)
	if err != nil {
		return err
	}
	to := now
	if inc.ResolvedAt != nil {
		to = inc.ResolvedAt.UTC()
	}
	scope := Scope{ProjectID: inc.ProjectID, Environment: inc.Environment, AppIDs: inc.AppIDs, From: inc.StartedAt, To: to, Failure: failure}

	impact, err := c.reader.Compute(ctx, scope)
	if err != nil {
		return err
	}
	breakdowns, err := c.reader.Breakdowns(ctx, scope)
	if err != nil {
		return err
	}
	var walk *originWalk
	redactApps := slices.Clone(inc.AppIDs)
	if len(inc.AppIDs) > 0 {
		w, err := c.walkOrigin(ctx, inc, scope)
		if err != nil {
			return err
		}
		walk = &w
		if w.Verdict.Found {
			redactApps = append(slices.Clone(redactApps), w.App())
		}
	}
	samples, err := c.reader.samples(ctx, scope)
	if err != nil {
		return err
	}
	sampleLogs := make([][]EvidenceLog, len(samples))
	for i := range samples {
		var cut bool
		sampleLogs[i], cut, err = c.reader.logs(ctx, inc.ProjectID, samples[i].Request.TraceID, samples[i].Request.Timestamp)
		if err != nil {
			return err
		}
		samples[i].LogsCut = cut
		for _, l := range sampleLogs[i] {
			if !slices.Contains(redactApps, l.AppID) {
				redactApps = append(redactApps, l.AppID)
			}
		}
	}
	red, err := loadRedactors(ctx, q, inc.ProjectID, redactApps)
	if err != nil {
		return err
	}
	for _, d := range breakdowns.Dimensions {
		if d.Dimension == DimMessage {
			for i := range d.Values {
				d.Values[i].Label = red.forApp(d.Values[i].AppID).Text(d.Values[i].Label)
			}
		}
	}
	for i := range samples {
		s := &samples[i]
		s.Request = red.request(s.Request)
		trace, err := c.reader.trace(ctx, inc.ProjectID, s.Request.TraceID)
		if err != nil {
			return err
		}
		for _, sp := range trace {
			s.Trace = append(s.Trace, red.span(s.Request.AppID, sp))
		}
		for _, l := range sampleLogs[i] {
			s.Logs = append(s.Logs, red.log(l, l.AppID))
		}
	}
	alerts, err := q.ListIncidentAlerts(ctx, &inc.ID)
	if err != nil {
		return fmt.Errorf("alerts: %w", err)
	}
	bands := make([]AlertBand, len(alerts))
	for i, a := range alerts {
		bands[i] = AlertBand{AlertID: a.ID, Name: a.SourceName, Start: a.StartedAt.UTC(), End: a.EndedAt}
	}
	curve, err := c.reader.curve(ctx, scope, bands)
	if err != nil {
		return err
	}
	issues, err := evidenceIssues(ctx, c.pool, inc.ID, inc.ProjectID, inc.AppIDs, breakdowns, red)
	if err != nil {
		return err
	}
	var linked *LinkedIncident
	if walk != nil && walk.Verdict.Found && !walk.Ref().dependency() && !slices.Contains(inc.AppIDs, walk.App()) {
		if linked, err = c.findOriginIncident(ctx, inc, walk.App(), to); err != nil {
			return err
		}
	}
	diagnosis, err := c.diagnose(ctx, inc, scope, red, walk, linked)
	if err != nil {
		return err
	}
	if walk != nil {
		if err := c.syncOriginLink(ctx, inc, linked); err != nil {
			return err
		}
		var host string
		if walk.Verdict.Found {
			host = walk.Ref().Host
		}
		peers, err := c.sharedPeers(ctx, inc, host, to)
		if err != nil {
			return err
		}
		if err := c.syncSharedLinks(ctx, inc, peers); err != nil {
			return err
		}
		diagnosis.SharedDependency = combineImpact(host, impact, peers)
	}
	links, err := LoadLinks(ctx, c.pool, inc.ID)
	if err != nil {
		return err
	}
	consumers := impact.Consumers
	count := len(consumers)
	if count > MaxEvidenceConsumers {
		consumers = consumers[:MaxEvidenceConsumers]
	}
	bundle := EvidenceBundle{
		Diagnosis: diagnosis, Links: links, Breakdowns: breakdowns, Samples: samples, Curve: curve, Issues: issues,
		AffectedConsumers: EvidenceConsumers{Consumers: consumers, Count: count, Anonymous: impact.Anonymous},
	}
	bundle.normalise()
	raw, err := bundle.fit(MaxEvidenceBytes)
	if err != nil {
		return err
	}
	return saveEvidence(ctx, c.pool, inc, evidenceRecord{
		CapturedAt: now, RedactionVersion: red.version, Window: EvidenceWindow{Start: scope.From.UTC(), End: to}, Bundle: raw,
	})
}

type evidenceRecord struct {
	CapturedAt       time.Time
	RedactionVersion string
	Window           EvidenceWindow
	Bundle           []byte
}

// saveEvidence stores a capture in its Incident's open version, or in a new
// version when there is none or the latest is frozen. An Incident that
// resolved captures frozen. A frozen version is never updated. When the
// Incident changed state since it was read nothing is saved: the next run
// captures it again.
func saveEvidence(ctx context.Context, pool *pgxpool.Pool, inc dueEvidence, rec evidenceRecord) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		var resolvedAt *time.Time
		if err := tx.QueryRow(ctx, `SELECT resolved_at FROM incidents WHERE id = $1 FOR UPDATE`, inc.ID).Scan(&resolvedAt); err != nil {
			return fmt.Errorf("incidents: lock incident: %w", err)
		}
		if (resolvedAt == nil) != (inc.ResolvedAt == nil) || (resolvedAt != nil && !resolvedAt.Equal(*inc.ResolvedAt)) {
			return nil
		}
		freeze := resolvedAt != nil
		var version int
		var frozen bool
		err := tx.QueryRow(ctx, `SELECT version, frozen FROM incident_evidence WHERE incident_id = $1 ORDER BY version DESC LIMIT 1`, inc.ID).Scan(&version, &frozen)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("incidents: latest evidence: %w", err)
		}
		if err == nil && !frozen {
			_, err = tx.Exec(ctx, `UPDATE incident_evidence
				SET schema_version = $3, captured_at = $4, frozen = $5, redaction_version = $6, window_start = $7, window_end = $8, bundle = $9, bundle_bytes = $10
				WHERE incident_id = $1 AND version = $2 AND NOT frozen`,
				inc.ID, version, EvidenceSchemaVersion, rec.CapturedAt, freeze, rec.RedactionVersion, rec.Window.Start, rec.Window.End, rec.Bundle, len(rec.Bundle))
		} else {
			_, err = tx.Exec(ctx, `INSERT INTO incident_evidence
				(incident_id, version, schema_version, captured_at, frozen, redaction_version, window_start, window_end, bundle, bundle_bytes)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
				inc.ID, version+1, EvidenceSchemaVersion, rec.CapturedAt, freeze, rec.RedactionVersion, rec.Window.Start, rec.Window.End, rec.Bundle, len(rec.Bundle))
		}
		if err != nil {
			return fmt.Errorf("incidents: save evidence: %w", err)
		}
		return nil
	})
}

// LoadEvidence reads one version of an Incident's Evidence; version 0 is the
// latest. It answers a not-Captured view when the Incident has none, and
// ErrNoEvidenceVersion for a version it does not have.
func LoadEvidence(ctx context.Context, q db.DBTX, id uuid.UUID, version int) (EvidenceView, error) {
	versions := []int{}
	rows, err := q.Query(ctx, `SELECT version FROM incident_evidence WHERE incident_id = $1 ORDER BY version`, id)
	if err != nil {
		return EvidenceView{}, fmt.Errorf("incidents: list evidence versions: %w", err)
	}
	for rows.Next() {
		var v int
		if err := rows.Scan(&v); err != nil {
			rows.Close()
			return EvidenceView{}, fmt.Errorf("incidents: scan evidence version: %w", err)
		}
		versions = append(versions, v)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return EvidenceView{}, fmt.Errorf("incidents: list evidence versions: %w", err)
	}
	if len(versions) == 0 && version == 0 {
		return emptyEvidenceView(), nil
	}
	if version == 0 {
		version = versions[len(versions)-1]
	}
	if !slices.Contains(versions, version) {
		return EvidenceView{}, ErrNoEvidenceVersion
	}
	v := EvidenceView{Captured: true, Version: version, Versions: versions}
	var raw []byte
	if err := q.QueryRow(ctx, `SELECT schema_version, captured_at, frozen, redaction_version, window_start, window_end, bundle
		FROM incident_evidence WHERE incident_id = $1 AND version = $2`, id, version).
		Scan(&v.SchemaVersion, &v.CapturedAt, &v.Frozen, &v.RedactionVersion, &v.Window.Start, &v.Window.End, &raw); err != nil {
		return EvidenceView{}, fmt.Errorf("incidents: load evidence: %w", err)
	}
	if err := json.Unmarshal(raw, &v.EvidenceBundle); err != nil {
		return EvidenceView{}, fmt.Errorf("incidents: decode evidence: %w", err)
	}
	v.EvidenceBundle.normalise()
	v.EvidenceBundle.linkFrames()
	v.CapturedAt, v.Window.Start, v.Window.End = v.CapturedAt.UTC(), v.Window.Start.UTC(), v.Window.End.UTC()
	return v, nil
}

// ErrNoEvidenceVersion is returned for an Evidence version an Incident does not have.
var ErrNoEvidenceVersion = errors.New("incidents: no such evidence version")

// PurgeEvidence deletes the Evidence captured more than EvidenceRetention
// before now, and returns how many versions went.
func PurgeEvidence(ctx context.Context, pool *pgxpool.Pool, now time.Time) (int64, error) {
	tag, err := pool.Exec(ctx, `DELETE FROM incident_evidence WHERE captured_at < $1`, now.Add(-EvidenceRetention))
	if err != nil {
		return 0, fmt.Errorf("incidents: purge evidence: %w", err)
	}
	return tag.RowsAffected(), nil
}

// EvidenceArgs is the periodic Evidence capture job.
type EvidenceArgs struct{}

// Kind is the job kind.
func (EvidenceArgs) Kind() string { return "incidents.evidence" }

// EvidenceWorker works EvidenceArgs.
type EvidenceWorker struct {
	river.WorkerDefaults[EvidenceArgs]
	capturer *Capturer
}

// NewEvidenceWorker returns the worker of the Evidence capture job.
func NewEvidenceWorker(c *Capturer) *EvidenceWorker { return &EvidenceWorker{capturer: c} }

// Work runs one capture.
func (w *EvidenceWorker) Work(ctx context.Context, _ *river.Job[EvidenceArgs]) error {
	return w.capturer.Run(ctx)
}

// EvidenceRetentionArgs is the daily job that deletes expired Evidence.
type EvidenceRetentionArgs struct{}

// Kind is the job kind.
func (EvidenceRetentionArgs) Kind() string { return "incidents.evidence_retention" }

// EvidenceRetentionWorker works EvidenceRetentionArgs.
type EvidenceRetentionWorker struct {
	river.WorkerDefaults[EvidenceRetentionArgs]
	pool   *pgxpool.Pool
	logger *slog.Logger
}

// NewEvidenceRetentionWorker returns the worker of the Evidence retention job.
func NewEvidenceRetentionWorker(pool *pgxpool.Pool, logger *slog.Logger) *EvidenceRetentionWorker {
	return &EvidenceRetentionWorker{pool: pool, logger: logger}
}

// Work deletes the expired Evidence.
func (w *EvidenceRetentionWorker) Work(ctx context.Context, _ *river.Job[EvidenceRetentionArgs]) error {
	n, err := PurgeEvidence(ctx, w.pool, time.Now())
	if err == nil && n > 0 {
		w.logger.Info("incidents: purged expired evidence", "versions", n)
	}
	return err
}
