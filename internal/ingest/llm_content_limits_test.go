package ingest

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/apilens/apilens/internal/controlplane/privacy"
)

// Past the message cap the newest messages stay, and so does a leading system
// prompt (the byte budget's priority).
func TestLlmContentMessageCapKeepsSystem(t *testing.T) {
	msgs := []map[string]string{{"role": "system", "text": "Be brief."}}
	for i := range maxLlmContentMessages + 5 {
		msgs = append(msgs, map[string]string{"role": "user", "text": "m" + strings.Repeat("x", i%3)})
	}
	msgs[len(msgs)-1]["text"] = "newest"
	raw, _ := json.Marshal(map[string]any{"messages": msgs})
	c := parseLlmContent(raw, privacy.Default)
	if c == nil || len(c.Messages) != maxLlmContentMessages || !c.Truncated {
		t.Fatalf("content: %v messages", len(c.Messages))
	}
	if c.Messages[0].Role != "system" || c.Messages[0].Text != "Be brief." || c.Messages[len(c.Messages)-1].Text != "newest" {
		t.Errorf("kept first %q, last %q", c.Messages[0].Text, c.Messages[len(c.Messages)-1].Text)
	}
}

// Strings are cut to the per-string cap before any redaction work, so a huge
// text costs no regex or JSON pass over its whole length.
func TestLlmContentPrecap(t *testing.T) {
	huge := strings.Repeat("a", 8<<20) + " jane@example.com"
	if got := precapContent(huge); len(got) != maxLlmContentString+len(llmTruncated) || !strings.HasSuffix(got, llmTruncated) {
		t.Fatalf("precap kept %d bytes", len(got))
	}
	if s := strings.Repeat("b", maxLlmContentString) + llmTruncated; precapContent(s) != s {
		t.Error("an SDK-cut string was cut again")
	}
}

// A repeat of a stored call is dropped before its content is looked at.
func TestLlmContentSkippedForDuplicates(t *testing.T) {
	sink := &fakeSink{}
	e, h := contentEdge(t, contentVerifier{}, sink)
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-1", chatContent), nil)
	post(t, h, "/v1/llm-calls", llmContentBody("chatcmpl-1", `{"messages":[{"role":"wizard","text":"x"}]}`), nil)
	e.waitLlmContent()
	if got := testutil.ToFloat64(e.llmContent.WithLabelValues("invalid")); got != 0 {
		t.Errorf("a duplicate's content was parsed (invalid = %v)", got)
	}
}

// A key straddling the pre-cap cut is never stored in part: the cut backs off
// to the start of the token it would split.
func TestLlmContentPrecapNeverSplitsAKey(t *testing.T) {
	key := "sk-proj-abcdefghijklmnop1234"
	s := strings.Repeat("x", maxLlmContentString-11) + " " + key + strings.Repeat(" y", 50_000)
	got := precapContent(s)
	if strings.Contains(got, "sk-proj") || strings.Contains(got, "sk-") {
		t.Fatalf("a part of the key was kept: %q", got[len(got)-40:])
	}
	if !strings.HasSuffix(got, " "+llmTruncated) {
		t.Errorf("cut at %q", got[len(got)-30:])
	}
	// A token longer than the back-off window is cut where it is (and scanned as text later).
	long := strings.Repeat("z", maxLlmContentString+500)
	if got := precapContent(long); len(got) != maxLlmContentString+len(llmTruncated) {
		t.Errorf("a long token was cut to %d bytes", len(got))
	}
}
