package ingest

import (
	"regexp"
	"strings"

	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// secretPattern matches the values the edge always redacts in log bodies and
// exception logs, whatever the privacy policy: emails and API keys, including
// Stripe, AWS, Google, GitHub and Slack keys and JWTs.
var secretPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`)

// jsonEscape is a JSON escape whose letters would otherwise glue onto a key
// (`done\nsk-...`): the secret scan treats it as a boundary.
var jsonEscape = regexp.MustCompile(`\\(?:[nrtbf]|u[0-9A-Fa-f]{4})`)

// redactSecrets replaces emails and keys in s with [redacted]. A JSON escape
// counts as a word boundary: the pattern runs on a view of s with each escape
// blanked to spaces (same length), and the matches are replaced in s.
func redactSecrets(s string) string {
	view := s
	if strings.IndexByte(s, '\\') >= 0 {
		b := []byte(s)
		for _, loc := range jsonEscape.FindAllStringIndex(s, -1) {
			for i := loc[0]; i < loc[1]; i++ {
				b[i] = ' '
			}
		}
		view = string(b)
	}
	locs := secretPattern.FindAllStringIndex(view, -1)
	if len(locs) == 0 {
		return s
	}
	var out strings.Builder
	last := 0
	for _, loc := range locs {
		out.WriteString(s[last:loc[0]])
		out.WriteString(privacy.Redacted)
		last = loc[1]
	}
	out.WriteString(s[last:])
	return out.String()
}

// redactLogBody replaces the emails and API keys of a log body with
// [redacted] (before the body is capped so a cut cannot hide a key) and
// reports whether it did.
func redactLogBody(row *pipeline.LogRow) bool {
	m := redactSecrets(row.Message)
	if m == row.Message {
		return false
	}
	row.Message = m
	return true
}

// redactExceptionLog redacts emails and keys in a derived exception log's
// message, stack trace and attributes.
func redactExceptionLog(l *pipeline.LogRow) {
	l.Message, l.Payload = redactSecrets(l.Message), redactSecrets(l.Payload)
	for k, v := range l.Attributes {
		l.Attributes[k] = redactSecrets(v)
	}
}
