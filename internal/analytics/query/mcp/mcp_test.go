package mcp_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/apilens/apilens/internal/analytics/query/mcp"
)

func server() *mcp.Server {
	return &mcp.Server{
		Name: "apilens", Version: "test",
		Tools: []mcp.Tool{{
			Name: "echo", InputSchema: map[string]any{"type": "object"}, ReadOnly: true,
			Handler: func(_ context.Context, args json.RawMessage) mcp.Result {
				var a struct{ Fail bool }
				_ = json.Unmarshal(args, &a)
				if a.Fail {
					return mcp.Result{Text: "bad field; did you mean path?", IsError: true}
				}
				return mcp.Result{Text: "ok", Structured: map[string]any{"ok": true}}
			},
		}},
		Resources: []mcp.Resource{{URI: "apilens://guide/query", Name: "guide", MimeType: "text/markdown", Text: func(context.Context) (string, error) { return "# guide", nil }}},
	}
}

func call(t *testing.T, msg string) (int, map[string]any) {
	t.Helper()
	status, body := server().Handle(context.Background(), []byte(msg))
	if body == nil {
		return status, nil
	}
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("%s: %v", body, err)
	}
	return status, out
}

func TestInitializeNegotiatesTheVersion(t *testing.T) {
	_, out := call(t, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`)
	res := out["result"].(map[string]any)
	if res["protocolVersion"] != "2025-06-18" {
		t.Fatalf("version = %v", res["protocolVersion"])
	}
	_, out = call(t, `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}`)
	if out["result"].(map[string]any)["protocolVersion"] != mcp.ProtocolVersions[0] {
		t.Fatal("an unknown version must be answered with the newest one")
	}
}

func TestNotificationsAnswer202(t *testing.T) {
	status, out := call(t, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
	if status != http.StatusAccepted || out != nil {
		t.Fatalf("status %d, body %v", status, out)
	}
}

func TestToolsListAndCall(t *testing.T) {
	_, out := call(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	tools := out["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 1 || tools[0].(map[string]any)["annotations"].(map[string]any)["readOnlyHint"] != true {
		t.Fatalf("tools = %v", tools)
	}
	_, out = call(t, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{}}}`)
	res := out["result"].(map[string]any)
	if res["isError"] != false || res["structuredContent"].(map[string]any)["ok"] != true {
		t.Fatalf("call = %v", res)
	}
	// A tool's own failure is a result the model can read, not a protocol error.
	_, out = call(t, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"Fail":true}}}`)
	res = out["result"].(map[string]any)
	if res["isError"] != true || res["structuredContent"] != nil {
		t.Fatalf("failed call = %v", res)
	}
	_, out = call(t, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"nope"}}`)
	if out["error"] == nil {
		t.Fatal("an unknown tool must be a protocol error")
	}
}

func TestResourcesAndUnknownMethods(t *testing.T) {
	_, out := call(t, `{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"apilens://guide/query"}}`)
	contents := out["result"].(map[string]any)["contents"].([]any)
	if contents[0].(map[string]any)["text"] != "# guide" {
		t.Fatalf("contents = %v", contents)
	}
	_, out = call(t, `{"jsonrpc":"2.0","id":2,"method":"sampling/createMessage"}`)
	if out["error"].(map[string]any)["code"].(float64) != -32601 {
		t.Fatalf("unknown method = %v", out)
	}
	_, out = call(t, `not json`)
	if out["error"].(map[string]any)["code"].(float64) != -32700 {
		t.Fatalf("parse error = %v", out)
	}
}
