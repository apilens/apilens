package query

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/platform/authn"
)

// LLM call content (plan P8.1, P8.4, P8.6): the prompt messages and the reply
// of a call, stored only when an SDK captured them and the project allows it,
// and read only with ai.content.read (project admins, org owners and admins).
// Without it the call and its tokens and cost read as before and the content
// is "hidden", read at no cost (no content query runs); read keys never read
// it. Content is never worth failing the call or the thread for: when the
// permission check or a content read fails it is "unavailable", logged.

// Content states.
const (
	contentCaptured    = "captured"    // messages and reply below
	contentNone        = "none"        // not captured, or no longer kept
	contentHidden      = "hidden"      // the caller lacks ai.content.read (read keys always)
	contentOmitted     = "omitted"     // a session thread's content budget ran out before this step
	contentUnavailable = "unavailable" // the permission check or the content read failed
	contentOff         = "off"         // the project or its organization no longer stores content
)

// contentPolicyReader reads whether a project and its organization store
// content; the control-plane catalog (db.Queries) satisfies it.
type contentPolicyReader interface {
	GetLlmContentPolicy(ctx context.Context, id uuid.UUID) (db.GetLlmContentPolicyRow, error)
}

// contentChunk bounds the hashes of one blob read (a hash list is ~67 bytes
// an item; ClickHouse refuses queries past max_query_size), and contentMaxRows
// the content rows a session reads (its calls, each perhaps stored twice).
const (
	contentChunk   = 1000
	contentMaxRows = 2*sessionMaxCalls + 2
)

// sessionContentBytes bounds the content a session thread returns; later
// steps say "omitted" and open in the call's drawer.
const sessionContentBytes = 4 << 20

// LLMToolCallOut is a tool a model asked for, with its arguments.
type LLMToolCallOut struct {
	ID        string `json:"id" doc:"The provider's tool call id; empty when it gives none (Gemini)."`
	Name      string `json:"name" doc:"Tool name."`
	Arguments string `json:"arguments" doc:"Arguments as JSON text, redacted and capped like message text."`
}

// LLMMessageOut is one message of a call's content.
type LLMMessageOut struct {
	Role       string           `json:"role" enum:"system,user,assistant,tool" doc:"Who the message is from; tool is a tool's result."`
	Text       string           `json:"text" doc:"The text, with images, audio and files as [image 412 KB sha256:...] markers and redacted values as [redacted]; ends with …[truncated] when it was cut."`
	Name       string           `json:"name" doc:"The tool name of a tool result, when the provider gives one."`
	ToolCallID string           `json:"tool_call_id" doc:"The tool call a tool result answers; empty otherwise."`
	ToolCalls  []LLMToolCallOut `json:"tool_calls" nullable:"false" doc:"Tools an assistant message asked for."`
	Truncated  bool             `json:"truncated" doc:"The message was cut to the size caps (64 KB per text, 256 KB per call)."`
}

// LLMContentOut is the prompt and reply of one call.
type LLMContentOut struct {
	State     string          `json:"state" enum:"captured,none,hidden,omitted,unavailable,off" doc:"captured: messages and reply follow; none: not captured (off by default in the SDKs) or no longer kept; hidden: reading content needs ai.content.read (whether any was captured is not said); omitted: in a session thread whose content budget ran out, read the call itself; unavailable: it could not be read just now; off: the project or its organization does not store content, so none is shown, whatever is still stored."`
	Messages  []LLMMessageOut `json:"messages" nullable:"false" doc:"The prompt messages in order; empty unless captured."`
	Reply     *LLMMessageOut  `json:"reply" doc:"The model's reply; null when the call failed or it was not captured."`
	Truncated bool            `json:"truncated" doc:"Something was cut to the size caps."`
	Expired   int             `json:"expired" doc:"Messages of the call no longer kept (a message shared with later calls can expire minutes before them)."`
}

func contentOf(state string) LLMContentOut {
	return LLMContentOut{State: state, Messages: []LLMMessageOut{}}
}

// contentGate reports whether the caller may read LLM call content
// (ai.content.read); nil for a read key, which never may.
type contentGate func(ctx context.Context) (bool, error)

// projectContentGate is the gate of a user session on the project slug names.
func projectContentGate(projects ProjectAuthorizer, p authn.Principal, slug string) contentGate {
	if projects == nil || p.Kind != authn.KindUser {
		return nil
	}
	return func(ctx context.Context) (bool, error) {
		_, err := projects.AuthorizeProject(ctx, p, slug, authz.ProjectReadAIContent)
		switch {
		case err == nil:
			return true, nil
		case errors.Is(err, authz.ErrForbidden), errors.Is(err, authz.ErrNoResource):
			return false, nil
		}
		return false, err
	}
}

// contentAccess is the request's content state before any read: "" when the
// caller may read content, else hidden or unavailable. A read key (no gate)
// asks nothing; a check that fails is logged and costs only the content.
func contentAccess(ctx context.Context) string {
	p, err := principalFrom(ctx)
	if err != nil || p.content == nil {
		return contentHidden
	}
	ok, err := p.content(ctx)
	switch {
	case err != nil:
		slog.ErrorContext(ctx, "ai content: permission check failed", "error", err)
		return contentUnavailable
	case !ok:
		return contentHidden
	}
	return ""
}

// contentState is the state before any content read: contentAccess, then
// whether the project and its organization still store content. The switch
// is authoritative: content that reached storage after a switch-off (before
// the edges saw it, before the purge ran) is never shown.
func (s *Service) contentState(ctx context.Context, project uuid.UUID) string {
	if state := contentAccess(ctx); state != "" {
		return state
	}
	pr, ok := s.catalog.(contentPolicyReader)
	if !ok {
		return ""
	}
	row, err := pr.GetLlmContentPolicy(ctx, project)
	switch {
	case err != nil:
		slog.ErrorContext(ctx, "ai content: storage switch unreadable", "error", err)
		return contentUnavailable
	case !row.ProjectStore || !row.OrgStore:
		return contentOff
	}
	return ""
}

// contentRow is one api_llm_content row: a call's messages by hash.
type contentRow struct {
	roles, hashes []string
	reply         string
	truncated     bool
}

// all is the row's hashes, the reply's last.
func (r contentRow) all() []string {
	if r.reply == "" {
		return r.hashes
	}
	return append(append([]string{}, r.hashes...), r.reply)
}

// contentCtx reads every row or fails: content that silently lost rows would show a wrong transcript.
func contentCtx(ctx context.Context) context.Context {
	return clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time":   15,
		"max_result_rows":      100_000,
		"result_overflow_mode": "throw",
	}))
}

// contentRows reads at most limit content rows matching where (after the project), by call id.
func (s *Service) contentRows(ctx context.Context, project uuid.UUID, where string, args []any, limit int) (map[string]contentRow, error) {
	rows, err := s.ch.Query(contentCtx(ctx), `SELECT app_id, timestamp, attempt, trace_id, span_id, request_model, response_id,
		message_roles, message_hashes, reply_hash, truncated FROM api_llm_content
		WHERE project_id = ? AND `+where+` ORDER BY timestamp LIMIT 1 BY `+aiCallKey+` LIMIT ?`, append(append([]any{project}, args...), limit)...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := map[string]contentRow{}
	for rows.Next() {
		var (
			id  aiCallID
			ts  time.Time
			r   contentRow
			cut uint8
		)
		if err := rows.Scan(&id.app, &ts, &id.attempt, &id.traceID, &id.spanID, &id.requestModel, &id.responseID,
			&r.roles, &r.hashes, &r.reply, &cut); err != nil {
			return nil, err
		}
		id.ms, r.truncated = ts.UnixMilli(), cut == 1
		out[id.encode()] = r
	}
	return out, rows.Err()
}

// contentBlobs reads, in chunks of contentChunk hashes, the messages of hashes
// into msgs, or with sizesOnly only their sizes into sizes.
func (s *Service) contentBlobs(ctx context.Context, project uuid.UUID, hashes []string, sizesOnly bool, msgs map[string]string, sizes map[string]int) error {
	col := "any(message)"
	if sizesOnly {
		col = "''"
	}
	for len(hashes) > 0 {
		chunk := hashes[:min(contentChunk, len(hashes))]
		hashes = hashes[len(chunk):]
		rows, err := s.ch.Query(contentCtx(ctx), `SELECT hash, `+col+`, max(length(message)) FROM api_llm_content_blobs
			WHERE project_id = ? AND hash IN ? GROUP BY hash`, project, chunk)
		if err != nil {
			return err
		}
		for rows.Next() {
			var (
				h, m string
				n    uint64
			)
			if err := rows.Scan(&h, &m, &n); err != nil {
				_ = rows.Close()
				return err
			}
			if sizes != nil {
				sizes[h] = int(n) // #nosec G115 -- a message is at most a few hundred KB
			}
			if !sizesOnly {
				msgs[h] = m
			}
		}
		err = rows.Err()
		_ = rows.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

// assemble builds a call's content from its row and the messages read.
func assemble(r contentRow, msgs map[string]string) LLMContentOut {
	out := contentOf(contentCaptured)
	out.Truncated = r.truncated
	for _, h := range r.hashes {
		m, ok := decodeMessage(msgs[h])
		if !ok {
			out.Expired++
			continue
		}
		out.Messages = append(out.Messages, m)
	}
	if r.reply != "" {
		if m, ok := decodeMessage(msgs[r.reply]); ok {
			out.Reply = &m
		} else {
			out.Expired++
		}
	}
	return out
}

func decodeMessage(raw string) (LLMMessageOut, bool) {
	if raw == "" {
		return LLMMessageOut{}, false
	}
	var m LLMMessageOut
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return LLMMessageOut{}, false
	}
	if m.ToolCalls == nil {
		m.ToolCalls = []LLMToolCallOut{}
	}
	return m, true
}

// callContent is the content of one call, read by its identity. It never fails the call.
func (s *Service) callContent(ctx context.Context, project uuid.UUID, id aiCallID) LLMContentOut {
	if state := s.contentState(ctx, project); state != "" {
		return contentOf(state)
	}
	rows, err := s.contentRows(ctx, project, `app_id = ? AND toStartOfHour(timestamp) = toStartOfHour(fromUnixTimestamp64Milli(?, 'UTC'))
		AND timestamp = fromUnixTimestamp64Milli(?, 'UTC') AND attempt = ? AND trace_id = ? AND span_id = ?
		AND request_model = ? AND response_id = ?`,
		[]any{id.app, id.ms, id.ms, id.attempt, id.traceID, id.spanID, id.requestModel, id.responseID}, 2)
	if err != nil {
		slog.ErrorContext(ctx, "ai call content", "error", err)
		return contentOf(contentUnavailable)
	}
	r, ok := rows[id.encode()]
	if !ok {
		return contentOf(contentNone)
	}
	msgs := map[string]string{}
	if err := s.contentBlobs(ctx, project, r.all(), false, msgs, nil); err != nil {
		slog.ErrorContext(ctx, "ai call content messages", "error", err)
		return contentOf(contentUnavailable)
	}
	return assemble(r, msgs)
}

// sessionContent fills the content of a session thread's steps: where and
// args select the session's content rows (after the project). Only the steps
// inside sessionContentBytes are read, in thread order; the rest are omitted.
// It never fails the thread.
func (s *Service) sessionContent(ctx context.Context, project uuid.UUID, where string, args []any, turns []aiSessionTurn) {
	steps := []*aiSessionStep{}
	for i := range turns {
		for j := range turns[i].Steps {
			steps = append(steps, &turns[i].Steps[j])
		}
	}
	fill := func(state string) {
		for _, st := range steps {
			st.Content = contentOf(state)
		}
	}
	if state := s.contentState(ctx, project); state != "" {
		fill(state)
		return
	}
	rows, err := s.contentRows(ctx, project, where, args, contentMaxRows)
	if err != nil {
		slog.ErrorContext(ctx, "ai session content", "error", err)
		fill(contentUnavailable)
		return
	}
	// Sizes are read for a batch of steps at a time (about contentChunk new
	// hashes), until the budget runs out: a long thread never reads the sizes,
	// let alone the messages, of steps it will not show.
	sizes, picked := map[string]int{}, map[string]bool{}
	var want []string
	budget, next := sessionContentBytes, 0
	for next < len(steps) && budget > 0 {
		end, pending := next, map[string]bool{}
		for end < len(steps) && (end == next || len(pending) < contentChunk) {
			for _, h := range rows[steps[end].Call.ID].all() {
				if _, ok := sizes[h]; !ok {
					pending[h] = true
				}
			}
			end++
		}
		hashes := make([]string, 0, len(pending))
		for h := range pending {
			hashes = append(hashes, h)
		}
		if err := s.contentBlobs(ctx, project, hashes, true, nil, sizes); err != nil {
			slog.ErrorContext(ctx, "ai session content sizes", "error", err)
			fill(contentUnavailable)
			return
		}
		for ; next < end && budget > 0; next++ {
			st := steps[next]
			r, ok := rows[st.Call.ID]
			if !ok {
				st.Content = contentOf(contentNone)
				continue
			}
			need, add := 0, []string{}
			for _, h := range r.all() {
				if !picked[h] {
					need += sizes[h]
					add = append(add, h)
				}
			}
			if need > budget {
				budget = 0 // this step and every later one that has content are omitted
				break
			}
			budget -= need
			for _, h := range add {
				picked[h] = true
			}
			want = append(want, add...)
			st.Content = LLMContentOut{State: contentCaptured} // filled below
		}
	}
	for _, st := range steps[next:] {
		if _, ok := rows[st.Call.ID]; ok {
			st.Content = contentOf(contentOmitted)
		} else {
			st.Content = contentOf(contentNone)
		}
	}
	msgs := map[string]string{}
	if err := s.contentBlobs(ctx, project, want, false, msgs, nil); err != nil {
		slog.ErrorContext(ctx, "ai session content messages", "error", err)
		fill(contentUnavailable)
		return
	}
	for _, st := range steps {
		if st.Content.State == contentCaptured {
			st.Content = assemble(rows[st.Call.ID], msgs)
		}
	}
}
