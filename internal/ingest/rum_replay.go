package ingest

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/replayscrub"
	"github.com/apilens/apilens/internal/features/replaystore"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/server"
)

// Session replay (ADR 0020): POST /v1/rum/replay takes one segment of a
// browser session's recording, a few seconds of DOM snapshots and mutations
// from the browser SDK's replay entry. It is authenticated like POST /v1/rum
// (browser key in the URL, origin on the key's list, text/plain body so the
// browser sends no preflight) and differs in the body:
//
//	{"session_id":"...","segment_id":3,"encoding":"gzip",...}\n
//	<the recorder events, a JSON array, gzip-compressed or plain>
//
// The header line is always plain JSON, so a segment is validated before its
// payload is inflated, and the inflater stops at maxReplayPayloadBytes. The
// recorder events are not parsed: their format belongs to the recorder and
// the player, and the page masked them before they left the browser. The
// one change made to them is the scrubber's (ADR 0023): secrets with a fixed
// shape inside their strings become asterisks before the segment is stored.

const (
	signalRumReplay = "rum_replay"

	maxReplayBodyBytes    = 4 << 20
	maxReplayHeaderBytes  = 4 << 10
	maxReplayPayloadBytes = 20 << 20
	// maxReplaySegments bounds one recording: an hour of 5 second segments is
	// 720, and a public key must not grow a session without bound.
	maxReplaySegments = 4000
	maxReplayEvents   = 1_000_000
)

// ReplayPayloads keeps the recorder events of a segment outside its row
// (ADR 0021); replaystore.Store satisfies it.
type ReplayPayloads interface {
	Put(ctx context.Context, key string, events []byte) error
}

// ReplayScrubber replaces secrets inside the string literals of a segment's
// recorder events, in place and without changing their length (ADR 0023);
// *replayscrub.Scrubber satisfies it.
type ReplayScrubber interface {
	Scrub(events []byte) replayscrub.Hits
}

// WithReplayScrubber scrubs the events of every replay segment before they
// are stored; nil stores them as sent.
func (e *Edge) WithReplayScrubber(s ReplayScrubber) *Edge {
	e.scrubber = s
	return e
}

// WithReplayStore sends the payload of every replay segment to store and
// keeps only its key in the row; nil keeps payloads in ClickHouse.
func (e *Edge) WithReplayStore(store ReplayPayloads) *Edge {
	e.replays = store
	return e
}

// RumReplayHeader is the first line of the body of POST /v1/rum/replay.
type RumReplayHeader struct {
	SessionID    string    `json:"session_id" format:"uuid" doc:"The RUM session the recording belongs to."`
	SegmentID    int       `json:"segment_id" minimum:"0" maximum:"3999" doc:"Number of the segment within the session: 0, 1, 2, ... with no gaps. A segment sent again replaces itself."`
	ReplayType   string    `json:"replay_type" enum:"session,buffer" doc:"session: recorded from the session's start. buffer: kept because an error happened; the recording starts shortly before it."`
	Encoding     string    `json:"encoding" enum:"gzip,identity" doc:"How the payload after the header line is encoded."`
	StartedAt    time.Time `json:"started_at" doc:"Time of the segment's first recorder event (RFC 3339); a segment over 24 hours old is refused."`
	EndedAt      time.Time `json:"ended_at" doc:"Time of the segment's last recorder event (RFC 3339)."`
	Events       int       `json:"events" minimum:"1" doc:"Recorder events in the payload."`
	FullSnapshot bool      `json:"full_snapshot,omitempty" doc:"Whether the segment holds a full DOM snapshot."`
	SDK          string    `json:"sdk,omitempty" doc:"SDK name and version, e.g. apilens-browser-sdk/0.2.0."`
	Environment  string    `json:"environment,omitempty" doc:"Environment of the page; production when empty."`
	Release      string    `json:"release,omitempty" doc:"Release of the front end."`
}

// rumReplayHeader is RumReplayHeader as it is decoded: lenient about the
// timestamps, like every ingest body.
type rumReplayHeader struct {
	SessionID    string   `json:"session_id"`
	SegmentID    int      `json:"segment_id"`
	ReplayType   string   `json:"replay_type"`
	Encoding     string   `json:"encoding"`
	StartedAt    flexTime `json:"started_at"`
	EndedAt      flexTime `json:"ended_at"`
	Events       int      `json:"events"`
	FullSnapshot bool     `json:"full_snapshot"`
	SDK          string   `json:"sdk"`
	Environment  string   `json:"environment"`
	Release      string   `json:"release"`
}

// RumReplayAccepted answers POST /v1/rum/replay.
type RumReplayAccepted struct {
	Accepted int `json:"accepted" doc:"Segments stored: 1."`
}

// splitReplayBody separates the header line of a segment from its payload.
func splitReplayBody(raw []byte) (rumReplayHeader, []byte, *apiError) {
	var h rumReplayHeader
	i := bytes.IndexByte(raw, '\n')
	if i < 0 || i > maxReplayHeaderBytes {
		return h, nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body",
			Detail: fmt.Sprintf("the body must start with one JSON header line of at most %d bytes, then a newline and the payload", maxReplayHeaderBytes)}
	}
	if err := json.Unmarshal(raw[:i], &h); err != nil {
		return h, nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: fmt.Sprintf("invalid JSON header: %v", err)}
	}
	return h, raw[i+1:], nil
}

// maxDeflateRatio is the most deflate can expand its input: a trailer that
// declares more than this times the body is forged.
const maxDeflateRatio = 1032

// declaredReplaySize is the uncompressed size of a segment's payload as the
// request declares it, known before inflating: the payload itself, or the
// size in its gzip trailer (ISIZE), at most maxReplayPayloadBytes. A gzip
// payload without the gzip magic, or whose trailer declares more than
// deflate can produce from it, is refused before it is charged.
func declaredReplaySize(encoding string, payload []byte) (int, *apiError) {
	if encoding == "identity" {
		return len(payload), nil
	}
	// The smallest gzip member: a 10-byte header and an 8-byte trailer.
	if len(payload) < 18 || payload[0] != 0x1f || payload[1] != 0x8b || payload[2] != 8 {
		return 0, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "the payload is not gzip"}
	}
	size := int(min(binary.LittleEndian.Uint32(payload[len(payload)-4:]), maxReplayPayloadBytes))
	if size > len(payload)*maxDeflateRatio {
		return 0, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "the gzip trailer declares more than the payload can hold"}
	}
	return size, nil
}

// inflateReplayPayload returns the recorder events of a segment as plain
// JSON text. It never produces more than maxReplayPayloadBytes: a small
// compressed body must not expand without bound. Gzip events must inflate
// to exactly the size their trailer declares (declaredReplaySize, which the
// segment is charged), so that several members cannot understate it.
func inflateReplayPayload(encoding string, payload []byte) ([]byte, *apiError) {
	tooLarge := &apiError{status: http.StatusRequestEntityTooLarge, Code: "payload_too_large",
		Detail: fmt.Sprintf("the segment exceeds %d bytes uncompressed", maxReplayPayloadBytes)}
	if encoding == "identity" {
		if len(payload) > maxReplayPayloadBytes {
			return nil, tooLarge
		}
		return payload, nil
	}
	zr, err := gzip.NewReader(bytes.NewReader(payload))
	if err != nil {
		return nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "the payload is not gzip"}
	}
	defer func() { _ = zr.Close() }()
	out, err := io.ReadAll(io.LimitReader(zr, maxReplayPayloadBytes+1))
	switch {
	case err != nil:
		return nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "the payload is not valid gzip"}
	case len(out) > maxReplayPayloadBytes:
		return nil, tooLarge
	case len(out) != int(binary.LittleEndian.Uint32(payload[len(payload)-4:])):
		return nil, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "the payload's gzip size does not match its contents"}
	}
	return out, nil
}

func (e *Edge) handleRumReplay(w http.ResponseWriter, r *http.Request) {
	const signal = signalRumReplay
	p, aerr := e.authenticateRum(r)
	allowRumOrigin(w, r)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}

	if mt := mediaType(r); mt != "" && mt != "text/plain" && mt != "application/octet-stream" {
		e.fail(w, signal, &apiError{status: http.StatusUnsupportedMediaType, Code: "unsupported_media_type", Detail: "Content-Type must be text/plain or application/octet-stream"})
		return
	}
	if enc := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Encoding"))); enc != "" && enc != "identity" {
		e.fail(w, signal, &apiError{status: http.StatusUnsupportedMediaType, Code: "unsupported_encoding", Detail: "Compress the payload and name it in the header line's encoding, not in Content-Encoding"})
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxReplayBodyBytes))
	var maxErr *http.MaxBytesError
	switch {
	case errors.As(err, &maxErr):
		e.fail(w, signal, &apiError{status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Detail: fmt.Sprintf("body exceeds %d bytes", maxReplayBodyBytes)})
		return
	case err != nil:
		e.fail(w, signal, &apiError{status: http.StatusBadRequest, Code: "invalid_body", Detail: "could not read body"})
		return
	}
	head, packed, aerr := splitReplayBody(raw)
	if aerr != nil {
		e.fail(w, signal, aerr)
		return
	}

	appID := p.AppIDs[0]
	idents, envs := []string{appID.String()}, []string{environment(head.Environment)}
	env := envs[0]
	t := newTally(signal, p.ProjectID)
	defer e.flushStats(r.Context(), t)
	invalid := func(aerr *apiError) {
		e.rejectRecordsFor(r.Context(), p.ProjectID, signal, idents, ReasonInvalid, t)
		e.fail(w, signal, aerr)
	}

	now := e.now()
	session, err := uuid.Parse(strings.TrimSpace(head.SessionID))
	switch {
	case err != nil:
		invalid(errValidation("session_id must be a UUID"))
		return
	case head.SegmentID < 0 || head.SegmentID >= maxReplaySegments:
		invalid(errValidation("segment_id must be 0 to %d", maxReplaySegments-1))
		return
	case head.ReplayType != "session" && head.ReplayType != "buffer":
		invalid(errValidation("replay_type must be session or buffer"))
		return
	case head.Encoding != "gzip" && head.Encoding != "identity":
		invalid(errValidation("encoding must be gzip or identity"))
		return
	case head.Events < 1 || head.Events > maxReplayEvents:
		invalid(errValidation("events must be 1 to %d", maxReplayEvents))
		return
	case !validRumTimestamp(head.StartedAt.Time, now) || !validRumTimestamp(head.EndedAt.Time, now):
		invalid(errValidation("started_at or ended_at is missing or out of range"))
		return
	case head.EndedAt.Before(head.StartedAt.Time):
		invalid(errValidation("ended_at is before started_at"))
		return
	}
	// Before the payload is inflated and validated, so that a project over
	// its quota costs no inflation. The charge is the size the payload
	// declares, which inflateReplayPayload holds it to.
	size, aerr := declaredReplaySize(head.Encoding, packed)
	if aerr != nil {
		invalid(aerr)
		return
	}
	if aerr := e.admitRum(r, p, 1, size, t); aerr != nil {
		e.rejectRecords(r.Context(), p.ProjectID, signal, idents, t)
		e.fail(w, signal, aerr)
		return
	}
	payload, aerr := inflateReplayPayload(head.Encoding, packed)
	if aerr != nil {
		invalid(aerr)
		return
	}
	if trimmed := bytes.TrimSpace(payload); len(trimmed) == 0 || trimmed[0] != '[' || !json.Valid(trimmed) {
		invalid(errValidation("the payload must be a JSON array of recorder events"))
		return
	}
	// The key names its one app; this checks that the app still exists and
	// that the key may send for the environment.
	if _, aerr := e.resolveBatch(r.Context(), signal, p, nil, idents, envs, false, t); aerr != nil {
		e.fail(w, signal, aerr)
		return
	}

	// After admission, so that a segment that is turned away costs no scan,
	// and before the row and the object are built, so that neither store
	// ever holds what was replaced.
	if e.scrubber != nil {
		for rule, n := range e.scrubber.Scrub(payload) {
			e.replayScrubbed.WithLabelValues(rule).Add(float64(n))
		}
	}

	// After the scrubber, so the search columns never hold what it replaced.
	clicks, console := replayIndex(payload)

	browser, version, osName, device := reduceUserAgent(r.UserAgent())
	row := pipeline.RumReplaySegmentRow{
		ProjectID:       p.ProjectID,
		AppID:           appID,
		Environment:     env,
		SessionID:       session,
		SegmentID:       uint32(head.SegmentID),
		FirstTimestamp:  head.StartedAt.Time,
		LastTimestamp:   head.EndedAt.Time,
		EventCount:      uint32(head.Events),
		SizeBytes:       uint64(len(payload)),
		HasFullSnapshot: head.FullSnapshot,
		ReplayType:      head.ReplayType,
		Clicks:          clicks,
		Console:         console,
		Release:         release(head.Release),
		SDKName:         truncate(strings.TrimSpace(head.SDK), maxRumSDKChars),
		Origin:          truncate(strings.ToLower(strings.TrimSpace(r.Header.Get("Origin"))), maxShortFieldChars),
		BrowserName:     browser,
		BrowserVersion:  version,
		OSName:          osName,
		DeviceType:      device,
	}
	if e.replays != nil {
		// The object first: a row must never name an object that is not
		// there. An object whose row is then lost is removed by retention.
		row.PayloadKey = replaystore.SegmentKey(row.ProjectID, row.FirstTimestamp, row.SessionID, row.SegmentID)
		if err := e.replays.Put(r.Context(), row.PayloadKey, payload); err != nil {
			e.logger.ErrorContext(r.Context(), "replay object store put failed", "error", err)
			e.records.WithLabelValues(signal, "failed").Inc()
			t.reject(appID, ReasonStorageUnavailable, 1)
			e.fail(w, signal, errUnavailable("Could not store the recording, retry later"))
			return
		}
	} else {
		row.Payload = string(payload)
	}
	if err := e.sink.SubmitRumReplaySegments(r.Context(), []pipeline.RumReplaySegmentRow{row}); err != nil {
		e.records.WithLabelValues(signal, "failed").Inc()
		t.reject(appID, ReasonStorageUnavailable, 1)
		e.fail(w, signal, e.submitError(err))
		return
	}
	t.accept(appID, env)
	e.records.WithLabelValues(signal, "accepted").Inc()
	e.batches.WithLabelValues(signal, "200").Inc()
	writeJSON(w, http.StatusOK, RumReplayAccepted{Accepted: 1})
}

// addRumReplayOperation documents POST /v1/rum/replay.
func addRumReplayOperation(oapi *huma.OpenAPI, errBody *huma.Schema) {
	reg := oapi.Components.Schemas
	// The header line is not a JSON body of its own; its schema is registered
	// so that the description of the body can name it.
	reg.Schema(reflect.TypeFor[RumReplayHeader](), true, "")
	accepted := reg.Schema(reflect.TypeFor[RumReplayAccepted](), true, "")
	errResp := func(desc string) *huma.Response {
		return &huma.Response{Description: desc, Content: map[string]*huma.MediaType{"application/json": {Schema: errBody}}}
	}
	body := &huma.Schema{Type: "string", Format: "binary",
		Description: "One JSON header line (schema RumReplayHeader), a newline, then the recorder events: a JSON array, gzip-compressed or plain as the header's `encoding` says."}
	oapi.AddOperation(&huma.Operation{
		OperationID: "ingest-rum-replay",
		Method:      http.MethodPost,
		Path:        "/v1/rum/replay",
		Summary:     "Send one segment of a session replay",
		Description: "Sent by the browser SDK's replay entry, only by apps that turn session replay on (ADR 0020): a few " +
			"seconds of one session's recording. The body is one JSON header line, a newline and the recorder events, " +
			"sent as `text/plain` so that the browser makes no CORS preflight. The request is limited to 4 MiB and the " +
			"events to 20 MiB uncompressed. Segments of a session are numbered from 0 with no gaps; a segment sent again " +
			"replaces itself. Text, inputs and media are masked in the browser before they leave it; the events are stored " +
			"as sent except that card numbers, tokens and the patterns the install configured are replaced with asterisks " +
			"inside their strings (ADR 0023). The key, the `Origin` check, the reduced `User-Agent` and the quota are those of `POST /v1/rum`.",
		Tags:     []string{server.TagIngest},
		Security: []map[string][]string{{SchemeBrowserKey: {}}},
		RequestBody: &huma.RequestBody{Required: true, Content: map[string]*huma.MediaType{
			"text/plain":               {Schema: body},
			"application/octet-stream": {Schema: body},
		}},
		Responses: map[string]*huma.Response{
			"200": {Description: "Stored", Content: map[string]*huma.MediaType{"application/json": {Schema: accepted}}},
			"400": errResp("No header line, a header that is not JSON, or a payload that is not what `encoding` says"),
			"401": errResp("Missing or invalid key"),
			"403": errResp("Not a browser key (permission_denied), the origin is not on its list (origin_not_allowed), ingest is paused (project_paused) or the key is pinned to other environments (environment_not_allowed)"),
			"413": errResp("Request over 4 MiB, or events over 20 MiB uncompressed"),
			"415": errResp("Content-Type is not text/plain or application/octet-stream, or Content-Encoding is set"),
			"422": errResp("A header field is invalid, or the payload is not a JSON array"),
			"429": errResp("Project quota, key rate limit or client IP rate limit exceeded, or too many invalid keys from this address; retry after Retry-After"),
			"503": errResp("Temporarily unavailable; retry after Retry-After"),
		},
	})
}
