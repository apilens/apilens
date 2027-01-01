package ingest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/valkey-io/valkey-go"
)

// Idempotent ingest calls. An SDK names each batch with a key it reuses on
// every retry of that batch (header Idempotency-Key, or ?idempotency_key=
// for the browser SDK, whose calls avoid custom headers). The edge claims
// the key before handling the call and, when the call succeeds, keeps its
// response for idempotencyTTL: a repeat gets that response again and stores
// nothing, so a retry after a lost response never counts a request twice.
// A repeat while the first call is still being handled gets 409
// idempotency_conflict with Retry-After; a call that did not succeed
// releases its key, so its retry is handled normally.
//
// Keys are scoped by the credential the call presents (hashed), so two
// projects cannot collide and a key is never looked up before the call is
// authenticated by its handler. Without Valkey, or when it fails, calls are
// handled as if they carried no key (fail open).

const (
	// IdempotencyHeader names the batch key header.
	IdempotencyHeader = "Idempotency-Key"
	// idempotencyParam is the query parameter form, for the browser SDK.
	idempotencyParam = "idempotency_key"
	// IdempotencyKeyPrefix prefixes the Valkey key of a claimed batch key.
	IdempotencyKeyPrefix = "apilens:ingest:idem:"

	// idempotencyTTL is how long a successful call's response is kept.
	idempotencyTTL = 24 * time.Hour
	// idempotencyPendingTTL bounds a claim whose call never finished (the
	// process died); it outlasts server.write_timeout.
	idempotencyPendingTTL = 2 * time.Minute
	// idempotencyMaxBody is the largest response body kept; a larger one
	// (never seen from the ingest routes) releases the key instead.
	idempotencyMaxBody = 64 << 10
	// idempotencyTimeout bounds each Valkey call.
	idempotencyTimeout = 500 * time.Millisecond
	// idempotencyLogEvery bounds how often an unavailable store is logged.
	idempotencyLogEvery = time.Minute

	idempotencyPending = "pending"
)

var idempotencyKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// ErrIdempotencyPending means another call holding the same key is still
// being handled.
var ErrIdempotencyPending = errors.New("ingest: idempotency key in flight")

// IdempotencyStore claims batch keys and keeps the responses of successful
// calls.
type IdempotencyStore interface {
	// Claim claims key. It returns the kept response of a call that already
	// succeeded (claimed false), ErrIdempotencyPending while such a call is
	// in flight, or claimed true when the caller now holds the key.
	Claim(ctx context.Context, key string) (claimed bool, kept []byte, err error)
	// Complete keeps the response of the call holding key.
	Complete(ctx context.Context, key string, response []byte) error
	// Release gives key up, so its retry is handled.
	Release(ctx context.Context, key string) error
}

// WithIdempotency makes the edge honour batch keys with store; nil ignores
// them.
func (e *Edge) WithIdempotency(store IdempotencyStore) *Edge {
	e.idempotency = store
	return e
}

// keptResponse is a successful call's response as kept.
type keptResponse struct {
	Status int         `json:"status"`
	Header http.Header `json:"header"`
	Body   []byte      `json:"body"`
}

// idempotent wraps an ingest handler with batch key handling.
func (e *Edge) idempotent(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw := r.Header.Get(IdempotencyHeader)
		if raw == "" {
			raw = r.URL.Query().Get(idempotencyParam)
		}
		if raw == "" || e.idempotency == nil {
			next(w, r)
			return
		}
		if !idempotencyKeyPattern.MatchString(raw) {
			writeJSON(w, http.StatusBadRequest, &apiError{Code: "validation_error", Detail: IdempotencyHeader + " must be 1 to 128 letters, digits, '-' or '_'"})
			return
		}
		cred := credential(r)
		if cred == "" {
			// The handler answers 401; there is nothing to scope the key by.
			next(w, r)
			return
		}
		key := idempotencyKey(cred, r.URL.Path, raw)
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), idempotencyTimeout)
		claimed, kept, err := e.idempotency.Claim(ctx, key)
		cancel()
		switch {
		case errors.Is(err, ErrIdempotencyPending):
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusConflict, &apiError{Code: "idempotency_conflict", Detail: "a call with this " + IdempotencyHeader + " is still being handled; retry shortly"})
			return
		case err != nil:
			e.warnIdempotency(err)
			next(w, r)
			return
		case !claimed:
			var resp keptResponse
			if err := json.Unmarshal(kept, &resp); err == nil && resp.Status != 0 {
				e.idempotentReplays.Inc()
				for k, v := range resp.Header {
					w.Header()[k] = v
				}
				w.Header().Set("Idempotent-Replayed", "true")
				w.WriteHeader(resp.Status)
				_, _ = w.Write(resp.Body)
				return
			}
			// An unreadable kept response: handle the call again.
			next(w, r)
			return
		}

		rec := &recordingWriter{ResponseWriter: w, status: http.StatusOK}
		next(rec, r)
		ctx, cancel = context.WithTimeout(context.WithoutCancel(r.Context()), idempotencyTimeout)
		defer cancel()
		if rec.status >= 200 && rec.status < 300 && rec.body.Len() <= idempotencyMaxBody {
			header := http.Header{}
			for k, v := range w.Header() {
				header[k] = v
			}
			data, _ := json.Marshal(keptResponse{Status: rec.status, Header: header, Body: rec.body.Bytes()})
			if err := e.idempotency.Complete(ctx, key, data); err != nil {
				e.warnIdempotency(err)
			}
			return
		}
		if err := e.idempotency.Release(ctx, key); err != nil {
			e.warnIdempotency(err)
		}
	}
}

// credential is the API key a call presents, in any of the forms the
// handlers accept.
func credential(r *http.Request) string {
	if raw := strings.TrimSpace(r.Header.Get("X-API-Key")); raw != "" {
		return raw
	}
	if auth := r.Header.Get("Authorization"); len(auth) > 7 && strings.EqualFold(auth[:7], "bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return strings.TrimSpace(r.URL.Query().Get("key"))
}

// idempotencyKey scopes a batch key by credential and route; the
// credential is hashed so no key is kept in Valkey.
func idempotencyKey(cred, path, key string) string {
	sum := sha256.Sum256([]byte(cred + "\x00" + path + "\x00" + key))
	return IdempotencyKeyPrefix + hex.EncodeToString(sum[:])
}

func (e *Edge) warnIdempotency(err error) {
	now := e.now().UnixNano()
	last := e.idempotencyLog.Load()
	if (last == 0 || now-last >= int64(idempotencyLogEvery)) && e.idempotencyLog.CompareAndSwap(last, now) {
		e.logger.Warn("idempotency store unavailable; batch keys not honoured", "error", err)
	}
}

// recordingWriter passes a response through and keeps its status and body.
type recordingWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
	body        bytes.Buffer
}

func (w *recordingWriter) WriteHeader(status int) {
	if !w.wroteHeader {
		w.status, w.wroteHeader = status, true
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *recordingWriter) Write(p []byte) (int, error) {
	w.wroteHeader = true
	if w.body.Len() <= idempotencyMaxBody {
		w.body.Write(p)
	}
	return w.ResponseWriter.Write(p)
}

// ValkeyIdempotency is the IdempotencyStore over Valkey.
type ValkeyIdempotency struct {
	client valkey.Client
}

// NewValkeyIdempotency returns an IdempotencyStore over client.
func NewValkeyIdempotency(client valkey.Client) *ValkeyIdempotency {
	return &ValkeyIdempotency{client: client}
}

// Claim implements IdempotencyStore.
func (v *ValkeyIdempotency) Claim(ctx context.Context, key string) (bool, []byte, error) {
	err := v.client.Do(ctx, v.client.B().Set().Key(key).Value(idempotencyPending).Nx().Ex(idempotencyPendingTTL).Build()).Error()
	if err == nil {
		return true, nil, nil
	}
	if !valkey.IsValkeyNil(err) {
		return false, nil, err
	}
	kept, err := v.client.Do(ctx, v.client.B().Get().Key(key).Build()).AsBytes()
	if valkey.IsValkeyNil(err) {
		// Released or expired between the two calls: the caller may retry.
		return false, nil, ErrIdempotencyPending
	}
	if err != nil {
		return false, nil, err
	}
	if string(kept) == idempotencyPending {
		return false, nil, ErrIdempotencyPending
	}
	return false, kept, nil
}

// Complete implements IdempotencyStore.
func (v *ValkeyIdempotency) Complete(ctx context.Context, key string, response []byte) error {
	return v.client.Do(ctx, v.client.B().Set().Key(key).Value(valkey.BinaryString(response)).Ex(idempotencyTTL).Build()).Error()
}

// Release implements IdempotencyStore.
func (v *ValkeyIdempotency) Release(ctx context.Context, key string) error {
	return v.client.Do(ctx, v.client.B().Del().Key(key).Build()).Error()
}
