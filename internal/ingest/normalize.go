package ingest

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// Limits mirror the v1 ingest service so SDK behaviour does not change.
const (
	maxPayloadChars        = 65_536
	maxLogMessageChars     = 8_192
	maxLogPayloadChars     = 65_536 // head+tail, see truncateHeadTail (M5 D4)
	maxAttributeKeyChars   = 64
	maxAttributeValueChars = 512
	maxAttributes          = 64
	maxRequestAttributes   = 32
	maxValidationErrors    = 20
	maxValidationLocChars  = 256
	maxValidationTypeChars = 128
	maxReleaseChars        = 128
	maxCommitChars         = 64
	maxShortFieldChars     = 1_024 // method, paths, names, user agents, ...
	traceIDHexLen          = 32
	spanIDHexLen           = 16
	defaultEnvironment     = "production"
	maxEnvironmentChars    = 64
	maxFutureSkew          = 24 * time.Hour
)

// truncate cuts s to at most n runes without splitting a UTF-8 sequence and
// replaces invalid UTF-8 (ClickHouse String accepts bytes, the dashboard
// expects text).
func truncate(s string, n int) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "�")
	}
	if len(s) <= n { // byte length bounds rune length
		return s
	}
	count := 0
	for i := range s {
		if count == n {
			return s[:i]
		}
		count++
	}
	return s
}

// truncateHeadTail caps s at n runes like truncate, but keeps the head and
// the tail with a "\n…[N chars truncated]…\n" marker in the middle (the same
// marker the SDKs use), so both the raised exception and its root cause at
// the end of a long payload survive. N counts the dropped runes, and the
// result, marker included, never exceeds n runes. When n cannot even hold the
// marker it falls back to a head-only cut.
func truncateHeadTail(s string, n int) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "�")
	}
	if len(s) <= n { // byte length bounds rune length
		return s
	}
	total := utf8.RuneCountInString(s)
	if total <= n {
		return s
	}
	// The marker only shrinks as the dropped count shrinks, so sizing it for
	// the whole string first keeps the result within n.
	marker := headTailMarker(total)
	keep := n - utf8.RuneCountInString(marker)
	if keep <= 0 {
		return truncate(s, n)
	}
	dropped := total - keep
	marker = headTailMarker(dropped)
	tail := keep / 2
	head := keep - tail
	headEnd, tailStart, i := len(s), len(s), 0
	for b := range s {
		if i == head {
			headEnd = b
		}
		if i == total-tail {
			tailStart = b
			break
		}
		i++
	}
	return s[:headEnd] + marker + s[tailStart:]
}

func headTailMarker(dropped int) string {
	return "\n…[" + strconv.Itoa(dropped) + " chars truncated]…\n"
}

func short(s string) string { return truncate(strings.TrimSpace(s), maxShortFieldChars) }

// hexID accepts only a well-formed, non-zero lowercase hex id of the given
// length (W3C Trace Context); anything else becomes "".
func hexID(s string, length int) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if len(s) != length || strings.Count(s, "0") == length {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return ""
		}
	}
	return s
}

func environment(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return defaultEnvironment
	}
	return truncate(s, maxEnvironmentChars)
}

var logLevels = map[string]string{
	"TRACE": "TRACE", "DEBUG": "DEBUG", "INFO": "INFO", "NOTICE": "INFO",
	"WARN": "WARNING", "WARNING": "WARNING", "ERROR": "ERROR",
	"CRITICAL": "CRITICAL", "FATAL": "CRITICAL",
}

func logLevel(s string) string {
	if lvl, ok := logLevels[strings.ToUpper(strings.TrimSpace(s))]; ok {
		return lvl
	}
	return "INFO"
}

func release(s string) string { return truncate(strings.TrimSpace(s), maxReleaseChars) }
func commit(s string) string  { return truncate(strings.TrimSpace(s), maxCommitChars) }

func clampStatus(code int) uint16 {
	if code < 0 || code > 999 {
		return 0
	}
	return uint16(code)
}

func nonNegative(f float64) float64 {
	if f < 0 || f != f { // negative or NaN
		return 0
	}
	return f
}

func sizeOf(n int64) uint64 {
	if n < 0 {
		return 0
	}
	return uint64(n)
}

// attributes flattens a JSON object into bounded string pairs.
func attributes(in map[string]json.RawMessage) map[string]string {
	return attributesN(in, maxAttributes)
}

// attributesN is attributes with an explicit cap on the number of pairs.
func attributesN(in map[string]json.RawMessage, limit int) map[string]string {
	return attributesMapped(in, limit, nil)
}

// attributesMapped is attributesN with each value passed through mapValue
// (when set) before it is cut to length, so that a redaction sees the whole
// value.
func attributesMapped(in map[string]json.RawMessage, limit int, mapValue func(string) string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, min(len(in), limit))
	// In key order, so the kept set does not depend on map iteration.
	for _, k := range slices.Sorted(maps.Keys(in)) {
		raw := in[k]
		if len(out) >= limit {
			break
		}
		key := truncate(strings.TrimSpace(k), maxAttributeKeyChars)
		if key == "" {
			continue
		}
		// Like v1, nested objects/arrays are dropped rather than flattened.
		if t := firstNonSpace(raw); t == '{' || t == '[' {
			continue
		}
		v := rawToString(raw)
		if mapValue != nil {
			v = mapValue(v)
		}
		out[key] = truncate(v, maxAttributeValueChars)
	}
	return out
}

// attributeNumbers is the numeric subset of kept, the attributes
// attributesMapped kept from in: each key whose value was a finite JSON
// number and was kept as that same text (a value a redaction changed is no
// number). Its keys are always keys of kept, so the attribute caps bound
// both maps.
func attributeNumbers(in map[string]json.RawMessage, kept map[string]string) map[string]float64 {
	var out map[string]float64
	for k, raw := range in {
		key := truncate(strings.TrimSpace(k), maxAttributeKeyChars)
		raw = json.RawMessage(strings.TrimSpace(string(raw)))
		text, ok := kept[key]
		if !ok || text != string(raw) {
			continue
		}
		f, ok := jsonNumber(raw)
		if !ok {
			continue
		}
		if out == nil {
			out = map[string]float64{}
		}
		out[key] = f
	}
	return out
}

// sampled reads the optional SDK sampling flag: absent or null (older SDKs)
// means the request was sampled in.
func sampled(b *bool) bool { return b == nil || *b }

// validationErrors parses the SDK's validation_errors array leniently: a
// malformed value or entry is dropped rather than failing the whole batch,
// loc may be a string or a FastAPI-style path array (joined with "."), and
// at most maxValidationErrors entries are kept.
func validationErrors(raw json.RawMessage) []pipeline.ValidationError {
	if firstNonSpace(raw) != '[' {
		return nil
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil
	}
	var out []pipeline.ValidationError
	for _, entry := range entries {
		if len(out) >= maxValidationErrors {
			break
		}
		var v struct {
			Loc  json.RawMessage `json:"loc"`
			Msg  json.RawMessage `json:"msg"`
			Type json.RawMessage `json:"type"`
		}
		if firstNonSpace(entry) != '{' || json.Unmarshal(entry, &v) != nil {
			continue
		}
		ve := pipeline.ValidationError{
			Loc:  truncate(strings.TrimSpace(validationLoc(v.Loc)), maxValidationLocChars),
			Msg:  short(scalarString(v.Msg)),
			Type: truncate(strings.TrimSpace(scalarString(v.Type)), maxValidationTypeChars),
		}
		if ve.Loc == "" && ve.Msg == "" && ve.Type == "" {
			continue
		}
		out = append(out, ve)
	}
	return out
}

// validationLoc renders a loc that is either a string or an array of
// strings/numbers (["body", "items", 0, "name"] -> "body.items.0.name").
func validationLoc(raw json.RawMessage) string {
	if firstNonSpace(raw) != '[' {
		return scalarString(raw)
	}
	var parts []json.RawMessage
	if err := json.Unmarshal(raw, &parts); err != nil {
		return ""
	}
	segs := make([]string, 0, len(parts))
	for _, p := range parts {
		if seg := scalarString(p); seg != "" {
			segs = append(segs, seg)
		}
	}
	return strings.Join(segs, ".")
}

// scalarString is rawToString for scalars only; objects and arrays become "".
func scalarString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	if t := firstNonSpace(raw); t == '{' || t == '[' {
		return ""
	}
	return rawToString(raw)
}

func firstNonSpace(b []byte) byte {
	for _, c := range b {
		if c != ' ' && c != '\t' && c != '\n' && c != '\r' {
			return c
		}
	}
	return 0
}

func rawToString(raw json.RawMessage) string {
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	if string(raw) == "null" {
		return ""
	}
	return string(raw) // numbers and bools keep their JSON text
}

// flexTime parses the timestamp formats SDKs send: RFC 3339 with or without
// offset (naive values are UTC, matching v1), or Unix seconds.
type flexTime struct{ time.Time }

func (t *flexTime) UnmarshalJSON(b []byte) error {
	if string(b) == "null" {
		return nil
	}
	if len(b) > 0 && b[0] != '"' {
		f, err := strconv.ParseFloat(string(b), 64)
		if err != nil {
			return fmt.Errorf("invalid timestamp %s", b)
		}
		sec := int64(f)
		t.Time = time.Unix(sec, int64((f-float64(sec))*1e9)).UTC()
		return nil
	}
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	parsed, err := parseTime(s)
	if err != nil {
		return err
	}
	t.Time = parsed
	return nil
}

var naiveLayouts = []string{
	"2006-01-02T15:04:05.999999999",
	"2006-01-02 15:04:05.999999999",
	"2006-01-02T15:04:05",
	"2006-01-02 15:04:05",
}

func parseTime(s string) (time.Time, error) {
	s = strings.TrimSpace(s)
	if ts, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return ts.UTC(), nil
	}
	// Python's isoformat() with a space separator and offset.
	if ts, err := time.Parse("2006-01-02 15:04:05.999999999Z07:00", s); err == nil {
		return ts.UTC(), nil
	}
	for _, layout := range naiveLayouts {
		if ts, err := time.ParseInLocation(layout, s, time.UTC); err == nil {
			return ts, nil
		}
	}
	return time.Time{}, fmt.Errorf("invalid timestamp %q", s)
}

// validTimestamp rejects zero values and timestamps implausibly far in the
// future (clock-skewed or malicious clients).
func validTimestamp(ts time.Time, now time.Time) bool {
	return !ts.IsZero() && ts.Before(now.Add(maxFutureSkew)) && ts.Year() >= 2000
}
