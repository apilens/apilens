// Package ingest is the edge role: it authenticates SDK and OpenTelemetry
// traffic, validates and normalises records, and hands rows to the sink.
// Nothing on this path calls another APILens service per request: API keys
// and apps are resolved from in-process caches.
package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/gzip"
	"github.com/klauspost/compress/zstd"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
	"github.com/apilens/apilens/internal/features/replayscrub"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

// Scope required on API keys used for ingestion.
const Scope = "ingest"

// CodeProjectPaused is the error code (403) of every ingest call made with a
// key of a project whose ingest is paused; it is also the reason label those
// calls count under in apilens_ingest_rejected_total. SDKs drop the batch
// without retrying, as for any other 403.
const CodeProjectPaused = "project_paused"

// Verifier resolves API keys.
type Verifier interface {
	Verify(ctx context.Context, raw string) (apikeys.Principal, error)
}

// AppResolver maps the app identifiers of one call (UUID, slug or app
// name; "" for records naming no app) to app IDs, creating apps the key may
// create; *catalog.AppResolver satisfies it.
type AppResolver interface {
	ResolveFor(ctx context.Context, projectID uuid.UUID, c catalog.Caller, identifiers []string) (catalog.Result, error)
}

// Edge serves the ingest endpoints.
type Edge struct {
	verifier Verifier
	apps     AppResolver
	sink     pipeline.Sink
	privacy  PolicySource  // nil: built-in defaults only
	filters  FilterSource  // nil: no inbound filters
	metadata MetadataStore // nil: /v1/metadata answers 503
	quota    Quota         // nil: no per-project quotas
	spikes   SpikeDetector // nil: no spike protection
	capture  CaptureSource // nil: default payload cap for every app
	stats    StatsStore    // nil: no per-app health counters
	outcomes *Outcomes     // nil: no ingest outcomes
	// idempotency honours batch keys (Idempotency-Key); nil ignores them.
	idempotency IdempotencyStore
	replays     ReplayPayloads // nil: replay payloads go in their ClickHouse row
	scrubber    ReplayScrubber // nil: replay payloads are stored as sent
	cfg         config.IngestConfig
	logger      *slog.Logger
	now         func() time.Time

	clientIP     func(*http.Request) netip.Addr // client IP for the per-IP limits
	authFailures *ipBuckets                     // nil: unknown keys are not limited per IP
	bodies       chan struct{}                  // ingest.max_concurrent_bodies slots; nil: no cap

	heartbeats     HeartbeatStore // nil: /v1/heartbeat answers 503
	heartbeatCache HeartbeatCache // nil: no heartbeat rate limit or last-seen key
	liveness       livenessGate   // throttles instances recorded from data (liveness.go)

	keyApps       KeyAppStore         // nil: which apps a key sends for is not recorded
	keySeen       keyAppSeen          // throttles keyApps writes
	appRejections AppRejectionStore   // nil: app rejections count in Prometheus only
	envs          EnvironmentRegistry // nil: environments are not registered from ingest
	releases      ReleaseRegistry     // nil: releases are not found in the data (ADR 0026)
	releaseStore  ReleaseStore        // nil: /v1/releases and /v1/releases/latest answer 503

	records   *prometheus.CounterVec
	batches   *prometheus.CounterVec
	rejected  *prometheus.CounterVec
	truncated *prometheus.CounterVec
	masked    *prometheus.CounterVec
	// filtered counts request records dropped by inbound filters, by reason.
	filtered *prometheus.CounterVec
	// replayScrubbed counts what the replay scrubber replaced, by rule.
	replayScrubbed *prometheus.CounterVec
	// appRejected counts records refused because of their app, by reason.
	appRejected *prometheus.CounterVec
	// limited counts request records stored capture-limited (base record
	// only), by reason.
	limited     *prometheus.CounterVec
	appsCreated prometheus.Counter
	busy        prometheus.Counter // calls refused: ingest.max_concurrent_bodies in flight
	// idempotentReplays counts calls answered with the kept response of an
	// earlier call with the same batch key.
	idempotentReplays prometheus.Counter
	idempotencyLog    atomic.Int64 // unix nanos of the last "idempotency store unavailable" log line
	quotaLog          atomic.Int64 // unix nanos of the last "quota unavailable" log line
	statsLog          atomic.Int64 // unix nanos of the last "stats unavailable" log line
	spikeLog          atomic.Int64 // unix nanos of the last "spike detection unavailable" log line
}

// New builds the edge. reg may be nil.
func New(verifier Verifier, apps AppResolver, sink pipeline.Sink, cfg config.IngestConfig, logger *slog.Logger, reg prometheus.Registerer) *Edge {
	e := &Edge{
		verifier: verifier, apps: apps, sink: sink, cfg: cfg, logger: logger, now: time.Now,
		clientIP:     func(r *http.Request) netip.Addr { return peerIP(r.RemoteAddr) },
		authFailures: newIPBuckets(cfg.AuthFailuresPerIP),
		records: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_records_total", Help: "Ingested records by signal and result.",
		}, []string{"signal", "result"}),
		batches: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_batches_total", Help: "Ingest calls by signal and HTTP status.",
		}, []string{"signal", "code"}),
		rejected: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_rejected_total", Help: "Ingest calls refused by a per-project quota (by limit), because ingest is paused for the project (project_paused) or because their client IP sent too many invalid API keys (auth_failures_per_ip).",
		}, []string{"reason"}),
		truncated: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_truncated_total", Help: "Request record fields cut to the server-side cap, by field.",
		}, []string{"field"}),
		masked: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_masked_total", Help: "Records in which the server-side privacy policy masked at least one value, by signal.",
		}, []string{"signal"}),
		filtered: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_filtered_total", Help: "Request records dropped by a project's inbound filters (health checks, bots, localhost, paths, IPs), by reason.",
		}, []string{"reason"}),
		replayScrubbed: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_replay_scrubbed_total", Help: "Secrets the ingest role replaced with asterisks in session replay segments before storing them, by rule.",
		}, []string{"rule"}),
		appRejected: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_app_rejected_records_total", Help: "Records refused because of the app they name (key may not create it, app scope, app limits, deleted app) or an environment the key is not pinned to, by reason.",
		}, []string{"reason"}),
		limited: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_ingest_capture_limited_total", Help: "Request records stored as base records only (headers and bodies dropped, sampled false) instead of refused, by reason (spike: the project's traffic is far above its usual rate).",
		}, []string{"reason"}),
		appsCreated: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "apilens_ingest_apps_created_total", Help: "Apps created by ingest from an app name it had not seen.",
		}),
		busy: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "apilens_ingest_busy_total", Help: "Ingest calls refused with 503 because ingest.max_concurrent_bodies calls were already in flight.",
		}),
		idempotentReplays: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "apilens_ingest_idempotent_replays_total", Help: "Ingest calls answered with the kept response of an earlier call with the same Idempotency-Key; nothing was stored again.",
		}),
	}
	if cfg.MaxConcurrentBodies > 0 {
		e.bodies = make(chan struct{}, cfg.MaxConcurrentBodies)
	}
	for _, r := range catalog.Reasons {
		e.appRejected.WithLabelValues(r)
	}
	e.appRejected.WithLabelValues(ReasonEnvironmentNotAllowed)
	e.rejected.WithLabelValues(CodeProjectPaused)
	e.rejected.WithLabelValues(ReasonAuthFailuresPerIP)
	e.limited.WithLabelValues(ReasonSpike)
	for _, f := range truncatedFields {
		e.truncated.WithLabelValues(f)
	}
	for _, s := range []string{"requests", "logs", signalRum} {
		e.masked.WithLabelValues(s)
	}
	for _, r := range inboundfilters.Reasons {
		e.filtered.WithLabelValues(r)
	}
	for _, r := range replayscrub.Rules {
		e.replayScrubbed.WithLabelValues(r)
	}
	if reg != nil {
		reg.MustRegister(e.records, e.batches, e.rejected, e.truncated, e.masked, e.filtered, e.replayScrubbed, e.appRejected, e.limited, e.appsCreated, e.idempotentReplays, e.busy)
	}
	return e
}

// WithQuota enforces per-project ingest quotas; nil disables them.
func (e *Edge) WithQuota(q Quota) *Edge {
	e.quota = q
	return e
}

// Register mounts the ingest routes.
func (e *Edge) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "healthy", "service": "apilens-ingest"})
	})
	// Every call with a body takes a slot of ingest.max_concurrent_bodies.
	mux.HandleFunc("POST /v1/requests", e.limitBodies("requests", e.idempotent(e.handleRequests)))
	mux.HandleFunc("POST /v1/logs", e.limitBodies("logs", e.idempotent(e.handleLogs)))
	mux.HandleFunc("POST /v1/traces", e.limitBodies("spans", e.idempotent(e.handleSpans)))
	mux.HandleFunc("POST /v1/deploys", e.limitBodies("deploys", e.idempotent(e.handleDeploys)))
	mux.HandleFunc("POST /v1/releases", e.limitBodies("releases", e.handleRelease))
	mux.HandleFunc("GET /v1/releases/latest", e.handleLatestRelease)
	mux.HandleFunc("POST /v1/metadata", e.limitBodies("metadata", e.handleMetadata))
	mux.HandleFunc("POST /v1/heartbeat", e.limitBodies("heartbeat", e.handleHeartbeat))
	mux.HandleFunc("POST /v1/rum", e.limitBodies(signalRum, e.idempotent(e.handleRum)))
	mux.HandleFunc("OPTIONS /v1/rum", e.handleRumPreflight)
	mux.HandleFunc("POST /v1/rum/replay", e.limitBodies(signalRumReplay, e.idempotent(e.handleRumReplay)))
	mux.HandleFunc("OPTIONS /v1/rum/replay", e.handleRumPreflight)
	mux.HandleFunc("POST /otlp/v1/traces", e.limitBodies("otlp_spans", e.idempotent(e.handleOTLPTraces)))
	mux.HandleFunc("POST /otlp/v1/logs", e.limitBodies("otlp_logs", e.idempotent(e.handleOTLPLogs)))
}

// apiError is the v1-compatible error body: {"error": code, "detail": ...}.
type apiError struct {
	status     int
	Code       string `json:"error"`
	Detail     any    `json:"detail"`
	retryAfter time.Duration
}

func (e *apiError) Error() string { return fmt.Sprintf("%d %s: %v", e.status, e.Code, e.Detail) }

func errAuth() *apiError {
	return &apiError{status: http.StatusUnauthorized, Code: "authentication_error", Detail: "Authentication required"}
}

func errValidation(format string, args ...any) *apiError {
	return &apiError{status: http.StatusUnprocessableEntity, Code: "validation_error", Detail: fmt.Sprintf(format, args...)}
}

func errUnavailable(detail string) *apiError {
	return &apiError{status: http.StatusServiceUnavailable, Code: "unavailable", Detail: detail, retryAfter: time.Second}
}

func (e *Edge) fail(w http.ResponseWriter, signal string, err *apiError) {
	if err.retryAfter > 0 {
		w.Header().Set("Retry-After", retryAfterSeconds(err.retryAfter))
	}
	e.batches.WithLabelValues(signal, fmt.Sprintf("%d", err.status)).Inc()
	writeJSON(w, err.status, err)
}

// authenticate accepts `X-API-Key: <key>` (SDKs) or `Authorization: Bearer
// <key>` (OTLP exporters configured with headers).
func (e *Edge) authenticate(r *http.Request) (apikeys.Principal, *apiError) {
	raw := strings.TrimSpace(r.Header.Get("X-API-Key"))
	if raw == "" {
		if auth := r.Header.Get("Authorization"); len(auth) > 7 && strings.EqualFold(auth[:7], "bearer ") {
			raw = strings.TrimSpace(auth[7:])
		}
	}
	if raw == "" {
		return apikeys.Principal{}, errAuth()
	}
	ip, aerr := e.authGate(r)
	if aerr != nil {
		return apikeys.Principal{}, aerr
	}
	p, err := e.verifier.Verify(apikeys.WithUse(r.Context(), e.keyUse(r)), raw)
	switch {
	case errors.Is(err, apikeys.ErrProjectDeleted):
		return apikeys.Principal{}, &apiError{status: http.StatusForbidden, Code: "project_deleted", Detail: "The key's project was deleted"}
	case errors.Is(err, apikeys.ErrInvalidKey):
		e.authFailed(ip)
		return apikeys.Principal{}, errAuth()
	case err != nil:
		e.logger.Error("api key verification unavailable", "error", err)
		return apikeys.Principal{}, errUnavailable("Authentication backend unavailable, retry later")
	case !p.HasScope(Scope):
		return apikeys.Principal{}, &apiError{status: http.StatusForbidden, Code: "permission_denied", Detail: "API key is not allowed to ingest"}
	case p.ProjectPaused:
		e.rejected.WithLabelValues(CodeProjectPaused).Inc()
		return apikeys.Principal{}, &apiError{status: http.StatusForbidden, Code: CodeProjectPaused, Detail: "Ingest is paused for this project; resume it in the project settings"}
	}
	return p, nil
}

// keyUse is what the key's last use records about r: the SDK (the first
// User-Agent product, e.g. "apilenss/0.5.0") and, when ingest.record_key_ip
// is on, the peer address of the connection. Forwarding headers are not
// believed: they are client-controlled.
func (e *Edge) keyUse(r *http.Request) apikeys.Use {
	u := apikeys.Use{}
	if f := strings.Fields(r.UserAgent()); len(f) > 0 {
		u.SDK = f[0]
	}
	if e.cfg.RecordKeyIP {
		u.IP = peerIP(r.RemoteAddr)
	}
	return u
}

// peerIP parses "ip:port", "[ipv6]:port" or a bare IP; the zero Addr when
// it cannot.
func peerIP(addr string) netip.Addr {
	if host, _, err := net.SplitHostPort(addr); err == nil {
		addr = host
	}
	ip, err := netip.ParseAddr(addr)
	if err != nil {
		return netip.Addr{}
	}
	return ip.Unmap().WithZone("")
}

// readBody returns the decompressed request body, enforcing the size limit
// on both the wire bytes and the decompressed bytes (zip-bomb guard).
func (e *Edge) readBody(w http.ResponseWriter, r *http.Request) ([]byte, *apiError) {
	limit := e.cfg.MaxBodyBytes
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	var reader io.Reader = r.Body
	switch enc := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Encoding"))); enc {
	case "", "identity":
	case "gzip":
		gz, err := gzip.NewReader(r.Body)
		if err != nil {
			return nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "invalid gzip body"}
		}
		defer func() { _ = gz.Close() }()
		reader = gz
	case "zstd":
		zr, err := zstd.NewReader(r.Body, zstd.WithDecoderMaxMemory(uint64(limit)) /* #nosec G115 -- limit validated > 0 */, zstd.WithDecoderConcurrency(1))
		if err != nil {
			return nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "invalid zstd body"}
		}
		defer zr.Close()
		reader = zr
	default:
		return nil, &apiError{status: http.StatusUnsupportedMediaType, Code: "unsupported_encoding", Detail: "Content-Encoding must be gzip, zstd or identity"}
	}
	body, err := io.ReadAll(io.LimitReader(reader, limit+1))
	var maxErr *http.MaxBytesError
	switch {
	case errors.As(err, &maxErr) || int64(len(body)) > limit:
		return nil, &apiError{status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Detail: fmt.Sprintf("body exceeds %d bytes", limit)}
	case err != nil:
		return nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "could not read body"}
	}
	return body, nil
}

func mediaType(r *http.Request) string {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil {
		return ""
	}
	return mt
}

// decodeJSON parses a v1 JSON body and returns its decompressed size.
func (e *Edge) decodeJSON(w http.ResponseWriter, r *http.Request, v any) (int, *apiError) {
	if mt := mediaType(r); mt != "" && mt != "application/json" {
		return 0, &apiError{status: http.StatusUnsupportedMediaType, Code: "unsupported_media_type", Detail: "Content-Type must be application/json"}
	}
	body, aerr := e.readBody(w, r)
	if aerr != nil {
		return 0, aerr
	}
	if aerr := e.checkJSONObjects(body); aerr != nil {
		return 0, aerr
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(v); err != nil {
		return 0, errValidation("invalid JSON: %v", err)
	}
	return len(body), nil
}

// submitError maps sink errors to retryable HTTP responses.
func (e *Edge) submitError(err error) *apiError {
	switch {
	case errors.Is(err, pipeline.ErrOverloaded):
		return errUnavailable("Ingest is overloaded, retry later")
	case errors.Is(err, pipeline.ErrClosed):
		return errUnavailable("Ingest is shutting down, retry later")
	default:
		e.logger.Error("sink rejected batch", "error", err)
		return errUnavailable("Could not store records, retry later")
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
