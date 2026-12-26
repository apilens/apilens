// Package mcp is a small Model Context Protocol server core: JSON-RPC 2.0
// over one HTTP POST per message (the streamable HTTP transport, answering
// with plain JSON), tools with input and output schemas, and read-only
// resources. It holds no session state; authentication and the project
// scope come from the HTTP layer in front of it, never from a message.
package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
)

// ProtocolVersions are the MCP versions this server speaks, newest first.
var ProtocolVersions = []string{"2025-11-25", "2025-06-18", "2025-03-26"}

// Result is what a tool answers. A tool's own failures (a bad query, an
// unknown field) are results with IsError, written so a model can fix its
// call; they are not protocol errors.
type Result struct {
	Text       string // the text content block
	Structured any    // structuredContent, matching the tool's output schema
	IsError    bool
}

// Tool is one callable tool.
type Tool struct {
	Name         string
	Title        string
	Description  string
	InputSchema  map[string]any
	OutputSchema map[string]any // nil: no structured output
	ReadOnly     bool
	Handler      func(ctx context.Context, args json.RawMessage) Result
}

// Resource is one static, readable document (a guide, a glossary).
type Resource struct {
	URI         string
	Name        string
	Title       string
	Description string
	MimeType    string
	Text        func(ctx context.Context) (string, error)
}

// Server dispatches MCP messages to its tools and resources.
type Server struct {
	Name         string
	Title        string
	Version      string
	Instructions string
	Tools        []Tool
	Resources    []Resource
}

type request struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

// JSON-RPC error codes.
const (
	codeParse          = -32700
	codeInvalidRequest = -32600
	codeMethodNotFound = -32601
	codeInvalidParams  = -32602
)

// Handle answers one message. A notification (no id) answers 202 with no
// body; a request answers 200 with its JSON-RPC response.
func (s *Server) Handle(ctx context.Context, body []byte) (int, []byte) {
	var req request
	if err := json.Unmarshal(body, &req); err != nil {
		return http.StatusOK, s.encode(response{ID: json.RawMessage("null"), Error: &rpcError{codeParse, "parse error: " + err.Error()}})
	}
	if req.JSONRPC != "2.0" || req.Method == "" {
		return http.StatusOK, s.encode(response{ID: idOrNull(req.ID), Error: &rpcError{codeInvalidRequest, "want a JSON-RPC 2.0 request with a method"}})
	}
	if len(req.ID) == 0 {
		return http.StatusAccepted, nil // notifications/initialized, notifications/cancelled, ...
	}
	result, rerr := s.dispatch(ctx, req)
	return http.StatusOK, s.encode(response{ID: req.ID, Result: result, Error: rerr})
}

func idOrNull(id json.RawMessage) json.RawMessage {
	if len(id) == 0 {
		return json.RawMessage("null")
	}
	return id
}

func (s *Server) encode(r response) []byte {
	r.JSONRPC = "2.0"
	b, err := json.Marshal(r)
	if err != nil {
		b, _ = json.Marshal(response{JSONRPC: "2.0", ID: r.ID, Error: &rpcError{-32603, "could not encode the result"}})
	}
	return b
}

func (s *Server) dispatch(ctx context.Context, req request) (any, *rpcError) {
	switch req.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(req.Params, &p)
		version := ProtocolVersions[0]
		if slices.Contains(ProtocolVersions, p.ProtocolVersion) {
			version = p.ProtocolVersion
		}
		caps := map[string]any{"tools": map[string]any{"listChanged": false}}
		if len(s.Resources) > 0 {
			caps["resources"] = map[string]any{"listChanged": false, "subscribe": false}
		}
		return map[string]any{
			"protocolVersion": version,
			"capabilities":    caps,
			"serverInfo":      map[string]any{"name": s.Name, "title": s.Title, "version": s.Version},
			"instructions":    s.Instructions,
		}, nil
	case "ping":
		return map[string]any{}, nil
	case "tools/list":
		tools := make([]map[string]any, 0, len(s.Tools))
		for _, t := range s.Tools {
			m := map[string]any{"name": t.Name, "title": t.Title, "description": t.Description, "inputSchema": t.InputSchema,
				"annotations": map[string]any{"readOnlyHint": t.ReadOnly, "openWorldHint": false}}
			if t.OutputSchema != nil {
				m["outputSchema"] = t.OutputSchema
			}
			tools = append(tools, m)
		}
		return map[string]any{"tools": tools}, nil
	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &p); err != nil {
			return nil, &rpcError{codeInvalidParams, "tools/call takes {name, arguments}"}
		}
		i := slices.IndexFunc(s.Tools, func(t Tool) bool { return t.Name == p.Name })
		if i < 0 {
			return nil, &rpcError{codeInvalidParams, fmt.Sprintf("unknown tool %q", p.Name)}
		}
		args := p.Arguments
		if len(args) == 0 || string(args) == "null" {
			args = json.RawMessage("{}")
		}
		r := s.Tools[i].Handler(ctx, args)
		out := map[string]any{"content": []map[string]any{{"type": "text", "text": r.Text}}, "isError": r.IsError}
		if r.Structured != nil && !r.IsError {
			out["structuredContent"] = r.Structured
		}
		return out, nil
	case "resources/list":
		res := make([]map[string]any, 0, len(s.Resources))
		for _, r := range s.Resources {
			res = append(res, map[string]any{"uri": r.URI, "name": r.Name, "title": r.Title, "description": r.Description, "mimeType": r.MimeType})
		}
		return map[string]any{"resources": res}, nil
	case "resources/read":
		var p struct {
			URI string `json:"uri"`
		}
		_ = json.Unmarshal(req.Params, &p)
		i := slices.IndexFunc(s.Resources, func(r Resource) bool { return r.URI == p.URI })
		if i < 0 {
			return nil, &rpcError{-32002, fmt.Sprintf("unknown resource %q", p.URI)}
		}
		text, err := s.Resources[i].Text(ctx)
		if err != nil {
			return nil, &rpcError{-32603, "could not read the resource"}
		}
		return map[string]any{"contents": []map[string]any{{"uri": p.URI, "mimeType": s.Resources[i].MimeType, "text": text}}}, nil
	case "resources/templates/list":
		return map[string]any{"resourceTemplates": []any{}}, nil
	case "prompts/list":
		return map[string]any{"prompts": []any{}}, nil
	}
	return nil, &rpcError{codeMethodNotFound, fmt.Sprintf("method %q is not supported", req.Method)}
}
