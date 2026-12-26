package query

import "github.com/apilens/apilens/internal/ingest/fingerprint"

// Exception grouping. An exception log groups by its fingerprint: the
// exception type plus the normalised top in-app frame of its stack trace,
// so the same failure groups together whatever ids its message carries.
// Without an in-app frame the message stands in, with uuids, hex and digit
// runs replaced. Two different exception types never share a group.
//
// The fingerprint is computed at read time from the stored row, so rows
// written before it existed group the same way. The SQL below reads the
// api_logs columns message, attributes and payload. Regexes are RE2 inside
// SQL string literals, where \n is a newline and \\b a word boundary.

// The grouping SQL lives in internal/ingest/fingerprint, next to its Go twin that
// ingest runs; the read-time grouping here and the stored Fingerprints agree.
var (
	exceptionTypeSQL  = fingerprint.TypeSQL
	exceptionFrameSQL = fingerprint.FrameSQL
	exceptionKeySQL   = fingerprint.KeySQL
)

// exceptionRowsSQL selects the api_logs rows matching where with their
// exception type (exc_type), top in-app frame (exc_frame) and fingerprint
// key (exc_key) next to the columns listed in cols; group on
// (exc_type, exc_key) to group by fingerprint.
func exceptionRowsSQL(cols []string, where string) string {
	return fingerprint.RowsSQL(cols, where)
}

// exceptionFingerprintSQL is the fingerprint of a group, as 16 hex digits.
const exceptionFingerprintSQL = "lower(leftPad(hex(cityHash64(exc_type, exc_key)), 16, '0'))"

// exceptionLabel splits the latest message of a group into its type and
// message, the group's type winning over the one the message names.
func exceptionLabel(typ, msg string) (string, string) {
	t, m := splitException(msg)
	if typ == "" {
		typ = t
	}
	return typ, m
}
