package ingest

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/apilens/apilens/internal/controlplane/privacy"
)

// The edge's redaction passes the shared golden content cases whose input is
// an OpenAI chat request: the messages are given to the edge unredacted (as a
// hand-built integration would send them) and must come out as the SDKs'
// expect_content. This covers the escape-aware scan on raw text, JSON keys,
// JSON inside JSON up to the depth limit, text that is not valid JSON, and
// the Stripe and Google key patterns.
func TestLlmContentGoldenRedactionAtEdge(t *testing.T) {
	raw, err := os.ReadFile("../../test/fixtures/llm/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		ContentCases []struct {
			Name    string `json:"name"`
			Path    string `json:"path"`
			Request struct {
				Messages []struct {
					Role       string `json:"role"`
					Content    any    `json:"content"`
					ToolCallID string `json:"tool_call_id"`
					ToolCalls  []struct {
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"messages"`
			} `json:"request"`
			Body struct {
				Choices []struct {
					Message struct {
						Content any `json:"content"`
					} `json:"message"`
				} `json:"choices"`
			} `json:"body"`
			Expect json.RawMessage `json:"expect_content"`
		} `json:"content_cases"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	ran := 0
	for _, c := range f.ContentCases {
		switch c.Name {
		case "openai chat tool output with keys after JSON escapes", "plain text with literal escapes and Stripe and Google keys",
			"tool result that is not valid JSON", "MCP tool result with JSON inside a string", "JSON nested deeper than the decode limit",
			"emails as JSON object keys":
		default:
			continue
		}
		ran++
		in := llmContent{}
		for _, m := range c.Request.Messages {
			text, _ := m.Content.(string)
			msg := llmMessage{Role: m.Role, Text: text, ToolCallID: m.ToolCallID}
			for _, tc := range m.ToolCalls {
				msg.ToolCalls = append(msg.ToolCalls, llmToolCall{ID: tc.ID, Name: tc.Function.Name, Arguments: tc.Function.Arguments})
			}
			in.Messages = append(in.Messages, msg)
		}
		if len(c.Body.Choices) > 0 {
			text, _ := c.Body.Choices[0].Message.Content.(string)
			in.Reply = &llmMessage{Role: "assistant", Text: text}
		}
		b, _ := json.Marshal(in)
		got := parseLlmContent(b, privacy.Default)
		var want llmContent
		if err := json.Unmarshal(expandJSON(t, c.Expect), &want); err != nil {
			t.Fatal(err)
		}
		g, _ := json.Marshal(got)
		w, _ := json.Marshal(want)
		if string(g) != string(w) {
			t.Errorf("%s:\n got %s\nwant %s", c.Name, g, w)
		}
	}
	if ran != 6 {
		t.Fatalf("ran %d golden cases, want 6", ran)
	}
}

func expandJSON(t *testing.T, raw json.RawMessage) []byte {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(expandCase(v))
	return b
}
