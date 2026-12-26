package ingest

import (
	"math"
	"net"
	"sort"
	"strings"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// Dependencies (ADR 0012). A dependency is something a request calls: a
// database, another HTTP service, a queue. It is named by (kind, system,
// target, operation), and that name reaches ingest two ways:
//
//   - on a request record, as the request's dependency summary (deps[]): the
//     SDK counts every call the request made, per dependency. Request records
//     are never sampled, so these are the exact numbers;
//   - on a span, as attributes (db.system, http.url, ...): one call, kept
//     only when the request's detail was sampled or held.
//
// Both go through the same normalisation here, so the per-endpoint numbers
// and the example spans behind them name a dependency the same way whatever
// SDK, framework or OpenTelemetry semantic-convention version reported it.

const (
	depDB    = "db"
	depHTTP  = "http"
	depCache = "cache"
	depQueue = "queue"
	depOther = "other"

	// maxDepGroups caps a request's summary. An SDK sends at most this many
	// groups; a summary with more is folded (see normalizeDeps) rather than
	// rejected, so the request's total dependency time stays exact.
	maxDepGroups = 50
	// depFoldKeep is how many of the largest groups survive a fold; the rest
	// become one "other" group per kind (at most five kinds).
	depFoldKeep = maxDepGroups - 5

	maxDepSystemChars    = 64
	maxDepTargetChars    = 255
	maxDepOperationChars = 32

	// FieldDeps is the truncated-field label of a request whose dependency
	// summary had more than maxDepGroups groups.
	FieldDeps = "deps"
)

// depRecord is one group of a request record's deps[].
type depRecord struct {
	Kind      string  `json:"kind"`
	System    string  `json:"system"`
	Target    string  `json:"target"`
	Operation string  `json:"operation"`
	Calls     int64   `json:"calls"`
	TotalMs   float64 `json:"total_ms"`
	MaxMs     float64 `json:"max_ms"`
	Errors    int64   `json:"errors"`
}

// depSystemAliases maps the names drivers, frameworks and the two
// generations of OpenTelemetry semantic conventions use onto one name per
// system.
var depSystemAliases = map[string]string{
	"postgres":             "postgresql",
	"pg":                   "postgresql",
	"psycopg":              "postgresql",
	"psycopg2":             "postgresql",
	"asyncpg":              "postgresql",
	"mysql2":               "mysql",
	"pymysql":              "mysql",
	"mongo":                "mongodb",
	"sqlserver":            "mssql",
	"microsoft.sql_server": "mssql",
	"oracle.db":            "oracle",
	"aws.dynamodb":         "dynamodb",
	"sqlite3":              "sqlite",
	"https":                "http",
}

var httpMethods = map[string]bool{
	"GET": true, "HEAD": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true,
	"OPTIONS": true, "TRACE": true, "CONNECT": true, "QUERY": true,
}

func depKind(s string) string {
	switch k := strings.ToLower(strings.TrimSpace(s)); k {
	case depDB, depHTTP, depCache, depQueue:
		return k
	}
	return depOther
}

// depSystem is the lower-case system name: an alias resolved, any character
// outside [a-z0-9._-] replaced, "unknown" when empty. An HTTP dependency's
// system is always "http".
func depSystem(kind, s string) string {
	if kind == depHTTP {
		return "http"
	}
	s = strings.ToLower(strings.TrimSpace(s))
	if alias, ok := depSystemAliases[s]; ok {
		return alias
	}
	if s == "" {
		return "unknown"
	}
	s = strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-' {
			return r
		}
		return '_'
	}, s)
	return truncate(s, maxDepSystemChars)
}

// depTarget is which instance of the system is called. For HTTP it is the
// remote host alone: lower-case, no scheme, credentials, path or query, and
// no default port, so one service is one target however its URL was written.
// For everything else it is the name as sent (database names are
// case-sensitive), without control characters.
func depTarget(kind, s string) string {
	s = strings.TrimSpace(s)
	if kind == depHTTP {
		return truncate(httpHost(s), maxDepTargetChars)
	}
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
	return truncate(s, maxDepTargetChars)
}

// httpHost reduces a URL or host[:port] to host[:port].
func httpHost(s string) string {
	scheme := ""
	if i := strings.Index(s, "://"); i >= 0 {
		scheme, s = strings.ToLower(s[:i]), s[i+3:]
	}
	if i := strings.IndexAny(s, "/?#"); i >= 0 {
		s = s[:i]
	}
	if i := strings.LastIndex(s, "@"); i >= 0 {
		s = s[i+1:]
	}
	s = strings.ToLower(s)
	host, port, err := net.SplitHostPort(s)
	if err != nil {
		return strings.TrimSuffix(s, ".")
	}
	host = strings.TrimSuffix(host, ".")
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port == "" || port == "80" && scheme != "https" || port == "443" && scheme != "http" {
		return host
	}
	return host + ":" + port
}

// depOperation is the verb in upper case: an HTTP method, or the first word
// of whatever a database or queue calls its operation ("SELECT", "FIND",
// "PUBLISH"). Anything that is not a plain word is "OTHER", so a statement
// sent by mistake never becomes a group of its own.
func depOperation(kind, s string) string {
	s = strings.ToUpper(strings.TrimSpace(s))
	if s == "" {
		return ""
	}
	if kind == depHTTP {
		if httpMethods[s] {
			return s
		}
		return "OTHER"
	}
	if i := strings.IndexAny(s, " \t\r\n("); i >= 0 {
		s = s[:i]
	}
	if s == "" || len(s) > maxDepOperationChars {
		return "OTHER"
	}
	for _, r := range s {
		if (r < 'A' || r > 'Z') && r != '_' {
			return "OTHER"
		}
	}
	return s
}

// normalizeDeps turns a request record's deps[] into its stored summary:
// every group normalised, groups that normalise to the same dependency
// merged, and groups without calls dropped. folded reports that there were
// more than maxDepGroups: the largest by time are kept and the rest merged
// into one "other" group per kind, so the totals per kind stay exact.
func normalizeDeps(recs []depRecord) (deps []pipeline.Dependency, folded bool) {
	if len(recs) == 0 {
		return nil, false
	}
	type key struct{ kind, system, target, operation string }
	index := make(map[key]int, len(recs))
	for _, rec := range recs {
		if rec.Calls <= 0 {
			continue
		}
		kind := depKind(rec.Kind)
		k := key{kind, depSystem(kind, rec.System), depTarget(kind, rec.Target), depOperation(kind, rec.Operation)}
		// An SDK that folded its own summary sends the rest of a kind as
		// (kind, "other", "", ""). Keep that name for HTTP too, so a fold
		// reads the same whether the SDK or ingest did it.
		if kind == depHTTP && k.target == "" && k.operation == "" && strings.EqualFold(strings.TrimSpace(rec.System), depOther) {
			k.system = depOther
		}
		calls := uint32(min(rec.Calls, math.MaxUint32))
		d := pipeline.Dependency{
			Kind: k.kind, System: k.system, Target: k.target, Operation: k.operation,
			Calls:   calls,
			TotalMs: finiteNonNegative(rec.TotalMs),
			Errors:  uint32(min(max(rec.Errors, 0), int64(calls))),
		}
		d.MaxMs = min(finiteNonNegative(rec.MaxMs), d.TotalMs)
		if i, ok := index[k]; ok {
			deps[i] = mergeDep(deps[i], d)
			continue
		}
		index[k] = len(deps)
		deps = append(deps, d)
	}
	if len(deps) <= maxDepGroups {
		return deps, false
	}
	sort.SliceStable(deps, func(i, j int) bool { return deps[i].TotalMs > deps[j].TotalMs })
	rest := map[string]int{}
	kept := deps[:depFoldKeep:depFoldKeep]
	for _, d := range deps[depFoldKeep:] {
		d.System, d.Target, d.Operation = depOther, "", ""
		if i, ok := rest[d.Kind]; ok {
			kept[i] = mergeDep(kept[i], d)
			continue
		}
		rest[d.Kind] = len(kept)
		kept = append(kept, d)
	}
	return kept, true
}

func mergeDep(a, b pipeline.Dependency) pipeline.Dependency {
	a.Calls = uint32(min(uint64(a.Calls)+uint64(b.Calls), math.MaxUint32))
	a.Errors = uint32(min(uint64(a.Errors)+uint64(b.Errors), math.MaxUint32))
	a.TotalMs += b.TotalMs
	a.MaxMs = max(a.MaxMs, b.MaxMs)
	return a
}

func finiteNonNegative(f float64) float64 {
	if math.IsInf(f, 0) {
		return 0
	}
	return nonNegative(f)
}

// spanDependency names the dependency a span calls from its kind and
// attributes, or returns an empty kind for a span that is not a dependency
// call. kind is the stored span kind: "db" and "http" from the SDKs,
// "client", "producer" and "consumer" from OpenTelemetry. It reads both
// generations of the semantic conventions (db.system and db.system.name,
// http.method and http.request.method, ...). GenAI spans are not
// dependencies here, as in every SDK (testdata/deps_golden.json).
func spanDependency(kind string, attrs map[string]string, name string) (kindOut, system, target, operation string) {
	if _, genai := attrs["gen_ai.system"]; genai {
		return "", "", "", ""
	}
	if _, genai := attrs["gen_ai.provider.name"]; genai {
		return "", "", "", ""
	}
	dbSystem := firstNonEmpty(attrs["db.system.name"], attrs["db.system"])
	switch {
	case kind == depDB || dbSystem != "" && kind != "server":
		op := firstNonEmpty(attrs["db.operation.name"], attrs["db.operation"], attrs["db.query.text"], attrs["db.statement"])
		tgt := firstNonEmpty(attrs["db.namespace"], attrs["db.name"], hostPort(attrs))
		return depDB, depSystem(depDB, dbSystem), depTarget(depDB, tgt), depOperation(depDB, op)
	case kind == "producer" || kind == "consumer":
		sys := attrs["messaging.system"]
		if sys == "" {
			return "", "", "", ""
		}
		op := firstNonEmpty(attrs["messaging.operation.type"], attrs["messaging.operation.name"], attrs["messaging.operation"])
		tgt := firstNonEmpty(attrs["messaging.destination.name"], attrs["messaging.destination"])
		return depQueue, depSystem(depQueue, sys), depTarget(depQueue, tgt), depOperation(depQueue, op)
	case kind == depHTTP || kind == "client":
		method := firstNonEmpty(attrs["http.request.method"], attrs["http.method"])
		url := firstNonEmpty(attrs["url.full"], attrs["http.url"])
		if kind == "client" && method == "" && url == "" {
			return "", "", "", "" // an RPC or other client span, not HTTP
		}
		if method == "" {
			method, _, _ = strings.Cut(strings.TrimSpace(name), " ")
		}
		tgt := firstNonEmpty(hostPort(attrs), attrs["http.host"], url)
		return depHTTP, "http", depTarget(depHTTP, tgt), depOperation(depHTTP, method)
	}
	return "", "", "", ""
}

// hostPort is the remote address a span names, with its port when given.
func hostPort(attrs map[string]string) string {
	host := firstNonEmpty(attrs["server.address"], attrs["net.peer.name"])
	if host == "" {
		return ""
	}
	if port := firstNonEmpty(attrs["server.port"], attrs["net.peer.port"]); port != "" {
		return net.JoinHostPort(host, port)
	}
	return host
}

// spanAttribution is a span's attribution value: "request", "job" or "".
func spanAttribution(s string) string {
	switch a := strings.ToLower(strings.TrimSpace(s)); a {
	case "request", "job":
		return a
	}
	return ""
}
