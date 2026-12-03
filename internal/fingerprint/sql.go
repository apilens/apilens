package fingerprint

import (
	"strconv"
	"strings"
)

// The same grouping as ClickHouse SQL, for rows written before Fingerprints
// were stored at ingest (the backfill) and for read-time grouping on the
// endpoint Errors tab. The SQL reads the api_logs columns message, attributes
// and payload. Regexes are RE2 inside SQL string literals, where \n is a
// newline and \\b a word boundary. Go and SQL must agree: the integration
// tests compare them on the same rows.

// Frames of libraries, the runtime and the SDK itself, which are never the top
// in-app frame.
const (
	PythonLibraryFrame = `(site-packages|dist-packages|/lib/python[0-9.]*/|^<frozen |^<string>)`
	NodeLibraryFrame   = `(node_modules|^node:|^internal/|^<anonymous>$|^native$)`
	JavaLibraryFrame   = `^(java|javax|jakarta|jdk|sun|com[.]sun|kotlin|kotlinx|scala|groovy|org[.]springframework|` +
		`org[.]apache|org[.]eclipse|org[.]hibernate|org[.]glassfish|org[.]junit|io[.]netty|io[.]undertow|io[.]micrometer|` +
		`reactor|com[.]fasterxml|com[.]zaxxer|net[.]bytebuddy|ai[.]apilens)[.]`
)

// NormaliseSQL replaces the ids of a text: uuids, 0x and long hex runs, and
// digit runs, so "order 123 not found" and "order 9 not found" read the same.
//
// Each pattern starts a line of its own: clickhouse-go treats any line
// matching {.+:.+} as named {name:Type} parameters and then refuses the
// query's positional ? arguments ("unsupported query parameter type"). The
// uuid pattern's {8}…{12} next to a ':' elsewhere on its line (the frame
// SQL's tail runs into KeySQL's 'frame:') tripped that check.
func NormaliseSQL(expr string) string {
	for _, r := range [][2]string{
		{`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`, `<uuid>`},
		{`\\b0[xX][0-9a-fA-F]+\\b`, `<hex>`},
		{`\\b[0-9a-fA-F]*([0-9][a-fA-F]|[a-fA-F][0-9])[0-9a-fA-F]*\\b`, `<hex>`},
		{`[0-9]+`, `<n>`},
	} {
		expr = "replaceRegexpAll(" + expr + ",\n'" + r[0] + "', '" + r[1] + "')"
	}
	return expr
}

// TypeSQL is the exception class of a row: the exception.type attribute the
// SDKs set, else the class name before the first colon of the
// "<type>: <message>" message.
const TypeSQL = `if(attributes['exception.type'] != '', attributes['exception.type'],
	extract(message, '^[ ]*([A-Za-z0-9_.$]+):'))`

// FrameSQL is the normalised top in-app frame of a row's stack trace, empty
// when it has none (see Frame).
var FrameSQL = NormaliseSQL(`multiIf(
	notEmpty(arrayFilter(f -> NOT match(f[1], '` + PythonLibraryFrame + `'),
		extractAllGroupsVertical(payload, 'File "([^"]+)", line [0-9]+, in ([^ \n]+)')) AS py),
	concat(py[-1][1], ':', py[-1][2]),
	notEmpty(arrayFilter(f -> NOT match(f, '` + JavaLibraryFrame + `'),
		extractAll(payload, '\n[ \t]*at (?:[^ \t\n(/]*/)*([^ \t\n(/]+)[(]')) AS jv),
	jv[1],
	notEmpty(arrayFilter(f -> NOT match(f[2], '` + NodeLibraryFrame + `'),
		extractAllGroupsVertical(payload, '\n[ \t]*at (?:async )?(?:new )?(?:([^ \t\n()]+) [(])?([^ \t\n()]+?):[0-9]+:[0-9]+[)]?')) AS js),
	concat(js[1][2], ':', js[1][1]),
	'')`)

// KeySQL is the part of the fingerprint after the type: the top in-app frame,
// else the normalised message. It reads the exc_frame column of RowsSQL.
var KeySQL = "if(exc_frame != '', concat('frame:', exc_frame), concat('message:', " +
	NormaliseSQL("message") + "))"

// RowsSQL selects the api_logs rows matching where with their exception type
// (exc_type), top in-app frame (exc_frame) and fingerprint key (exc_key) next
// to the columns listed in cols; group on (exc_type, exc_key) to group by
// fingerprint.
func RowsSQL(cols []string, where string) string {
	return "SELECT " + strings.Join(cols, ", ") + ", " + TypeSQL + " AS exc_type, " +
		FrameSQL + " AS exc_frame, " + KeySQL + " AS exc_key FROM api_logs WHERE " + where
}

// StampSQL is the stored Fingerprint of an api_logs row computed from its own
// columns: the 16 hex digits Exception computes. The backfill writes it to rows
// that were stored before Fingerprints existed.
var StampSQL = "lower(substring(hex(SHA256(concat('v" + strconv.Itoa(Version) + "|', " + TypeSQL + ", '|', if(" + FrameSQL +
	" != '', concat('frame:', " + FrameSQL + "), concat('message:', " + NormaliseSQL("message") + "))))), 1, 16))"

// ResponseMessageSQL is ResponseMessage over the response_payload column of
// api_requests.
const ResponseMessageSQL = `if(isValidJSON(response_payload) AND JSONType(response_payload) = 'Object',
	arrayFirst(m -> m != '', [JSONExtractString(response_payload, 'message'), JSONExtractString(response_payload, 'error', 'message'),
		JSONExtractString(response_payload, 'error'), JSONExtractString(response_payload, 'detail'),
		JSONExtractString(response_payload, 'title'), JSONExtractString(response_payload, 'errors', 1, 'message')]),
	substringUTF8(extract(response_payload, '^ *([^\\r\\n]*)'), 1, 200))`

// NormaliseMessageSQL is NormalizeMessage over a SQL expression. Each pattern
// starts a line of its own, like NormaliseSQL's.
func NormaliseMessageSQL(expr string) string {
	expr = "replaceRegexpAll(" + expr + ",\n'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\\\.[A-Za-z]{2,}', '<email>')"
	expr = "replaceRegexpAll(" + expr + ",\n'\"[^\"]*\"|\\'[^\\']*\\'', '<value>')"
	return NormaliseSQL(expr)
}

// ResponseStampSQL is the stored Fingerprint of an api_requests row computed
// from its own columns: the 16 hex digits Response computes. The backfill
// writes it to error responses stored before Fingerprints were stamped.
var ResponseStampSQL = "lower(substring(hex(SHA256(concat('v" + strconv.Itoa(Version) + "|response|', toString(status_code), '|', " +
	NormaliseMessageSQL(ResponseMessageSQL) + "))), 1, 16))"
