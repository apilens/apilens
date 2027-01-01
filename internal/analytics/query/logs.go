package query

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
)

// Logs (ADR 0025): the application logs of a range, newest first, searched
// by text and narrowed by `filter=field:op:value` conditions, with keyset
// pagination on (timestamp, log id).
//
// Log conditions:
//
//	level                     eq, neq (trace, debug, info, warning, error, critical);
//	                          gte, the threshold (level:gte:warning)
//	logger, origin, release, consumer
//	                          eq, neq, contains, ncontains
//	message                   contains, ncontains
//	template                  eq, neq
//	endpoint                  eq, neq ("POST /orders/{id}", or a route alone)
//	status                    eq, neq (a code 404, a class 4xx or a range 500-503)
//	app, env                  eq, neq
//	trace_id, span_id, request_span_id
//	                          eq, neq
//	request                   eq (true: written while serving a request; false: not)
//	pattern                   eq, neq (a pattern of GET /logs/patterns)
//	attr.<key>                eq, neq, contains, ncontains; gt, lt, between on
//	                          numeric attributes; exists (true or false)
//
// The values of one field's eq or contains are alternatives; its neq and
// ncontains values are all excluded; everything else is ANDed.

// maxLogsPage is the largest page of the log list.
const maxLogsPage = 500

// logLevels are the stored levels, lowest first, with their OTel severity.
var logLevels = []struct {
	name     string
	severity uint8
}{{"TRACE", 1}, {"DEBUG", 5}, {"INFO", 9}, {"WARNING", 13}, {"ERROR", 17}, {"CRITICAL", 21}}

// logSeverity is the severity of a row: its own number, or for logs stored
// before severity_number existed, the number of its level.
const logSeverity = "if(severity_number = 0, transform(level, ['TRACE','DEBUG','INFO','WARNING','ERROR','CRITICAL'], [1,5,9,13,17,21], 9), severity_number)"

// levelName reads a level as the SDKs spell it (warn, fatal, any case).
func levelName(s string) (string, uint8, bool) {
	s = strings.ToUpper(strings.TrimSpace(s))
	switch s {
	case "WARN":
		s = "WARNING"
	case "FATAL":
		s = "CRITICAL"
	}
	for _, l := range logLevels {
		if l.name == s {
			return l.name, l.severity, true
		}
	}
	return "", 0, false
}

var logConditionOps = map[string][]string{
	"level":           {"eq", "neq", "gte"},
	"logger":          {"eq", "neq", "contains", "ncontains"},
	"origin":          {"eq", "neq", "contains", "ncontains"},
	"release":         {"eq", "neq", "contains", "ncontains"},
	"consumer":        {"eq", "neq", "contains", "ncontains"},
	"message":         {"contains", "ncontains"},
	"template":        {"eq", "neq"},
	"endpoint":        {"eq", "neq"},
	"status":          {"eq", "neq"},
	"app":             {"eq", "neq"},
	"env":             {"eq", "neq"},
	"trace_id":        {"eq", "neq"},
	"span_id":         {"eq", "neq"},
	"request_span_id": {"eq", "neq"},
	"request":         {"eq"},
	"pattern":         {"eq", "neq"},
}

var logAttrOps = []string{"eq", "neq", "contains", "ncontains", "gt", "lt", "between", "exists"}

// logTextColumns are the columns of the plain text fields.
var logTextColumns = map[string]string{
	"logger": "logger_name", "origin": "origin", "release": "release", "template": "message_template",
	"env": "environment", "trace_id": "trace_id", "span_id": "span_id", "request_span_id": "request_span_id",
}

// attrKey reports the attribute key of an attr.<key> field.
func attrKey(field string) (string, bool) {
	k, ok := strings.CutPrefix(field, "attr.")
	return k, ok && k != "" && len(k) <= 64 && !strings.ContainsAny(k, " \t\r\n")
}

const logFilterDoc = "Repeatable field:op:value conditions. level takes eq, neq and gte (the threshold: level:gte:warning); " +
	"logger, origin, release and consumer take eq, neq, contains and ncontains; message takes contains and ncontains; " +
	"template, endpoint (\"POST /orders/{id}\" or a route), status (a code, class or range), app, env, trace_id, span_id and " +
	"request_span_id take eq and neq; pattern takes eq and neq (a pattern of GET /logs/patterns); request takes eq true (written while serving a request) or false; attr.<key> takes eq, " +
	"neq, contains, ncontains, gt, lt and between (a-b, or a..b with negatives) on numeric attributes, and exists true or false. " +
	"The values of one field's eq or contains are alternatives; its neq and ncontains values are all excluded; everything else is ANDed."

func parseLogCondition(s string) (condition, error) {
	field, rest, ok := strings.Cut(s, ":")
	if !ok {
		return condition{}, fmt.Errorf("%q is not field:op:value", s)
	}
	op, value, ok := strings.Cut(rest, ":")
	if !ok {
		return condition{}, fmt.Errorf("%q is not field:op:value", s)
	}
	field, op, value = strings.TrimSpace(field), strings.ToLower(strings.TrimSpace(op)), strings.TrimSpace(value)
	ops, known := logConditionOps[strings.ToLower(field)]
	if known {
		field = strings.ToLower(field)
	} else if _, isAttr := attrKey(field); isAttr {
		ops, known = logAttrOps, true // attribute keys keep their case
	}
	if !known {
		return condition{}, fmt.Errorf("unknown filter field %q", field)
	}
	if !slices.Contains(ops, op) {
		return condition{}, fmt.Errorf("filter field %s takes %s, not %q", field, strings.Join(ops, ", "), op)
	}
	if value == "" {
		return condition{}, fmt.Errorf("filter %s:%s has no value", field, op)
	}
	if len(value) > maxConditionValue {
		return condition{}, fmt.Errorf("filter %s value is longer than %d bytes", field, maxConditionValue)
	}
	return condition{field: field, op: op, value: value}, nil
}

func logConditionFilter(raw []string, clauses []string, args []any) ([]string, []any, error) {
	if len(raw) > maxConditions {
		return nil, nil, huma.Error422UnprocessableEntity(fmt.Sprintf("at most %d filter conditions", maxConditions))
	}
	conds := make([]condition, 0, len(raw))
	for _, s := range raw {
		c, err := parseLogCondition(s)
		if err != nil {
			return nil, nil, huma.Error422UnprocessableEntity("invalid filter: " + err.Error())
		}
		conds = append(conds, c)
	}
	return applyConditions(conds, clauses, args, logConditionClause)
}

// logConditionClause is the SQL of one log condition, positive (neq and
// ncontains as eq and contains; applyConditions negates them).
func logConditionClause(c condition) (string, []any, error) {
	positive := c.op
	switch c.op {
	case "neq":
		positive = "eq"
	case "ncontains":
		positive = "contains"
	}
	if key, ok := attrKey(c.field); ok {
		return attrClause(c, key, positive)
	}
	switch c.field {
	case "level":
		name, sev, ok := levelName(c.value)
		if !ok {
			return "", nil, fmt.Errorf("filter level takes trace, debug, info, warning, error or critical, not %q", c.value)
		}
		if c.op == "gte" {
			return logSeverity + " >= ?", []any{sev}, nil
		}
		return "level = ?", []any{name}, nil
	case "message":
		return "positionCaseInsensitiveUTF8(message, ?) > 0", []any{c.value}, nil
	case "consumer":
		if positive == "contains" {
			pat := likeContains(c.value)
			return "(consumer_id ILIKE ? OR consumer_name ILIKE ?)", []any{pat, pat}, nil
		}
		return "(consumer_id = ? OR consumer_name = ?)", []any{c.value, c.value}, nil
	case "endpoint":
		method, path, ok := strings.Cut(c.value, " ")
		if ok && method != "" && !strings.HasPrefix(method, "/") {
			return "(endpoint_method = ? AND endpoint_path = ?)", []any{strings.ToUpper(method), strings.TrimSpace(path)}, nil
		}
		return "endpoint_path = ?", []any{c.value}, nil
	case "status":
		ranges, err := parseStatusFilter(c.value)
		if err != nil {
			return "", nil, err
		}
		if len(ranges) == 0 {
			return "", nil, fmt.Errorf("filter status takes a code, class or range, not %q", c.value)
		}
		or := make([]string, 0, len(ranges))
		args := make([]any, 0, 2*len(ranges))
		for _, r := range ranges {
			or = append(or, "status_code BETWEEN ? AND ?")
			args = append(args, r.lo, r.hi)
		}
		return "(" + strings.Join(or, " OR ") + ")", args, nil
	case "app":
		id, err := uuid.Parse(c.value)
		if err != nil {
			return "", nil, fmt.Errorf("filter app takes an app id, not %q", c.value)
		}
		return "app_id = ?", []any{id}, nil
	case "pattern":
		return logPattern + " = ?", []any{c.value}, nil
	case "request":
		switch strings.ToLower(c.value) {
		case "true":
			return "request_span_id != ''", nil, nil
		case "false":
			return "request_span_id = ''", nil, nil
		}
		return "", nil, fmt.Errorf("filter request takes true or false, not %q", c.value)
	}
	col := logTextColumns[c.field]
	if positive == "contains" {
		return col + " ILIKE ?", []any{likeContains(c.value)}, nil
	}
	return col + " = ?", []any{c.value}, nil
}

// attrClause is the SQL of a condition on attr.<key>. Text operators read the
// attributes map, numeric ones attr_number; each checks the key first so the
// key index skips granules without it.
func attrClause(c condition, key, positive string) (string, []any, error) {
	switch positive {
	case "eq":
		return "(mapContains(attributes, ?) AND attributes[?] = ?)", []any{key, key, c.value}, nil
	case "contains":
		return "(mapContains(attributes, ?) AND positionCaseInsensitiveUTF8(attributes[?], ?) > 0)", []any{key, key, c.value}, nil
	case "exists":
		switch strings.ToLower(c.value) {
		case "true":
			return "mapContains(attributes, ?)", []any{key}, nil
		case "false":
			return "NOT mapContains(attributes, ?)", []any{key}, nil
		}
		return "", nil, fmt.Errorf("filter %s:exists takes true or false, not %q", c.field, c.value)
	case "gt", "lt":
		n, err := strconv.ParseFloat(c.value, 64)
		if err != nil {
			return "", nil, fmt.Errorf("filter %s:%s takes a number, not %q", c.field, c.op, c.value)
		}
		cmp := ">="
		if positive == "lt" {
			cmp = "<="
		}
		return "(mapContains(attr_number, ?) AND attr_number[?] " + cmp + " ?)", []any{key, key, n}, nil
	default: // between
		loS, hiS, ok := strings.Cut(c.value, "..")
		if !ok {
			loS, hiS, ok = strings.Cut(c.value, "-")
		}
		lo, err1 := strconv.ParseFloat(strings.TrimSpace(loS), 64)
		hi, err2 := strconv.ParseFloat(strings.TrimSpace(hiS), 64)
		if !ok || err1 != nil || err2 != nil || hi < lo {
			return "", nil, fmt.Errorf("filter %s:between takes a-b (or a..b for negatives), not %q", c.field, c.value)
		}
		return "(mapContains(attr_number, ?) AND attr_number[?] BETWEEN ? AND ?)", []any{key, key, lo, hi}, nil
	}
}

// logSearchClause matches text anywhere a person would look for it: the
// message, the template and the attribute values, ignoring case.
func logSearchClause(q string) (string, []any) {
	return "(positionCaseInsensitiveUTF8(message, ?) > 0 OR positionCaseInsensitiveUTF8(message_template, ?) > 0 OR " +
		"arrayExists(v -> positionCaseInsensitiveUTF8(v, ?) > 0, mapValues(attributes)))", []any{q, q, q}
}

// LogsFilter is what every logs read takes: the range, a narrower window, an
// app, a text search and conditions.
type LogsFilter struct {
	RangeInput
	From   time.Time `query:"from" doc:"Only logs at or after this time (RFC 3339); clamped to the range."`
	To     time.Time `query:"to" doc:"Only logs before this time (RFC 3339); clamped to the range."`
	App    string    `query:"app" format:"uuid" doc:"Only logs of this app (id); empty means every app of the project."`
	Q      string    `query:"q" maxLength:"512" doc:"Only logs whose message, template or an attribute value contains this text, ignoring case."`
	Filter []string  `query:"filter,explode" maxItems:"50" doc:"Repeatable field:op:value conditions, as the operation describes."`
}

// where is the WHERE clause of the filter for the principal's project, and
// the window it reads.
func (f *LogsFilter) where(ctx context.Context, now time.Time, filter []string) (string, []any, time.Time, time.Time, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return "", nil, time.Time{}, time.Time{}, err
	}
	w, err := resolveWindow(f.Range, now)
	if err != nil {
		return "", nil, time.Time{}, time.Time{}, err
	}
	from, to, err := narrowWindow(w, f.From, f.To)
	if err != nil {
		return "", nil, time.Time{}, time.Time{}, err
	}
	tenant, args := tenantFilter(p.ProjectID, f.Env)
	clauses := []string{tenant, "timestamp >= ?", "timestamp < ?"}
	args = append(args, from, to)
	if f.App != "" {
		id, err := uuid.Parse(f.App)
		if err != nil {
			return "", nil, time.Time{}, time.Time{}, huma.Error422UnprocessableEntity("app must be a UUID")
		}
		clauses = append(clauses, "app_id = ?")
		args = append(args, id)
	}
	if q := strings.TrimSpace(f.Q); q != "" {
		sql, a := logSearchClause(q)
		clauses = append(clauses, sql)
		args = append(args, a...)
	}
	if len(filter) > 0 {
		if clauses, args, err = logConditionFilter(filter, clauses, args); err != nil {
			return "", nil, time.Time{}, time.Time{}, err
		}
	}
	return strings.Join(clauses, " AND "), args, from, to, nil
}

// logKey identifies one api_logs row: its time, its id (zero for logs stored
// before log ids existed) and a hash of its message and trace, which tells
// apart the old logs of one millisecond.
type logKey struct {
	ms   int64
	id   uuid.UUID
	hash uint64
}

func (k logKey) encode() string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(k.ms, 10) + ":" + k.id.String() + ":" + strconv.FormatUint(k.hash, 10)))
}

func decodeLogKey(s string) (logKey, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return logKey{}, err
	}
	parts := strings.Split(string(raw), ":")
	if len(parts) != 3 {
		return logKey{}, fmt.Errorf("malformed log id")
	}
	ms, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return logKey{}, err
	}
	id, err := uuid.Parse(parts[1])
	if err != nil {
		return logKey{}, err
	}
	hash, err := strconv.ParseUint(parts[2], 10, 64)
	if err != nil {
		return logKey{}, err
	}
	return logKey{ms: ms, id: id, hash: hash}, nil
}

// logHash is the hash logKey carries, as SQL.
const logHash = "cityHash64(message, trace_id, span_id)"

type logRow struct {
	ID             string            `json:"id" doc:"Opaque log id for GET /api/v1/logs/{id}."`
	Timestamp      time.Time         `json:"timestamp" doc:"When the log was written."`
	AppID          string            `json:"app_id" format:"uuid" doc:"The app that wrote it."`
	Environment    string            `json:"environment" doc:"Environment the app reported from."`
	Level          string            `json:"level" enum:"TRACE,DEBUG,INFO,WARNING,ERROR,CRITICAL" doc:"Level."`
	SeverityNumber uint8             `json:"severity_number" doc:"OTel severity, 1-24."`
	Message        string            `json:"message" doc:"The message, after redaction."`
	Template       string            `json:"message_template" doc:"The message before its parameters were filled in; empty when the SDK sent none."`
	Logger         string            `json:"logger_name" doc:"Logger name; empty when none."`
	Origin         string            `json:"origin" doc:"What produced the log: manual, auto.log.<library> or otlp; empty for older SDKs."`
	Method         string            `json:"endpoint_method" doc:"HTTP method of the request the log was written in; empty outside a request."`
	Path           string            `json:"endpoint_path" doc:"Route template of that request."`
	StatusCode     uint16            `json:"status_code" doc:"Status code of that request, when the SDK knew it; 0 otherwise."`
	ConsumerID     string            `json:"consumer_id" doc:"Consumer of that request; empty when none."`
	ConsumerName   string            `json:"consumer_name" doc:"Consumer name; empty when none."`
	TraceID        string            `json:"trace_id" doc:"W3C trace id; empty when none."`
	SpanID         string            `json:"span_id" doc:"Span the log was written in; empty when none."`
	RequestSpanID  string            `json:"request_span_id" doc:"Span id of the request the log was written in; empty outside a request or from older SDKs."`
	Attributes     map[string]string `json:"attributes,omitempty" doc:"The attributes named by the attr parameter, when any."`
}

// logColumns are the columns of a logRow, in scan order.
const logColumns = `timestamp, app_id, environment, level, ` + logSeverity + `, message, message_template, logger_name, origin,
	endpoint_method, endpoint_path, status_code, consumer_id, consumer_name, trace_id, span_id, request_span_id,
	log_id, ` + logHash

type rowScanner interface{ Scan(dest ...any) error }

func scanLogRow(rows rowScanner, extra ...any) (logRow, logKey, error) {
	var (
		r   logRow
		app uuid.UUID
		k   logKey
	)
	dest := []any{&r.Timestamp, &app, &r.Environment, &r.Level, &r.SeverityNumber, &r.Message, &r.Template, &r.Logger,
		&r.Origin, &r.Method, &r.Path, &r.StatusCode, &r.ConsumerID, &r.ConsumerName, &r.TraceID, &r.SpanID,
		&r.RequestSpanID, &k.id, &k.hash}
	if err := rows.Scan(append(dest, extra...)...); err != nil {
		return logRow{}, logKey{}, err
	}
	r.AppID = app.String()
	k.ms = r.Timestamp.UnixMilli()
	r.ID = k.encode()
	return r, k, nil
}

// logsOp is a read operation of the logs API.
func logsOp(id, path, summary, desc string) huma.Operation {
	return huma.Operation{OperationID: id, Method: http.MethodGet, Path: path, Summary: summary,
		Description: desc + readAccess, Tags: []string{"Dashboard"}, Security: security}
}

func registerLogs(api huma.API, s *Service) {
	op := logsOp
	huma.Register(api, op("list-logs", "/api/v1/logs", "Logs: application logs of the range, newest first",
		"The application logs of the range, newest first, narrowed by app, a text search (message, template and attribute "+
			"values, ignoring case) and filter conditions. attr names attribute keys to return with each row, for extra "+
			"columns. Pages with next_cursor. An invalid filter or cursor answers 422. filter: "+logFilterDoc), s.logs)
	huma.Register(api, op("get-log-timeline", "/api/v1/logs/timeline", "Log timeline: the filtered logs counted per time bucket by level",
		"The same filters as list-logs, counted per bucket and level, for the chart above the log list. Every bucket of the "+
			"window is listed, empty ones with zeros. filter: "+logFilterDoc), s.logTimeline)
}

type logsInput struct {
	LogsFilter
	Attr   []string `query:"attr,explode" maxItems:"20" doc:"Attribute keys to return with each row."`
	Cursor string   `query:"cursor" maxLength:"256" doc:"next_cursor of the previous page; omitted means the first page."`
	Limit  int      `query:"limit" minimum:"1" maximum:"500" default:"200" doc:"Page size."`
}

type logsOutput struct {
	Body struct {
		Logs       []logRow `json:"logs" doc:"Newest first, then by log id descending."`
		NextCursor string   `json:"next_cursor" doc:"Pass as cursor for the next (older) page; empty on the last page."`
	}
}

func (s *Service) logs(ctx context.Context, in *logsInput) (*logsOutput, error) {
	where, args, _, _, err := in.where(ctx, s.now(), in.Filter)
	if err != nil {
		return nil, err
	}
	if in.Cursor != "" {
		k, err := decodeLogKey(in.Cursor)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("invalid cursor; pass next_cursor of the previous page")
		}
		where += " AND (timestamp, log_id, " + logHash + ") < (fromUnixTimestamp64Milli(?, 'UTC'), ?, ?)"
		args = append(args, k.ms, k.id, k.hash)
	}
	limit := min(max(in.Limit, 1), maxLogsPage)
	attrSel := "CAST(map(), 'Map(String, String)')"
	if len(in.Attr) > 0 {
		attrSel = "mapFilter((k, v) -> has(?, k), attributes)"
	}
	var selArgs []any
	if len(in.Attr) > 0 {
		selArgs = append(selArgs, in.Attr)
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `SELECT `+logColumns+`, `+attrSel+` FROM api_logs WHERE `+where+`
		ORDER BY timestamp DESC, log_id DESC, `+logHash+` DESC LIMIT ?`, append(append(selArgs, args...), limit+1)...)
	if err != nil {
		return nil, internalError("logs", err)
	}
	defer func() { _ = rows.Close() }()
	out := &logsOutput{}
	out.Body.Logs = []logRow{}
	var last logKey
	more := false
	for rows.Next() {
		if len(out.Body.Logs) == limit {
			more = true
			break
		}
		var attrs map[string]string
		r, k, err := scanLogRow(rows, &attrs)
		if err != nil {
			return nil, internalError("logs", err)
		}
		if len(attrs) > 0 {
			r.Attributes = attrs
		}
		out.Body.Logs = append(out.Body.Logs, r)
		last = k
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("logs", err)
	}
	if more {
		out.Body.NextCursor = last.encode()
	}
	return out, nil
}

type logTimelineInput struct {
	LogsFilter
	Bucket string `query:"bucket" enum:"minute,hour,day" doc:"Bucket width; omitted, the finest width that draws the window in at most 100 bars."`
}

type logTimelineBucket struct {
	TS       time.Time `json:"ts" doc:"Start of the bucket."`
	Total    uint64    `json:"total" doc:"Logs in the bucket."`
	Trace    uint64    `json:"trace" doc:"TRACE logs."`
	Debug    uint64    `json:"debug" doc:"DEBUG logs."`
	Info     uint64    `json:"info" doc:"INFO logs."`
	Warning  uint64    `json:"warning" doc:"WARNING logs."`
	Error    uint64    `json:"error" doc:"ERROR logs."`
	Critical uint64    `json:"critical" doc:"CRITICAL logs."`
}

type logTimelineOutput struct {
	Body struct {
		From          time.Time           `json:"from" doc:"Start of the window (inclusive)."`
		To            time.Time           `json:"to" doc:"End of the window (exclusive)."`
		BucketSeconds int                 `json:"bucket_seconds" doc:"Width of each bucket, in seconds."`
		Buckets       []logTimelineBucket `json:"buckets" doc:"Oldest first, every bucket of the window, empty ones with zeros."`
	}
}

func (s *Service) logTimeline(ctx context.Context, in *logTimelineInput) (*logTimelineOutput, error) {
	where, args, from, to, err := in.where(ctx, s.now(), in.Filter)
	if err != nil {
		return nil, err
	}
	step := timelineStep(to.Sub(from))
	if fixed, ok := timelineBucketWidths[in.Bucket]; ok && to.Sub(from) <= fixed*maxFixedBuckets {
		step = fixed
	}
	seconds := int64(step / time.Second)
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	// seconds comes from timelineSteps, never from input.
	rows, err := s.ch.Query(qctx, fmt.Sprintf(`
		SELECT toUInt32(intDiv(toUnixTimestamp(timestamp), %d) * %d) AS ts, count(),
		       countIf(level = 'TRACE'), countIf(level = 'DEBUG'), countIf(level = 'INFO'),
		       countIf(level = 'WARNING'), countIf(level = 'ERROR'), countIf(level = 'CRITICAL')
		FROM api_logs WHERE %s GROUP BY ts`, seconds, seconds, where), args...)
	if err != nil {
		return nil, internalError("log timeline", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[int64]logTimelineBucket{}
	for rows.Next() {
		var (
			ts uint32
			b  logTimelineBucket
		)
		if err := rows.Scan(&ts, &b.Total, &b.Trace, &b.Debug, &b.Info, &b.Warning, &b.Error, &b.Critical); err != nil {
			return nil, internalError("log timeline", err)
		}
		got[int64(ts)] = b
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("log timeline", err)
	}
	out := &logTimelineOutput{}
	out.Body.From, out.Body.To, out.Body.BucketSeconds = from, to, int(seconds)
	out.Body.Buckets = []logTimelineBucket{}
	for _, t := range timelineBuckets(from, to, step) {
		b := got[t.Unix()]
		b.TS = t
		out.Body.Buckets = append(out.Body.Buckets, b)
	}
	return out, nil
}
