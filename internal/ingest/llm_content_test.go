package ingest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

// contentVerifier is fakeVerifier for a project and org that store LLM call content.
type contentVerifier struct{ fakeVerifier }

func (v contentVerifier) Verify(ctx context.Context, raw string) (apikeys.Principal, error) {
	p, err := v.fakeVerifier.Verify(ctx, raw)
	p.StoreLlmContent = err == nil
	return p, err
}

// contentEdge is newEdge that also returns the edge, to wait for its content writes.
func contentEdge(t *testing.T, v Verifier, sink *fakeSink) (*Edge, http.Handler) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 4 << 20, MaxRecordsPerRequest: 1000}
	e := New(v, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, mux
}

// postContent posts body to /v1/llm-calls of a new edge and waits for its content writes.
func postContent(t *testing.T, v Verifier, sink *fakeSink, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	e, h := contentEdge(t, v, sink)
	rec := post(t, h, "/v1/llm-calls", body, headers)
	e.waitLlmContent()
	return rec
}

func llmContentBody(responseID, content string) string {
	return `{"llm_calls":[{"app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai","request_model":"gpt-4o",
		"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"` + spanFor(responseID) + `","response_id":"` + responseID + `",
		"method":"POST","path":"/chat","conversation_id":"conv-1","attempt":2,"content":` + content + `}]}`
}

const chatContent = `{"messages":[
	{"role":"system","text":"Be brief. Escalate to ops@acme.io."},
	{"role":"user","text":"Look up my order"},
	{"role":"assistant","text":"","tool_calls":[{"id":"call_1","name":"lookup","arguments":"{\"order\":7,\"password\":\"hunter2\"}"}]},
	{"role":"Tool","text":"{\"status\":\"shipped\"}","tool_call_id":"call_1"}],
	"reply":{"role":"assistant","text":"Shipped. My key is sk-proj-abcdefghijklmnop1234"},"truncated":false}`

func messageOf(t *testing.T, row pipeline.LlmContentRow, hash string) llmMessage {
	t.Helper()
	for _, b := range row.Blobs {
		if b.Hash == hash {
			var m llmMessage
			if err := json.Unmarshal([]byte(b.Message), &m); err != nil {
				t.Fatal(err)
			}
			return m
		}
	}
	t.Fatalf("no blob %s", hash)
	return llmMessage{}
}

func TestLlmContentStored(t *testing.T) {
	sink := &fakeSink{}
	rec := postContent(t, contentVerifier{}, sink, llmContentBody("chatcmpl-1", chatContent), nil)
	if rec.Code != http.StatusOK || len(sink.llmCalls) != 1 || len(sink.llmContent) != 1 {
		t.Fatalf("got %d %s, calls %d, content %d", rec.Code, rec.Body, len(sink.llmCalls), len(sink.llmContent))
	}
	call, c := sink.llmCalls[0], sink.llmContent[0]
	// The call identity the query layer reads it by.
	if c.ProjectID != call.ProjectID || c.AppID != call.AppID || !c.Timestamp.Equal(call.Timestamp) || c.Attempt != 2 ||
		c.TraceID != call.TraceID || c.SpanID != call.SpanID || c.RequestModel != "gpt-4o" || c.ResponseID != "chatcmpl-1" ||
		c.ConversationID != "conv-1" || c.Method != "POST" || c.Path != "/chat" {
		t.Errorf("identity: %+v", c)
	}
	if strings.Join(c.Roles, ",") != "system,user,assistant,tool" || len(c.Hashes) != 4 || c.ReplyHash == "" || c.Truncated {
		t.Fatalf("mapping: %+v", c)
	}
	if len(c.Blobs) != 5 {
		t.Errorf("blobs = %d, want 5", len(c.Blobs))
	}
	if m := messageOf(t, c, c.Hashes[0]); m.Text != "Be brief. Escalate to [redacted]." {
		t.Errorf("system = %q", m.Text)
	}
	if m := messageOf(t, c, c.Hashes[2]); len(m.ToolCalls) != 1 || m.ToolCalls[0].Arguments != `{"order":7,"password":"[redacted]"}` || m.ToolCalls[0].Name != "lookup" {
		t.Errorf("tool call = %+v", m.ToolCalls)
	}
	if m := messageOf(t, c, c.Hashes[3]); m.Role != "tool" || m.ToolCallID != "call_1" || m.Text != `{"status":"shipped"}` {
		t.Errorf("tool result = %+v", m)
	}
	if m := messageOf(t, c, c.ReplyHash); m.Text != "Shipped. My key is [redacted]" {
		t.Errorf("reply = %q", m.Text)
	}
	// The canonical JSON leaves empty members out.
	for _, b := range c.Blobs {
		if strings.Contains(b.Message, `"name":""`) || strings.Contains(b.Message, `"truncated":false`) {
			t.Errorf("blob %s", b.Message)
		}
	}
}

// The org or project switch drops content before anything is stored; the call stays.
func TestLlmContentNotAllowed(t *testing.T) {
	sink := &fakeSink{}
	rec := postContent(t, fakeVerifier{}, sink, llmContentBody("chatcmpl-1", chatContent), nil)
	if rec.Code != http.StatusOK || len(sink.llmCalls) != 1 || len(sink.llmContent) != 0 {
		t.Fatalf("got %d, calls %d, content %d", rec.Code, len(sink.llmCalls), len(sink.llmContent))
	}
}

// Malformed content costs only the content.
func TestLlmContentInvalid(t *testing.T) {
	for name, content := range map[string]string{
		"unknown role":    `{"messages":[{"role":"wizard","text":"x"}]}`,
		"reply not model": `{"messages":[],"reply":{"role":"user","text":"x"}}`,
		"wrong shape":     `{"messages":"hello"}`,
		"not an object":   `"hello"`,
		"empty":           `{"messages":[]}`,
	} {
		sink := &fakeSink{}
		rec := postContent(t, contentVerifier{}, sink, llmContentBody("r", content), nil)
		if rec.Code != http.StatusOK || len(sink.llmCalls) != 1 || len(sink.llmContent) != 0 {
			t.Errorf("%s: got %d %s, calls %d, content %d", name, rec.Code, rec.Body, len(sink.llmCalls), len(sink.llmContent))
		}
	}
}

// A content write that fails keeps the call: accepted, not retried.
func TestLlmContentWriteFails(t *testing.T) {
	sink := &fakeSink{contentErr: errors.New("clickhouse down")}
	rec := postContent(t, contentVerifier{}, sink, llmContentBody("r", chatContent), nil)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"accepted":1}` || len(sink.llmCalls) != 1 {
		t.Fatalf("got %d %s", rec.Code, rec.Body)
	}
}

// A repeat of a stored call (same response id) stores no content again; a
// system prompt sent again moments later is not written again.
func TestLlmContentDedupe(t *testing.T) {
	sink := &fakeSink{}
	e, h := contentEdge(t, contentVerifier{}, sink)
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-1", chatContent), nil)
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-1", chatContent), nil)
	e.waitLlmContent()
	if len(sink.llmContent) != 1 {
		t.Fatalf("content rows = %d, want 1", len(sink.llmContent))
	}
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-2", `{"messages":[{"role":"system","text":"Be brief. Escalate to ops@acme.io."},{"role":"user","text":"Hi"}]}`), nil)
	e.waitLlmContent()
	if len(sink.llmContent) != 2 {
		t.Fatalf("content rows = %d, want 2", len(sink.llmContent))
	}
	second := sink.llmContent[1]
	if second.Hashes[0] != sink.llmContent[0].Hashes[0] || len(second.Blobs) != 1 {
		t.Errorf("second call: hashes %v, %d blobs (the system prompt was written already)", second.Hashes, len(second.Blobs))
	}
}

func TestCapContent(t *testing.T) {
	budget := maxLlmContentCall
	long := strings.Repeat("a", maxLlmContentString+10)
	got, cut := capContent(long, &budget)
	if !cut || got != strings.Repeat("a", maxLlmContentString)+llmTruncated || budget != maxLlmContentCall-maxLlmContentString {
		t.Fatalf("per string: cut %v, len %d, budget %d", cut, len(got), budget)
	}
	// Already cut by the SDK: kept as is, the marker not counted.
	budget = maxLlmContentCall
	sdk := strings.Repeat("b", maxLlmContentString) + llmTruncated
	if got, cut := capContent(sdk, &budget); cut || got != sdk || budget != maxLlmContentCall-maxLlmContentString {
		t.Errorf("sdk cut: cut %v, budget %d", cut, budget)
	}
	// Never inside a code point: "é" is two bytes.
	budget = 4
	if got, cut := capContent("aéééé", &budget); !cut || got != "aé"+llmTruncated || !utf8.ValidString(got) || budget != 1 {
		t.Errorf("utf-8: %q %v budget %d", got, cut, budget)
	}
	// No budget left: only the marker.
	budget = 0
	if got, cut := capContent("x", &budget); !cut || got != llmTruncated {
		t.Errorf("no budget: %q %v", got, cut)
	}
}

// The call budget covers the reply first, then the messages in order.
func TestLlmContentCallBudget(t *testing.T) {
	chunk := strings.Repeat("z", 60<<10)
	msgs := make([]string, 6)
	for i := range msgs {
		msgs[i] = `{"role":"user","text":"` + chunk + `"}`
	}
	raw := `{"messages":[` + strings.Join(msgs, ",") + `],"reply":{"role":"assistant","text":"` + chunk + `"}}`
	c := parseLlmContent(json.RawMessage(raw), privacy.Default)
	if c == nil || !c.Truncated || c.Reply.Truncated {
		t.Fatalf("content = %+v", c)
	}
	// 256 KiB: the reply and the three newest messages whole, the third cut, the oldest two only the marker.
	for i, m := range c.Messages {
		whole := i >= 3
		if m.Truncated == whole || (whole && m.Text != chunk) {
			t.Errorf("message %d: truncated %v, %d bytes", i, m.Truncated, len(m.Text))
		}
	}
	if got := len(c.Messages[2].Text) - len(llmTruncated); got != 256<<10-4*(60<<10) {
		t.Errorf("third message kept %d bytes", got)
	}
	if c.Messages[0].Text != llmTruncated || c.Messages[1].Text != llmTruncated {
		t.Errorf("oldest messages = %.20q, %.20q", c.Messages[0].Text, c.Messages[1].Text)
	}
}

// expandCase expands the fixture's {"$repeat": s, "times": n} and {"$concat": [...]} objects.
func expandCase(v any) any {
	switch x := v.(type) {
	case map[string]any:
		if s, ok := x["$repeat"].(string); ok {
			return strings.Repeat(s, int(x["times"].(float64)))
		}
		if parts, ok := x["$concat"].([]any); ok {
			var b strings.Builder
			for _, p := range parts {
				b.WriteString(expandCase(p).(string))
			}
			return b.String()
		}
		out := map[string]any{}
		for k, e := range x {
			out[k] = expandCase(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = expandCase(e)
		}
		return out
	}
	return v
}

// goldenContent is a content case's expect_content, expanded, as the edge's own type.
func goldenContent(t *testing.T, name string) llmContent {
	t.Helper()
	raw, err := os.ReadFile("../../test/fixtures/llm/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		ContentCases []map[string]any `json:"content_cases"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	for _, c := range f.ContentCases {
		if c["name"] == name {
			b, _ := json.Marshal(expandCase(c["expect_content"]))
			var out llmContent
			if err := json.Unmarshal(b, &out); err != nil {
				t.Fatal(err)
			}
			return out
		}
	}
	t.Fatalf("no content case %q", name)
	return llmContent{}
}

// The edge applies the shared golden rules to content an SDK (or a hand-built
// integration) sent unredacted and uncut: keys right after a JSON escape are
// found, and the call budget keeps the reply, the system prompt and the
// newest messages.
func TestLlmContentGoldenAtEdge(t *testing.T) {
	escape := `{"messages":[{"role":"user","text":"Run the job"},
		{"role":"assistant","text":"","tool_calls":[{"id":"call_e","name":"run_job","arguments":"{\"note\":\"see\\nsk-proj-abcdefghijklmnop1234\"}"}]},
		{"role":"tool","tool_call_id":"call_e","text":"{\"log\":\"done\\nsk-proj-abcdefghijklmnop1234\",\"tab\":\"x\\tghp_abcdefghijklmnopqrstuvwx1234\",\"nl\":\"y\\u000aAKIAABCDEFGHIJKLMNOP\"}"}],
		"reply":{"role":"assistant","text":"Done."},"truncated":false}`
	r := func(s string, n int) string { return strings.Repeat(s, n) }
	caps, _ := json.Marshal(map[string]any{
		"messages": []map[string]any{
			{"role": "system", "text": "Be brief."},
			{"role": "user", "text": r("o", 70000)},
			{"role": "assistant", "text": "", "tool_calls": []map[string]any{{"id": "c1", "name": "f", "arguments": "{}"}}},
			{"role": "tool", "text": "ok", "tool_call_id": "c1"},
			{"role": "user", "text": r("n", 70000)},
			{"role": "user", "text": r("w", 70000)},
		},
		"reply": map[string]any{"role": "assistant", "text": r("r", 70000)},
	})
	for name, raw := range map[string]string{
		"openai chat tool output with keys after JSON escapes":           escape,
		"caps keep the reply, the system prompt and the newest messages": string(caps),
	} {
		got := parseLlmContent(json.RawMessage(raw), privacy.Default)
		want := goldenContent(t, name)
		if got == nil {
			t.Fatalf("%s: no content", name)
		}
		g, _ := json.Marshal(got)
		w, _ := json.Marshal(want)
		if string(g) != string(w) {
			t.Errorf("%s:\n got %.600s\nwant %.600s", name, g, w)
		}
	}
}

// Labels, names, ids and the message structure count too: a call cannot store
// megabytes of tool call names under the text budget.
func TestLlmContentStructureBudget(t *testing.T) {
	label := strings.Repeat("x", 128)
	calls := make([]map[string]any, maxLlmContentToolCalls)
	for i := range calls {
		calls[i] = map[string]any{"id": label, "name": label, "arguments": ""}
	}
	msgs := make([]map[string]any, maxLlmContentMessages)
	for i := range msgs {
		msgs[i] = map[string]any{"role": "assistant", "text": "", "name": label, "tool_call_id": label, "tool_calls": calls}
	}
	raw, _ := json.Marshal(map[string]any{"messages": msgs})
	c := parseLlmContent(raw, privacy.Default)
	if c == nil || !c.Truncated {
		t.Fatalf("content = %v", c != nil)
	}
	b, _ := json.Marshal(c)
	if len(b) > maxLlmContentCall+maxLlmContentStructure+64<<10 {
		t.Errorf("stored %d bytes of structure", len(b))
	}
}

// spanFor is a span id of its own per response id (the edge dedupes on trace and span too).
func spanFor(responseID string) string {
	sum := sha256.Sum256([]byte(responseID))
	return hex.EncodeToString(sum[:8])
}
