package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/sourcemaps"
)

// SourceMapStore keeps uploaded source maps by project and Debug ID.
type SourceMapStore interface {
	Put(ctx context.Context, project uuid.UUID, debugID string, raw []byte, at time.Time) error
	Stat(ctx context.Context, project uuid.UUID, debugID string) (*sourcemaps.Info, error)
}

// WithSourceMaps enables PUT and GET /v1/sourcemaps/{debug_id}. Without it they answer 503.
func (e *Edge) WithSourceMaps(store SourceMapStore) *Edge {
	e.sourceMaps = store
	return e
}

// SourceMapInfo is the response of the source map endpoints.
type SourceMapInfo struct {
	DebugID    string    `json:"debug_id" example:"85314830-023f-4cf1-a267-535f4e37bb17"`
	Size       int       `json:"size" doc:"Bytes of the stored map"`
	UploadedAt time.Time `json:"uploaded_at"`
}

// debugIDField reads the optional top-level debugId of a source map.
type debugIDField struct {
	DebugID string `json:"debugId"`
}

func (e *Edge) handleSourceMapUpload(w http.ResponseWriter, r *http.Request) {
	const signal = "sourcemaps"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	if e.sourceMaps == nil {
		e.fail(w, signal, errUnavailable("Source map store unavailable, retry later"))
		return
	}
	debugID, ok := canonicalDebugID(r.PathValue("debug_id"))
	if !ok {
		e.fail(w, signal, errValidation("debug_id must be a UUID"))
		return
	}
	raw, aerr := e.readBody(w, r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	if _, err := sourcemaps.Decode(raw); err != nil {
		e.fail(w, signal, errValidation("%v", err))
		return
	}
	var embedded debugIDField
	_ = json.Unmarshal(raw, &embedded)
	if embedded.DebugID != "" {
		if id, ok := canonicalDebugID(embedded.DebugID); !ok || id != debugID {
			e.fail(w, signal, errValidation("the map's debugId does not match %s", debugID))
			return
		}
	}
	at := e.now().UTC()
	if err := e.sourceMaps.Put(r.Context(), p.ProjectID, debugID, raw, at); err != nil {
		e.logger.Error("store source map", "error", err)
		e.fail(w, signal, errUnavailable("Could not store the source map, retry later"))
		return
	}
	e.records.WithLabelValues(signal, "accepted").Inc()
	e.batches.WithLabelValues(signal, "200").Inc()
	writeJSON(w, http.StatusOK, SourceMapInfo{DebugID: debugID, Size: len(raw), UploadedAt: at})
}

func (e *Edge) handleSourceMapStat(w http.ResponseWriter, r *http.Request) {
	const signal = "sourcemaps"
	p, aerr := e.authenticate(r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}
	if e.sourceMaps == nil {
		e.fail(w, signal, errUnavailable("Source map store unavailable, retry later"))
		return
	}
	debugID, ok := canonicalDebugID(r.PathValue("debug_id"))
	if !ok {
		e.fail(w, signal, errValidation("debug_id must be a UUID"))
		return
	}
	info, err := e.sourceMaps.Stat(r.Context(), p.ProjectID, debugID)
	if err != nil {
		e.logger.Error("stat source map", "error", err)
		e.fail(w, signal, errUnavailable("Could not read the source map, retry later"))
		return
	}
	if info == nil {
		e.fail(w, signal, &apiError{status: http.StatusNotFound, Code: "not_found", Detail: "no source map for this Debug ID"})
		return
	}
	writeJSON(w, http.StatusOK, SourceMapInfo{DebugID: info.DebugID, Size: info.Size, UploadedAt: info.UploadedAt})
}

// canonicalDebugID lower-cases a Debug ID and reports whether it is a UUID.
func canonicalDebugID(s string) (string, bool) {
	id, err := uuid.Parse(strings.TrimSpace(s))
	if err != nil || len(strings.TrimSpace(s)) != 36 {
		return "", false
	}
	return id.String(), true
}

func addSourceMapOperations(oapi *huma.OpenAPI, errBody *huma.Schema) {
	reg := oapi.Components.Schemas
	info := reg.Schema(reflect.TypeFor[SourceMapInfo](), true, "")
	jsonOf := func(s *huma.Schema) map[string]*huma.MediaType {
		return map[string]*huma.MediaType{"application/json": {Schema: s}}
	}
	errResp := func(desc string) *huma.Response { return &huma.Response{Description: desc, Content: jsonOf(errBody)} }
	debugID := &huma.Param{Name: "debug_id", In: "path", Required: true, Description: "Debug ID of the generated file (a UUID)", Schema: &huma.Schema{Type: "string"}}
	oapi.AddOperation(&huma.Operation{
		OperationID: "ingest-source-map-upload",
		Method:      http.MethodPut,
		Path:        "/v1/sourcemaps/{debug_id}",
		Summary:     "Upload a source map by Debug ID",
		Description: "Stores the source map (the request body, JSON, optionally gzip or zstd encoded) for the key's project under the Debug ID, " +
			"replacing an earlier upload. Frames that carry the Debug ID are mapped to their original file, line and function when an Issue's stack is read. " +
			"The map is kept as long as logs. A `debugId` inside the map must equal the path.",
		Tags:       []string{server.TagIngest},
		Security:   []map[string][]string{{SchemeIngestKey: {}}},
		Parameters: []*huma.Param{debugID},
		RequestBody: &huma.RequestBody{Required: true, Content: map[string]*huma.MediaType{
			"application/json": {Schema: &huma.Schema{Type: "object"}},
		}},
		Responses: map[string]*huma.Response{
			"200": {Description: "Stored", Content: jsonOf(info)},
			"401": errResp("Missing or invalid API key"),
			"403": errResp("API key lacks the ingest scope"),
			"413": errResp("Body too large"),
			"422": errResp("Not a Debug ID, not a version 3 source map, or a debugId that differs from the path"),
			"503": errResp("Temporarily unavailable; retry after Retry-After"),
		},
	})
	oapi.AddOperation(&huma.Operation{
		OperationID: "ingest-source-map-stat",
		Method:      http.MethodGet,
		Path:        "/v1/sourcemaps/{debug_id}",
		Summary:     "Check an uploaded source map",
		Description: "Describes the source map the key's project has stored for the Debug ID, without returning it. Other projects' maps are never visible.",
		Tags:        []string{server.TagIngest},
		Security:    []map[string][]string{{SchemeIngestKey: {}}},
		Parameters:  []*huma.Param{debugID},
		Responses: map[string]*huma.Response{
			"200": {Description: "Stored", Content: jsonOf(info)},
			"401": errResp("Missing or invalid API key"),
			"403": errResp("API key lacks the ingest scope"),
			"404": errResp("This project has no source map for the Debug ID"),
			"422": errResp("Not a Debug ID"),
			"503": errResp("Temporarily unavailable; retry after Retry-After"),
		},
	})
}
