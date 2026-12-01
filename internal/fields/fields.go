// Package fields extracts the searchable fields of a request: its URL query
// parameters (query.<name>) and the fields of its JSON or form bodies
// (body.<path> for the request, response.<path> for the response). Nothing
// about an API's shape is configured: the paths come from each request, so
// every client's API is searchable as it is.
//
// Paths are normalised so one endpoint ends up with a bounded set of them:
// array positions collapse to [] (items[].sku), and object keys that are ids
// (digits, uuids, long hex) become {id} (users.{id}.name), as route
// templates do for paths. A request contributes at most MaxFields fields,
// MaxDepth levels deep, from the first MaxParse bytes of each body; values
// longer than MaxValue are left out. Bodies are read after redaction, so a
// redacted value is stored as the SDK's placeholder, never the original.
package fields

import (
	"bytes"
	"encoding/json"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Limits of one request's fields.
const (
	MaxFields = 200
	MaxDepth  = 10
	MaxValue  = 256
	MaxKey    = 256
	MaxParse  = 64 << 10
)

// Field namespaces: the prefix of every key.
const (
	Query    = "query"
	Body     = "body"
	Response = "response"
)

// Fields are the extracted fields of one request, as api_requests stores
// them: Keys and Values aligned (a key repeats for each value of an array),
// Pairs "<key>=<value>" without repeats, and the numeric fields again in
// NumberKeys and NumberValues.
type Fields struct {
	Keys, Values, Pairs []string
	NumberKeys          []string
	NumberValues        []float64
	seen                map[string]struct{}
}

// Request extracts the fields of a request from its raw path (with its
// query string), its request and response bodies and their headers (the
// JSON object the SDKs send).
func Request(rawPath, requestBody, requestHeaders, responseBody, responseHeaders string) Fields {
	f := Fields{}
	if _, q, ok := strings.Cut(rawPath, "?"); ok {
		f.addForm(Query, q)
	}
	f.addBody(Body, requestBody, requestHeaders)
	f.addBody(Response, responseBody, responseHeaders)
	return f
}

// Empty reports whether nothing was extracted.
func (f *Fields) Empty() bool { return len(f.Keys) == 0 }

func (f *Fields) full() bool { return len(f.Pairs) >= MaxFields }

// add records one value of key.
func (f *Fields) add(key, value string) {
	if f.full() || key == "" || len(key) > MaxKey || len(value) > MaxValue {
		return
	}
	pair := key + "=" + value
	if f.seen == nil {
		f.seen = map[string]struct{}{}
	}
	if _, dup := f.seen[pair]; dup {
		return
	}
	f.seen[pair] = struct{}{}
	f.Keys = append(f.Keys, key)
	f.Values = append(f.Values, value)
	f.Pairs = append(f.Pairs, pair)
	if n, ok := number(value); ok {
		f.NumberKeys = append(f.NumberKeys, key)
		f.NumberValues = append(f.NumberValues, n)
	}
}

// number reads a value as a finite number.
func number(s string) (float64, bool) {
	if s == "" || len(s) > 32 {
		return 0, false
	}
	n, err := strconv.ParseFloat(s, 64)
	if err != nil || n != n || n > 1e300 || n < -1e300 {
		return 0, false
	}
	return n, true
}

// addForm adds the parameters of a query string or form body.
func (f *Fields) addForm(ns, s string) {
	vals, err := url.ParseQuery(s)
	if err != nil && len(vals) == 0 {
		return
	}
	// Sorted, so which fields a request over MaxFields keeps never varies.
	for _, name := range slices.Sorted(maps.Keys(vals)) {
		key := segment(name)
		if key == "" {
			continue
		}
		for _, v := range vals[name] {
			f.add(ns+"."+key, v)
		}
	}
}

// addBody adds the fields of a JSON or form body; any other body (text,
// XML, binary) adds none.
func (f *Fields) addBody(ns, body, headers string) {
	b := strings.TrimSpace(body)
	if b == "" {
		return
	}
	if len(b) > MaxParse {
		b = b[:MaxParse]
	}
	switch {
	case b[0] == '{' || b[0] == '[':
		if v, ok := decode(b); ok {
			f.walk(ns, v, 0)
		}
	case isForm(headers, b):
		f.addForm(ns, b)
	}
}

// isForm reports whether a body is form encoded: its content type says so,
// or it reads as name=value pairs.
func isForm(headers, body string) bool {
	if strings.Contains(strings.ToLower(headers), "application/x-www-form-urlencoded") {
		return true
	}
	return formLike.MatchString(body)
}

var formLike = regexp.MustCompile(`^[A-Za-z0-9_.\-\[\]%]+=[^\s]*(&[A-Za-z0-9_.\-\[\]%]+=[^\s]*)*$`)

// decode parses JSON with numbers kept as written. A body cut at MaxParse
// does not parse and adds no fields.
func decode(s string) (any, bool) {
	d := json.NewDecoder(strings.NewReader(s))
	d.UseNumber()
	var v any
	if err := d.Decode(&v); err != nil {
		return nil, false
	}
	return v, true
}

// walk adds the leaves of a decoded JSON value under path.
func (f *Fields) walk(path string, v any, depth int) {
	if f.full() {
		return
	}
	switch t := v.(type) {
	case map[string]any:
		if depth >= MaxDepth {
			return
		}
		for _, k := range slices.Sorted(maps.Keys(t)) {
			seg := segment(k)
			if seg == "" {
				continue
			}
			f.walk(path+"."+seg, t[k], depth+1)
		}
	case []any:
		if depth >= MaxDepth {
			return
		}
		for _, child := range t {
			f.walk(path+"[]", child, depth+1)
		}
	case string:
		// JSON sent as a string (a queue message, a webhook payload): its fields, once.
		if s := strings.TrimSpace(t); depth < MaxDepth && len(s) > 1 && (s[0] == '{' || s[0] == '[') {
			if inner, ok := decode(s); ok {
				f.walk(path, inner, depth+1)
				return
			}
		}
		f.add(path, t)
	case json.Number:
		f.add(path, t.String())
	case bool:
		f.add(path, strconv.FormatBool(t))
	case nil:
		f.add(path, "null")
	}
}

var (
	digits = regexp.MustCompile(`^[0-9]+$`)
	uuidRE = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	hexRun = regexp.MustCompile(`^[0-9a-fA-F]{16,}$`)
)

// segment is one key of a path as stored: ids become {id}; the characters
// the filter syntax and the pairs rely on (: = and whitespace) become _.
func segment(k string) string {
	k = strings.TrimSpace(k)
	if k == "" {
		return ""
	}
	if digits.MatchString(k) || uuidRE.MatchString(k) || (hexRun.MatchString(k) && strings.ContainsAny(k, "0123456789")) {
		return "{id}"
	}
	var b bytes.Buffer
	for _, r := range k {
		switch {
		case r == ':' || r == '=' || r == ' ' || r == '\t' || r == '\n' || r == '\r':
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}
