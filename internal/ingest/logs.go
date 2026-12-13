package ingest

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/privacy"
)

// Application logs (ADR 0025): the parts of a log record beyond the v1
// fields: its id, severity number, template, origin, request link, code
// location and typed attributes.

const (
	maxLogAttributeDepth = 4  // a.b.c.d; deeper objects are kept as JSON text
	maxOriginChars       = 64 // manual, auto.log.<library>, otlp
)

// logCode is where the log was written, when the SDK knows.
type logCode struct {
	File     string `json:"file"`
	Line     int64  `json:"line"`
	Function string `json:"function"`
}

// severityByLevel is the OTel severity number of each stored level: the
// lowest number of its range.
var severityByLevel = map[string]uint8{
	"TRACE": 1, "DEBUG": 5, "INFO": 9, "WARNING": 13, "ERROR": 17, "CRITICAL": 21,
}

// severityNumber is the number the SDK sent when it is a valid OTel severity
// (1-24), else the one of the stored level.
func severityNumber(level string, sent int) uint8 {
	if sent >= 1 && sent <= 24 {
		return uint8(sent)
	}
	return severityByLevel[level]
}

// logID is the id the SDK sent when it is a UUID, else a new UUIDv7 whose
// time is the log's own, so ids sort like the logs they name.
func logID(sent string, ts time.Time) uuid.UUID {
	if id, err := uuid.Parse(strings.TrimSpace(sent)); err == nil && id != uuid.Nil {
		return id
	}
	id := uuid.Must(uuid.NewV7())
	ms := ts.UnixMilli()
	if ms < 0 {
		return id
	}
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], uint64(ms))
	copy(id[:6], b[2:])
	return id
}

func origin(s string) string { return truncate(strings.TrimSpace(s), maxOriginChars) }

func codeLine(n int64) uint32 {
	if n <= 0 || n > math.MaxUint32 {
		return 0
	}
	return uint32(n)
}

// logAttributes flattens a log's attributes into text values, with the
// numeric ones also returned as numbers. Objects become dotted keys up to
// maxLogAttributeDepth levels; deeper objects and arrays are kept as their
// JSON text. At most maxAttributes keys are kept, in key order.
func logAttributes(in map[string]json.RawMessage) (map[string]string, map[string]float64) {
	if len(in) == 0 {
		return nil, nil
	}
	text := make(map[string]string, min(len(in), maxAttributes))
	var nums map[string]float64
	var walk func(prefix string, m map[string]json.RawMessage, depth int)
	walk = func(prefix string, m map[string]json.RawMessage, depth int) {
		for _, k := range slices.Sorted(maps.Keys(m)) {
			if len(text) >= maxAttributes {
				return
			}
			name := strings.TrimSpace(k)
			if name == "" {
				continue
			}
			key := truncate(prefix+name, maxAttributeKeyChars)
			raw := bytes.TrimSpace(m[k])
			switch firstNonSpace(raw) {
			case '{':
				var child map[string]json.RawMessage
				if depth < maxLogAttributeDepth && json.Unmarshal(raw, &child) == nil {
					walk(key+".", child, depth+1)
					continue
				}
				text[key] = truncate(compactRaw(raw), maxAttributeValueChars)
			case '[':
				text[key] = truncate(compactRaw(raw), maxAttributeValueChars)
			default:
				text[key] = truncate(rawToString(raw), maxAttributeValueChars)
				if f, ok := jsonNumber(raw); ok {
					if nums == nil {
						nums = map[string]float64{}
					}
					nums[key] = f
				}
			}
		}
	}
	walk("", in, 1)
	return text, nums
}

func compactRaw(raw []byte) string {
	var b bytes.Buffer
	if json.Compact(&b, raw) != nil {
		return string(raw)
	}
	return b.String()
}

// jsonNumber reports the value of a JSON number literal that is finite.
func jsonNumber(raw []byte) (float64, bool) {
	if len(raw) == 0 || (raw[0] != '-' && (raw[0] < '0' || raw[0] > '9')) {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(raw), 64)
	if err != nil || math.IsInf(f, 0) || math.IsNaN(f) {
		return 0, false
	}
	return f, true
}

// redactLogAttributes masks attribute values the way request bodies are
// masked: a key that matches a body-field pattern loses its value (and its
// number), any other value is masked as free text (token=abc).
func redactLogAttributes(r *privacy.Redactor, text map[string]string, nums map[string]float64) bool {
	masked := false
	for k, v := range text {
		if v == privacy.Redacted {
			continue
		}
		if r.BodyField(k) {
			text[k] = privacy.Redacted
			delete(nums, k)
			masked = true
			continue
		}
		if t := r.Text(v); t != v {
			text[k] = t
			delete(nums, k)
			masked = true
		}
	}
	return masked
}
