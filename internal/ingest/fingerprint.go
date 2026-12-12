package ingest

import (
	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/stacktrace"
)

// sourceMapsAttr is set by the TypeScript SDK when Node mapped the stack itself.
const sourceMapsAttr = "exception.source_maps"

// stampFingerprints sets the Fingerprint of every exception log in rows, from
// the message and stack trace as they are stored (after redaction), so the
// Issue an exception joins never depends on a value that was masked. It also
// parses the stack into frames, stored beside the raw text (ADR 0021).
func stampFingerprints(rows []pipeline.LogRow) {
	for i := range rows {
		r := &rows[i]
		if r.LoggerName != exceptionLogger || (r.Level != "ERROR" && r.Level != "CRITICAL") {
			continue
		}
		r.Fingerprint = fingerprint.OfLog(r.Message, r.Payload, r.Attributes["exception.type"])
		r.FingerprintVersion = fingerprint.Version
		stack := stacktrace.Parse(r.Payload)
		if r.Attributes[sourceMapsAttr] == "enabled" {
			stack.MarkRuntimeMapped()
		}
		r.Frames = stack.JSON()
	}
}

// stampResponseFingerprints sets the Fingerprint of every error response in
// rows, from the response body as it is stored (after redaction).
func stampResponseFingerprints(rows []pipeline.RequestRow) {
	for i := range rows {
		r := &rows[i]
		if r.StatusCode < 400 {
			continue
		}
		r.Fingerprint = fingerprint.Response(r.StatusCode, r.ResponsePayload)
		r.FingerprintVersion = fingerprint.Version
	}
}
