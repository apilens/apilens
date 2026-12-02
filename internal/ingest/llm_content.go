package ingest

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/pipeline"
)

// LLM call content limits (plan P8.1, spec A21). The SDKs cap content the
// same way before sending; the edge applies the caps again so a hand-built
// integration cannot store more.
const (
	maxLlmContentMessages  = 1000      // messages of one call; later ones are dropped
	maxLlmContentToolCalls = 128       // tool calls of one message
	maxLlmContentString    = 64 << 10  // bytes of one text or tool arguments
	maxLlmContentCall      = 256 << 10 // bytes of every text and argument of one call
	// maxLlmContentStructure bounds the rest of a call: roles, names, ids and a
	// fixed overhead per message and tool call (labels are 128 characters each).
	maxLlmContentStructure = 64 << 10
	llmTruncated           = "…[truncated]"
	// llmBlobWindow is how long the edge skips writing a message blob it wrote
	// (a system prompt on every call); the blob's timestamp lags its last use
	// by at most twice that.
	llmBlobWindow  = 5 * time.Minute
	llmBlobEntries = 200_000 // per generation, all projects
)

// llmContentRoles are the message roles stored.
var llmContentRoles = map[string]bool{"system": true, "user": true, "assistant": true, "tool": true}

// llmSecrets are the values the edge always redacts in content, whatever the
// policy: emails and API keys (spec D5), including Stripe and Google keys.
// The SDKs redact the same pattern (test/fixtures/llm/cases.json).
var llmSecrets = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`)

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
	locs := llmSecrets.FindAllStringIndex(view, -1)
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

// llmContent is the optional content of an LLM call record: the prompt
// messages in order and the reply.
type llmContent struct {
	Messages  []llmMessage `json:"messages"`
	Reply     *llmMessage  `json:"reply"`
	Truncated bool         `json:"truncated"`
}

// llmMessage is one message as the SDK sends it; its canonical JSON (empty
// members left out) is what a blob stores and what its hash covers.
type llmMessage struct {
	Role       string        `json:"role"`
	Text       string        `json:"text"`
	Name       string        `json:"name,omitempty"`
	ToolCallID string        `json:"tool_call_id,omitempty"`
	ToolCalls  []llmToolCall `json:"tool_calls,omitempty"`
	Truncated  bool          `json:"truncated,omitempty"`
}

type llmToolCall struct {
	ID        string `json:"id,omitempty"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// parseLlmContent decodes, validates, redacts and caps the content of a call
// record. It returns nil when there is none or it is malformed (an unknown
// role, not the documented shape): the call itself is stored either way.
//
// The text budget is spent as the SDKs spend it (spec A21, the shared golden
// cases): the reply first, then the system prompt when it leads, then the
// other messages from the newest to the oldest, so the oldest turns are cut
// first. Roles, names, ids and a fixed overhead per message and tool call
// count against their own budget; a message past it is dropped.
func parseLlmContent(raw json.RawMessage, r *privacy.Redactor) *llmContent {
	if len(bytes.TrimSpace(raw)) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil
	}
	var c llmContent
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil
	}
	if len(c.Messages) > maxLlmContentMessages {
		// Keep the newest, and a leading system prompt (the byte budget's priority).
		keep := c.Messages[len(c.Messages)-maxLlmContentMessages:]
		if strings.EqualFold(strings.TrimSpace(c.Messages[0].Role), "system") {
			keep = append([]llmMessage{c.Messages[0]}, c.Messages[len(c.Messages)-maxLlmContentMessages+1:]...)
		}
		c.Messages, c.Truncated = keep, true
	}
	if c.Reply == nil && len(c.Messages) == 0 {
		return nil
	}
	if c.Reply != nil {
		if c.Reply.Role = strings.ToLower(strings.TrimSpace(c.Reply.Role)); c.Reply.Role != "assistant" {
			return nil
		}
	}
	// The budget order: reply, a leading system prompt, then newest to oldest.
	order := make([]*llmMessage, 0, len(c.Messages)+1)
	if c.Reply != nil {
		order = append(order, c.Reply)
	}
	rest := c.Messages
	if len(rest) > 0 && strings.EqualFold(strings.TrimSpace(rest[0].Role), "system") {
		order, rest = append(order, &c.Messages[0]), rest[1:]
	}
	for i := len(rest) - 1; i >= 0; i-- {
		order = append(order, &rest[i])
	}
	budget, structure := maxLlmContentCall, maxLlmContentStructure
	dropped := map[*llmMessage]bool{}
	for _, m := range order {
		m.Role = strings.ToLower(strings.TrimSpace(m.Role))
		if !llmContentRoles[m.Role] {
			return nil
		}
		m.Name, m.ToolCallID = llmLabel(m.Name), llmLabel(m.ToolCallID)
		if len(m.ToolCalls) > maxLlmContentToolCalls {
			m.ToolCalls, m.Truncated = m.ToolCalls[:maxLlmContentToolCalls], true
		}
		need := len(m.Role) + len(m.Name) + len(m.ToolCallID) + llmMessageOverhead
		for i := range m.ToolCalls {
			tc := &m.ToolCalls[i]
			tc.ID, tc.Name = llmLabel(tc.ID), llmLabel(tc.Name)
			need += len(tc.ID) + len(tc.Name) + llmMessageOverhead
		}
		if need > structure {
			dropped[m], c.Truncated = true, true
			continue
		}
		structure -= need
		var cut bool
		text, pre := precap(m.Text)
		m.Text, cut = capContent(redactContent(r, text, m.Role == "tool"), &budget)
		m.Truncated = m.Truncated || cut || pre
		for i := range m.ToolCalls {
			tc := &m.ToolCalls[i]
			args, pre := precap(tc.Arguments)
			tc.Arguments, cut = capContent(redactContent(r, args, true), &budget)
			m.Truncated = m.Truncated || cut || pre
		}
		c.Truncated = c.Truncated || m.Truncated
	}
	if c.Reply != nil && dropped[c.Reply] {
		c.Reply = nil
	}
	if len(dropped) > 0 {
		kept := c.Messages[:0]
		for i := range c.Messages {
			if !dropped[&c.Messages[i]] {
				kept = append(kept, c.Messages[i])
			}
		}
		c.Messages = kept
	}
	return &c
}

// llmMessageOverhead is what a message or a tool call costs in the structure
// budget besides its labels (its JSON punctuation and member names).
const llmMessageOverhead = 32

// maxNestedJSON bounds how many JSON documents inside JSON strings are
// decoded (the text itself is the first); deeper ones are scanned as text.
const maxNestedJSON = 3

// redactContent masks a text or tool arguments, never leaving any unscanned.
// Text that parses as JSON (an object, an array or a string) is masked value
// by value: the policy's body fields when fields is set (tool arguments and
// results), then emails and keys in every decoded key and string, and a
// string that is itself JSON is decoded and masked the same way up to
// maxNestedJSON documents; it is re-encoded only when something changed.
// Other text gets the policy's key=value masking, then the escape-aware
// email and key scan.
func redactContent(r *privacy.Redactor, s string, fields bool) string {
	if s == "" {
		return s
	}
	if out, ok := redactJSON(r, s, fields, 1); ok {
		return out
	}
	return redactSecrets(r.Body(s))
}

// isJSONDoc reports whether s, trimmed, is one JSON object, array or string.
func isJSONDoc(s string, strOK bool) bool {
	t := strings.TrimSpace(s)
	if t == "" {
		return false
	}
	if t[0] != '{' && t[0] != '[' && (!strOK || t[0] != '"') {
		return false
	}
	return json.Valid([]byte(t))
}

// redactJSON masks the JSON document s at depth (see redactContent): ok is
// false when s is not one JSON object, array or string. out is s itself when
// nothing changed, else its compact re-encoding (key order kept).
func redactJSON(r *privacy.Redactor, s string, fields bool, depth int) (out string, ok bool) {
	if !isJSONDoc(s, depth == 1) {
		return "", false
	}
	orig := s
	changed := false
	// mask: the next value belongs to a body field (fields set): a string or
	// number becomes [redacted], an object or array is masked whole (skip
	// counts its open containers), null and booleans stay; at any depth, as
	// the SDKs mask.
	mask, skip := false, 0
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	type frame struct {
		obj bool
		n   int
	}
	var (
		b     strings.Builder
		stack []frame
	)
	str := func(v string) {
		var e bytes.Buffer
		enc := json.NewEncoder(&e)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(v)
		b.Write(bytes.TrimSuffix(e.Bytes(), []byte("\n")))
	}
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", false
		}
		if skip > 0 { // inside a masked object or array
			if d, isDelim := tok.(json.Delim); isDelim {
				if d == '{' || d == '[' {
					skip++
				} else {
					skip--
				}
			}
			if skip == 0 && len(stack) > 0 {
				stack[len(stack)-1].n++
			}
			continue
		}
		if d, isDelim := tok.(json.Delim); isDelim && (d == '}' || d == ']') {
			stack = stack[:len(stack)-1]
			b.WriteByte(byte(d))
			if len(stack) > 0 {
				stack[len(stack)-1].n++
			}
			continue
		}
		key := false
		if len(stack) > 0 {
			top := &stack[len(stack)-1]
			switch {
			case top.obj && top.n%2 == 0:
				key = true
				if top.n > 0 {
					b.WriteByte(',')
				}
			case top.obj:
				b.WriteByte(':')
			case top.n > 0:
				b.WriteByte(',')
			}
		} else if b.Len() > 0 {
			return "", false // more than one value
		}
		if mask {
			mask = false
			switch tok.(type) {
			case json.Delim: // an object or array: masked whole
				str(privacy.Redacted)
				changed, skip = true, 1
				continue
			case string, json.Number:
				str(privacy.Redacted)
				changed = true
				if len(stack) > 0 {
					stack[len(stack)-1].n++
				}
				continue
			}
		}
		switch v := tok.(type) {
		case json.Delim:
			b.WriteByte(byte(v))
			stack = append(stack, frame{obj: v == '{'})
			continue
		case string:
			if key && fields && r.BodyField(v) {
				mask = true
			}
			m := redactSecrets(v)
			if !key && depth < maxNestedJSON {
				if inner, isDoc := redactJSON(r, v, fields, depth+1); isDoc {
					m = inner
				}
			}
			if m != v {
				v, changed = m, true
			}
			str(v)
		case json.Number:
			b.WriteString(v.String())
		case bool:
			b.WriteString(strconv.FormatBool(v))
		case nil:
			b.WriteString("null")
		}
		if len(stack) > 0 {
			stack[len(stack)-1].n++
		}
	}
	if len(stack) > 0 {
		return "", false
	}
	if !changed {
		return orig, true
	}
	return b.String(), true
}

// precapContent cuts s to the per-string cap before any redaction work, so a
// huge text costs no regex or JSON pass over its whole length. The cut never
// splits a token that could be a key or an email: it backs off to the start of
// a token that straddles it (within precapBackoff bytes), so no part of a key
// is kept. A cut JSON text no longer parses and gets the escape-aware scan of
// its raw text. A string the SDK already cut passes as is.
func precapContent(s string) string {
	out, _ := precap(s)
	return out
}

// precapBackoff bounds how far the pre-cap backs off to a token start; a
// longer token is cut where it is.
const precapBackoff = 128

// isTokenByte reports whether b can be part of a key or an email (the secret
// pattern's characters).
func isTokenByte(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.IndexByte("._%+-@", b) >= 0
}

// precap is precapContent that also reports whether it cut.
func precap(s string) (string, bool) {
	if len(s) <= maxLlmContentString+len(llmTruncated) {
		return s, false
	}
	n := maxLlmContentString
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	if isTokenByte(s[n]) {
		start := n
		for start > 0 && n-start < precapBackoff && isTokenByte(s[start-1]) {
			start--
		}
		if start == 0 || !isTokenByte(s[start-1]) {
			n = start
		}
	}
	return s[:n] + llmTruncated, true
}

// capContent cuts s to the per-string cap and what is left of the call's
// budget, at a UTF-8 boundary, with the truncation marker (not counted, so a
// string the SDK already cut passes as it is). It reports whether it cut.
func capContent(s string, budget *int) (string, bool) {
	limit := min(maxLlmContentString, *budget)
	if body, cut := strings.CutSuffix(s, llmTruncated); cut && len(body) <= limit {
		*budget -= len(body)
		return s, false
	}
	if len(s) <= limit {
		*budget -= len(s)
		return s, false
	}
	n := limit
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	*budget -= n
	return s[:n] + llmTruncated, true
}

// llmContentRow is the content row of a call already normalised into row,
// with the blobs of its messages; nil without content. Blobs are stamped with
// the ingest time (now, or the call's start when it is ahead of now, which
// validTimestamp bounds) plus four times llmBlobWindow: llmBlobs rotates on
// access, so it can skip rewriting a blob for up to that long, and a later
// call that names the blob without writing it is at most that much newer; the
// blob outlives every mapping row that names it.
func llmContentRow(row pipeline.LlmCallRow, c *llmContent, now time.Time) *pipeline.LlmContentRow {
	if c == nil {
		return nil
	}
	out := &pipeline.LlmContentRow{
		ProjectID: row.ProjectID, AppID: row.AppID, Environment: row.Environment, Timestamp: row.Timestamp,
		Attempt: row.Attempt, TraceID: row.TraceID, SpanID: row.SpanID, RequestModel: row.RequestModel,
		ResponseID: row.ResponseID, ConversationID: row.ConversationID, Method: row.Method, Path: row.Path,
		Roles: make([]string, 0, len(c.Messages)), Hashes: make([]string, 0, len(c.Messages)), Truncated: c.Truncated,
	}
	seen := map[string]bool{}
	blobAt := now
	if row.Timestamp.After(blobAt) {
		blobAt = row.Timestamp
	}
	blobAt = blobAt.Add(4 * llmBlobWindow)
	blob := func(m *llmMessage) string {
		var b bytes.Buffer
		enc := json.NewEncoder(&b)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(m) // a struct of strings and bools always encodes
		msg := strings.TrimSuffix(b.String(), "\n")
		sum := sha256.Sum256([]byte(msg))
		h := hex.EncodeToString(sum[:])
		if !seen[h] {
			seen[h] = true
			out.Blobs = append(out.Blobs, pipeline.LlmContentBlob{Hash: h, Message: msg, At: blobAt})
		}
		return h
	}
	for i := range c.Messages {
		out.Roles = append(out.Roles, c.Messages[i].Role)
		out.Hashes = append(out.Hashes, blob(&c.Messages[i]))
	}
	if c.Reply != nil {
		out.ReplyHash = blob(c.Reply)
	}
	return out
}

// llmBlobs remembers the message blobs this process wrote in roughly the
// last llmBlobWindow, in two generations, so a system prompt sent with every
// call is not written again each time (the table keeps one row per hash
// anyway). Best effort and per process.
type llmBlobs struct {
	mu        sync.Mutex
	cur, prev map[llmKey]struct{}
	rotated   time.Time
}

// blobKey is a blob's key in the cache: its project, the project's switch-off
// epoch (a purge deletes the blobs, so a new epoch writes them again) and hash.
func blobKey(project uuid.UUID, epoch int64, hash string) llmKey {
	return llmDedupeKey(project, strconv.FormatInt(epoch, 10)+":"+hash)
}

// fresh drops from rows the blobs written recently.
func (b *llmBlobs) fresh(rows []*pipeline.LlmContentRow, epochs map[uuid.UUID]int64, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.rotate(now)
	for _, r := range rows {
		kept := r.Blobs[:0]
		for _, blob := range r.Blobs {
			k := blobKey(r.ProjectID, epochs[r.ProjectID], blob.Hash)
			_, inCur := b.cur[k]
			_, inPrev := b.prev[k]
			if !inCur && !inPrev {
				kept = append(kept, blob)
			}
		}
		r.Blobs = kept
	}
}

// written remembers the blobs of rows once they are stored.
func (b *llmBlobs) written(rows []*pipeline.LlmContentRow, epochs map[uuid.UUID]int64, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.rotate(now)
	for _, r := range rows {
		for _, blob := range r.Blobs {
			if len(b.cur) >= llmBlobEntries {
				b.prev, b.cur, b.rotated = b.cur, map[llmKey]struct{}{}, now
			}
			b.cur[blobKey(r.ProjectID, epochs[r.ProjectID], blob.Hash)] = struct{}{}
		}
	}
}

func (b *llmBlobs) rotate(now time.Time) {
	switch elapsed := now.Sub(b.rotated); {
	case b.cur == nil || elapsed >= 2*llmBlobWindow:
		b.prev, b.cur, b.rotated = nil, map[llmKey]struct{}{}, now
	case elapsed >= llmBlobWindow:
		b.prev, b.cur, b.rotated = b.cur, map[llmKey]struct{}{}, now
	}
}
