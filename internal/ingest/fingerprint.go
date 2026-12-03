package ingest

import (
	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/pipeline"
)

// stampFingerprints sets the Fingerprint of every exception log in rows, from
// the message and stack trace as they are stored (after redaction), so the
// Issue an exception joins never depends on a value that was masked.
func stampFingerprints(rows []pipeline.LogRow) {
	for i := range rows {
		r := &rows[i]
		if r.LoggerName != exceptionLogger || (r.Level != "ERROR" && r.Level != "CRITICAL") {
			continue
		}
		r.Fingerprint = fingerprint.OfLog(r.Message, r.Payload, r.Attributes["exception.type"])
		r.FingerprintVersion = fingerprint.Version
	}
}
