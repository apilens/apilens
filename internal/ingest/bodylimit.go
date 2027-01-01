package ingest

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"google.golang.org/protobuf/encoding/protowire"
)

// Compression-expansion guards. A body is capped at ingest.max_body_bytes
// once decompressed, but a ~20 KB gzip of `[{},{},...]` still inflates to
// that cap, and decoding millions of tiny elements into Go values costs far
// more memory than the body. So the records of a batch are counted while
// they are decoded and the decode stops past the cap, every JSON body is
// held to ingest.max_json_objects objects before it is decoded, an OTLP
// protobuf export is counted on the wire before it is unmarshalled, and
// ingest.max_concurrent_bodies bounds how many calls decode at once.

// errTooManyRecords stops a batch decode past ingest.max_records_per_request.
var errTooManyRecords = errors.New("too many records")

// skipJSON skips a JSON value without keeping it.
type skipJSON struct{}

func (*skipJSON) UnmarshalJSON([]byte) error { return nil }

// decodeRecords returns the elements of the field array of a batch body,
// {"<field>": [record, ...]}, raw, one at a time, and errTooManyRecords as
// soon as there are more than limit. The field name matches without regard
// to case, as encoding/json matches struct fields; a null body or field has
// no records, and other members are skipped.
func decodeRecords(body []byte, field string, limit int) ([]json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	tok, err := dec.Token()
	if err != nil || tok == nil {
		return nil, err
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return nil, fmt.Errorf("the body must be an object with a %q array", field)
	}
	var recs []json.RawMessage
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return nil, err
		}
		if key, _ := tok.(string); !strings.EqualFold(key, field) {
			if err := dec.Decode(&skipJSON{}); err != nil {
				return nil, err
			}
			continue
		}
		if recs, err = decodeArray(dec, field, limit); err != nil {
			return nil, err
		}
	}
	_, err = dec.Token() // the closing brace
	return recs, err
}

func decodeArray(dec *json.Decoder, field string, limit int) ([]json.RawMessage, error) {
	tok, err := dec.Token()
	if err != nil || tok == nil {
		return nil, err
	}
	if d, ok := tok.(json.Delim); !ok || d != '[' {
		return nil, fmt.Errorf("%q must be an array", field)
	}
	var out []json.RawMessage
	for dec.More() {
		if len(out) == limit {
			return nil, errTooManyRecords
		}
		var m json.RawMessage
		if err := dec.Decode(&m); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	_, err = dec.Token() // the closing bracket
	return out, err
}

// jsonObjectsOver reports whether body holds more than limit JSON objects.
// It is a byte scan, no decode: braces inside strings do not count.
func jsonObjectsOver(body []byte, limit int) bool {
	n, inString, escaped := 0, false, false
	for _, c := range body {
		switch {
		case escaped:
			escaped = false
		case inString:
			switch c {
			case '\\':
				escaped = true
			case '"':
				inString = false
			}
		case c == '"':
			inString = true
		case c == '{':
			if n++; n > limit {
				return true
			}
		}
	}
	return false
}

// errTooManyObjects answers a JSON body over ingest.max_json_objects.
func (e *Edge) errTooManyObjects() *apiError {
	return &apiError{status: http.StatusRequestEntityTooLarge, Code: "payload_too_large",
		Detail: fmt.Sprintf("body holds more than %d JSON objects", e.cfg.MaxJSONObjects)}
}

// checkJSONObjects holds a JSON body to ingest.max_json_objects (0: no cap).
func (e *Edge) checkJSONObjects(body []byte) *apiError {
	if e.cfg.MaxJSONObjects > 0 && jsonObjectsOver(body, e.cfg.MaxJSONObjects) {
		return e.errTooManyObjects()
	}
	return nil
}

// otlpWireOver reports whether an OTLP export request in protobuf holds
// more than limit records (spans or log records) or more than limit
// resource and scope groups, reading only the wire format. Both signals
// share one shape: field 1 of the request is the resource groups, field 2
// of a resource group the scope groups and field 2 of a scope group the
// records. A body that does not parse is left to proto.Unmarshal to refuse.
func otlpWireOver(body []byte, limit int) bool {
	groups, records := 0, 0
	// each calls f with the payload of every length-delimited field num of
	// msg; false stops the walk.
	var each func(msg []byte, num protowire.Number, f func([]byte) bool) bool
	each = func(msg []byte, num protowire.Number, f func([]byte) bool) bool {
		for len(msg) > 0 {
			n, typ, l := protowire.ConsumeTag(msg)
			if l < 0 {
				return true
			}
			msg = msg[l:]
			if n == num && typ == protowire.BytesType {
				v, l := protowire.ConsumeBytes(msg)
				if l < 0 {
					return true
				}
				msg = msg[l:]
				if !f(v) {
					return false
				}
				continue
			}
			if l = protowire.ConsumeFieldValue(n, typ, msg); l < 0 {
				return true
			}
			msg = msg[l:]
		}
		return true
	}
	each(body, 1, func(resource []byte) bool {
		groups++
		return groups <= limit && each(resource, 2, func(scope []byte) bool {
			groups++
			return groups <= limit && each(scope, 2, func([]byte) bool {
				records++
				return records <= limit
			})
		})
	})
	return groups > limit || records > limit
}

// limitBodies wraps a handler that reads a body with the
// ingest.max_concurrent_bodies semaphore: when every slot is taken the call
// gets 503 with Retry-After at once instead of queueing its body in memory.
func (e *Edge) limitBodies(signal string, h http.HandlerFunc) http.HandlerFunc {
	if e.bodies == nil {
		return h
	}
	return func(w http.ResponseWriter, r *http.Request) {
		select {
		case e.bodies <- struct{}{}:
			defer func() { <-e.bodies }()
			h(w, r)
		default:
			e.busy.Inc()
			aerr := errUnavailable("Ingest is busy, retry later")
			if strings.HasPrefix(r.URL.Path, "/otlp/") {
				e.otlpFail(w, otlpCodec{json: mediaType(r) == contentJSON}, signal, aerr)
				return
			}
			if signal == signalRum || signal == signalRumReplay {
				allowRumOrigin(w, r)
			}
			e.fail(w, signal, aerr)
		}
	}
}
