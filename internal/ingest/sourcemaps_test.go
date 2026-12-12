package ingest

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/sourcemaps"
)

type fakeMaps struct{ stored map[string][]byte }

func (f *fakeMaps) Put(_ context.Context, project uuid.UUID, debugID string, raw []byte, _ time.Time) error {
	f.stored[project.String()+"/"+debugID] = raw
	return nil
}

func (f *fakeMaps) Stat(_ context.Context, project uuid.UUID, debugID string) (*sourcemaps.Info, error) {
	raw, ok := f.stored[project.String()+"/"+debugID]
	if !ok {
		return nil, nil
	}
	return &sourcemaps.Info{DebugID: debugID, Size: len(raw), UploadedAt: fixedNow}, nil
}

const (
	mapDebugID = "85314830-023f-4cf1-a267-535f4e37bb17"
	tinyMap    = `{"version":3,"sources":["a.ts"],"mappings":"AAAA"}`
)

func newMapsEdge(t *testing.T, store SourceMapStore) http.Handler {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, &fakeSink{}, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	e.now = func() time.Time { return fixedNow }
	if store != nil {
		e.WithSourceMaps(store)
	}
	mux := http.NewServeMux()
	e.Register(mux)
	return mux
}

func send(h http.Handler, method, path, body, key string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if key != "" {
		req.Header.Set("X-API-Key", key)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestSourceMapUploadStoresTheMapUnderTheKeysProject(t *testing.T) {
	store := &fakeMaps{stored: map[string][]byte{}}
	h := newMapsEdge(t, store)
	if rec := send(h, http.MethodPut, "/v1/sourcemaps/"+strings.ToUpper(mapDebugID), tinyMap, testKey); rec.Code != http.StatusOK {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	if got := string(store.stored[testProject.String()+"/"+mapDebugID]); got != tinyMap {
		t.Fatalf("stored = %q", got)
	}
	if rec := send(h, http.MethodGet, "/v1/sourcemaps/"+mapDebugID, "", testKey); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), mapDebugID) {
		t.Fatalf("stat: %d %s", rec.Code, rec.Body)
	}
}

func TestSourceMapUploadRejectsBadInput(t *testing.T) {
	h := newMapsEdge(t, &fakeMaps{stored: map[string][]byte{}})
	for name, tc := range map[string]struct {
		path, body, key string
		want            int
	}{
		"no key":           {"/v1/sourcemaps/" + mapDebugID, tinyMap, "", http.StatusUnauthorized},
		"wrong key":        {"/v1/sourcemaps/" + mapDebugID, tinyMap, "nope", http.StatusUnauthorized},
		"not a debug id":   {"/v1/sourcemaps/main.js", tinyMap, testKey, http.StatusUnprocessableEntity},
		"not a source map": {"/v1/sourcemaps/" + mapDebugID, `{"hello":1}`, testKey, http.StatusUnprocessableEntity},
		"other debugId":    {"/v1/sourcemaps/" + mapDebugID, `{"version":3,"debugId":"11111111-1111-4111-8111-111111111111","sources":[],"mappings":""}`, testKey, http.StatusUnprocessableEntity},
		"matching debugId": {"/v1/sourcemaps/" + mapDebugID, `{"version":3,"debugId":"` + mapDebugID + `","sources":[],"mappings":""}`, testKey, http.StatusOK},
	} {
		if rec := send(h, http.MethodPut, tc.path, tc.body, tc.key); rec.Code != tc.want {
			t.Errorf("%s: %d %s, want %d", name, rec.Code, rec.Body, tc.want)
		}
	}
}

func TestSourceMapsAnswer503WithoutAStore(t *testing.T) {
	if rec := send(newMapsEdge(t, nil), http.MethodPut, "/v1/sourcemaps/"+mapDebugID, tinyMap, testKey); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("got %d", rec.Code)
	}
}

func TestSourceMapStatOfAnUnknownMapIs404(t *testing.T) {
	h := newMapsEdge(t, &fakeMaps{stored: map[string][]byte{}})
	if rec := send(h, http.MethodGet, "/v1/sourcemaps/"+mapDebugID, "", testKey); rec.Code != http.StatusNotFound {
		t.Fatalf("got %d", rec.Code)
	}
}
