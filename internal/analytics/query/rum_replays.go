package query

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"

	"github.com/apilens/apilens/internal/features/replaystore"
)

// Session replay reads (ADR 0020). A replay is the recording of one RUM
// session, stored as numbered segments in rum_replay_segments. The list and
// the detail read the segments' metadata columns only; the recorder events
// (the payload column) are read by the segments endpoint alone, a few
// segments at a time.
//
// The table is a ReplacingMergeTree: a segment sent twice is two rows until
// the parts merge, so every read is FINAL.

const (
	// rumReplaysMax bounds the recordings listed.
	rumReplaysMax = 100
	// rumReplayEventsMax bounds the session events returned with one recording.
	rumReplayEventsMax = 2000
	// rumReplayLiveWindow is how recently a recording's last segment must have
	// arrived for it to count as live: the recorder sends one every 5 seconds.
	rumReplayLiveWindow = 30 * time.Second
	// rumSessionMaxLife is the longest a RUM session lasts: its events lie
	// within this of any moment of its recording.
	rumSessionMaxLife = 4 * time.Hour
	// rumReplayPageBytes is the inflated size one page of segments stays under.
	// One segment is returned whatever it weighs.
	rumReplayPageBytes = 4 << 20
	// rumReplayPageSegments bounds the segments in one page.
	rumReplayPageSegments = 200
)

// rumReplay is one recording, summed over its segments.
type rumReplay struct {
	SessionID      string    `json:"session_id" format:"uuid" doc:"The RUM session the recording belongs to; also the recording's id."`
	AppID          string    `json:"app_id" format:"uuid" doc:"App the browser key belongs to."`
	Environment    string    `json:"environment" doc:"Environment the browser reported."`
	ReplayType     string    `json:"replay_type" enum:"session,buffer" doc:"session: recorded from the start of the session. buffer: kept only because an error happened; it starts one to two minutes before the error."`
	StartedAt      time.Time `json:"started_at" doc:"Time of the first recorded event."`
	EndedAt        time.Time `json:"ended_at" doc:"Time of the last recorded event so far."`
	DurationMs     int64     `json:"duration_ms" doc:"ended_at minus started_at, in milliseconds."`
	Segments       uint64    `json:"segments" doc:"Segments stored."`
	RecorderEvents uint64    `json:"recorder_events" doc:"Recorder events over the segments: snapshots, DOM changes, pointer moves, scrolls and inputs."`
	SizeBytes      uint64    `json:"size_bytes" doc:"Size of the recording as JSON, before the storage codec."`
	Playable       bool      `json:"playable" doc:"Whether the recording can be played: segment 0 is stored and no segment after it is missing."`
	Live           bool      `json:"live" doc:"Whether the last segment arrived in the last 30 seconds: the session is probably still open."`
	Release        string    `json:"release,omitempty" doc:"Release of the browser app, when the SDK was given one."`
	BrowserName    string    `json:"browser_name,omitempty" doc:"Browser family, from the User-Agent."`
	BrowserVersion string    `json:"browser_version,omitempty" doc:"Browser major version."`
	OSName         string    `json:"os_name,omitempty" doc:"Operating system family."`
	DeviceType     string    `json:"device_type,omitempty" doc:"desktop, mobile, tablet or bot."`
	Views          uint64    `json:"views" doc:"Page views of the session."`
	Calls          uint64    `json:"calls" doc:"fetch and XMLHttpRequest calls of the session."`
	FailedCalls    uint64    `json:"failed_calls" doc:"Calls that got no response or a 4xx or 5xx status."`
	Errors         uint64    `json:"errors" doc:"Errors of the session."`
	FirstView      string    `json:"first_view,omitempty" doc:"Route template of the first page view."`
	FirstPath      string    `json:"first_path,omitempty" doc:"Path of the first page view."`

	Match *rumReplayMatch `json:"match,omitempty" doc:"Only when the list was searched: the earliest click or console line of the recording that matched, in the window."`
}

// rumReplayMatch is where in a recording a search matched (ADR 0024).
type rumReplayMatch struct {
	Kind     string    `json:"kind" enum:"click,console" doc:"click: a click matched. console: a console line matched."`
	At       time.Time `json:"at" doc:"When the click or the line happened."`
	OffsetMs int64     `json:"offset_ms" doc:"at minus the recording's started_at, in milliseconds: where to open the player."`
	Target   string    `json:"target,omitempty" doc:"For a click: the element, as a selector."`
	Level    string    `json:"level,omitempty" doc:"For a console line: its level."`
	Text     string    `json:"text,omitempty" doc:"For a click: what the element said, when text is not masked. For a console line: the message."`
}

// Search filters over the clicks and console lines the ingest role copied
// out of each segment (ADR 0024). Both are conditions on one segment row.
const (
	rumReplayClickCond   = `arrayExists((a, b) -> positionCaseInsensitiveUTF8(a, ?) > 0 OR positionCaseInsensitiveUTF8(b, ?) > 0, click_target, click_text)`
	rumReplayConsoleCond = `arrayExists((l, m) -> (? = '' OR l = ?) AND positionCaseInsensitiveUTF8(m, ?) > 0, console_level, console_message)`
)

// rumReplaySearch is the search part of a list request.
type rumReplaySearch struct {
	click, console, level string
}

func (q rumReplaySearch) active() bool       { return q.click != "" || q.hasConsole() }
func (q rumReplaySearch) hasConsole() bool   { return q.console != "" || q.level != "" }
func (q rumReplaySearch) clickArgs() []any   { return []any{q.click, q.click} }
func (q rumReplaySearch) consoleArgs() []any { return []any{q.level, q.level, q.console} }

// having is the condition on a session's segments in the window: with both
// filters the click and the line may be in different segments.
func (q rumReplaySearch) having() (string, []any) {
	var (
		parts []string
		args  []any
	)
	if q.click != "" {
		parts = append(parts, "countIf("+rumReplayClickCond+") > 0")
		args = append(args, q.clickArgs()...)
	}
	if q.hasConsole() {
		parts = append(parts, "countIf("+rumReplayConsoleCond+") > 0")
		args = append(args, q.consoleArgs()...)
	}
	return strings.Join(parts, " AND "), args
}

// rumReplaySearchTerm trims one search filter and refuses one too short to
// mean anything.
func rumReplaySearchTerm(name, v string) (string, error) {
	v = strings.TrimSpace(v)
	if n := utf8.RuneCountInString(v); v != "" && n < 2 {
		return "", huma.Error422UnprocessableEntity(name + " must be at least 2 characters")
	}
	return v, nil
}

// rumReplayMatches sets Match on each recording: its earliest matching click
// or console line in the window.
func (s *Service) rumReplayMatches(ctx context.Context, project uuid.UUID, q rumReplaySearch, from, to time.Time, replays []rumReplay) error {
	if !q.active() || len(replays) == 0 {
		return nil
	}
	at := map[string]*rumReplay{}
	ids := make([]uuid.UUID, 0, len(replays))
	for i := range replays {
		at[replays[i].SessionID] = &replays[i]
		ids = append(ids, uuid.MustParse(replays[i].SessionID))
	}
	const scope = ` WHERE project_id = ? AND session_id IN (?) AND first_timestamp >= ? AND first_timestamp < ? AND `
	var (
		parts []string
		args  []any
	)
	if q.click != "" {
		parts = append(parts, `SELECT session_id, 'click' AS kind, c.1 AS at, c.2 AS target, '' AS level, c.3 AS text `+
			`FROM rum_replay_segments FINAL ARRAY JOIN arrayZip(click_at, click_target, click_text) AS c`+scope+
			`(positionCaseInsensitiveUTF8(c.2, ?) > 0 OR positionCaseInsensitiveUTF8(c.3, ?) > 0)`)
		args = append(append(args, project, ids, from, to), q.clickArgs()...)
	}
	if q.hasConsole() {
		parts = append(parts, `SELECT session_id, 'console' AS kind, c.1 AS at, '' AS target, toString(c.2) AS level, c.3 AS text `+
			`FROM rum_replay_segments FINAL ARRAY JOIN arrayZip(console_at, console_level, console_message) AS c`+scope+
			`(? = '' OR c.2 = ?) AND positionCaseInsensitiveUTF8(c.3, ?) > 0`)
		args = append(append(args, project, ids, from, to), q.consoleArgs()...)
	}
	rows, err := s.ch.Query(ctx, `SELECT session_id, kind, at, target, level, text FROM (`+strings.Join(parts, ` UNION ALL `)+
		`) ORDER BY at, kind LIMIT 1 BY session_id`, args...)
	if err != nil {
		return internalError("rum replay matches", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			session uuid.UUID
			m       rumReplayMatch
		)
		if err := rows.Scan(&session, &m.Kind, &m.At, &m.Target, &m.Level, &m.Text); err != nil {
			return internalError("rum replay matches scan", err)
		}
		if r := at[session.String()]; r != nil {
			m.At = m.At.UTC()
			m.OffsetMs = max(m.At.Sub(r.StartedAt).Milliseconds(), 0)
			r.Match = &m
		}
	}
	if err := rows.Err(); err != nil {
		return internalError("rum replay matches rows", err)
	}
	return nil
}

// rumReplayColumns aggregates the segments of each session into a rumReplay,
// in the order scanRumReplay reads.
const rumReplayColumns = `session_id, any(app_id), any(environment), any(replay_type), min(first_timestamp) AS started, ` +
	`max(last_timestamp) AS ended, max(received_at) AS received, count() AS segments, sum(event_count), sum(size_bytes), ` +
	`min(segment_id) AS lowest, max(segment_id) AS highest, any(release), any(browser_name), any(browser_version), ` +
	`any(os_name), any(device_type)`

type rumReplayScanner interface{ Scan(dest ...any) error }

func scanRumReplay(rows rumReplayScanner, now time.Time) (rumReplay, error) {
	var (
		r                rumReplay
		session, app     uuid.UUID
		received         time.Time
		events           uint64
		lowest, highest  uint32
		started, stopped time.Time
	)
	err := rows.Scan(&session, &app, &r.Environment, &r.ReplayType, &started, &stopped, &received, &r.Segments, &events,
		&r.SizeBytes, &lowest, &highest, &r.Release, &r.BrowserName, &r.BrowserVersion, &r.OSName, &r.DeviceType)
	if err != nil {
		return r, err
	}
	r.SessionID, r.AppID = session.String(), app.String()
	r.StartedAt, r.EndedAt = started.UTC(), stopped.UTC()
	r.DurationMs = max(stopped.Sub(started).Milliseconds(), 0)
	r.RecorderEvents = events
	r.Playable = lowest == 0 && r.Segments == uint64(highest)+1
	r.Live = now.Sub(received) < rumReplayLiveWindow
	return r, nil
}

// rumReplaySessionCounts fills the session's event counts and first view from
// rum_events. between bounds the scan to the days the recordings cover.
func (s *Service) rumReplaySessionCounts(ctx context.Context, project uuid.UUID, replays []rumReplay) error {
	if len(replays) == 0 {
		return nil
	}
	at := map[string]*rumReplay{}
	ids := make([]uuid.UUID, 0, len(replays))
	from, to := replays[0].StartedAt, replays[0].EndedAt
	for i := range replays {
		r := &replays[i]
		at[r.SessionID] = r
		ids = append(ids, uuid.MustParse(r.SessionID))
		if r.StartedAt.Before(from) {
			from = r.StartedAt
		}
		if r.EndedAt.After(to) {
			to = r.EndedAt
		}
	}
	// A buffer recording starts minutes into its session, and a session's
	// events can come hours before its first recorded one: the session's
	// longest life (4 hours) on each side covers both.
	rows, err := s.ch.Query(ctx,
		`SELECT session_id, countIf(type = 'view'), countIf(type = 'resource'), `+
			`countIf(type = 'resource' AND (status_code = 0 OR status_code >= 400)), countIf(type = 'error'), `+
			`argMinIf(view_name, timestamp, type = 'view'), argMinIf(view_path, timestamp, type = 'view') `+
			`FROM rum_events WHERE project_id = ? AND session_id IN (?) AND timestamp >= ? AND timestamp < ? GROUP BY session_id`,
		project, ids, from.Add(-rumSessionMaxLife), to.Add(rumSessionMaxLife))
	if err != nil {
		return internalError("rum replay session counts", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			session                      uuid.UUID
			views, calls, failed, errors uint64
			name, path                   string
		)
		if err := rows.Scan(&session, &views, &calls, &failed, &errors, &name, &path); err != nil {
			return internalError("rum replay session counts scan", err)
		}
		if r := at[session.String()]; r != nil {
			r.Views, r.Calls, r.FailedCalls, r.Errors, r.FirstView, r.FirstPath = views, calls, failed, errors, name, path
		}
	}
	if err := rows.Err(); err != nil {
		return internalError("rum replay session counts rows", err)
	}
	return nil
}

type rumReplaysInput struct {
	RangeInput
	WindowInput
	App          string `query:"app" format:"uuid" doc:"Only recordings of this app; empty means every app of the project. An app of another project matches nothing."`
	Click        string `query:"click" maxLength:"100" doc:"Only recordings with a click in the window whose element (a selector such as button#pay) or text contains this, ignoring case. At least 2 characters. Text is searchable only where the app does not mask it."`
	Console      string `query:"console" maxLength:"100" doc:"Only recordings with a console line in the window whose message contains this, ignoring case. At least 2 characters. Console output is recorded only by apps that turned it on."`
	ConsoleLevel string `query:"console_level" enum:"log,info,warn,error,debug" doc:"Only console lines of this level. Alone it finds the recordings that printed anything at that level."`
	Sort         string `query:"sort" enum:"started,duration,errors" default:"started" doc:"Order of the recordings: started (the latest started first), duration (the longest first) or errors (the most errors in the session first). Ties are broken by the latest started."`
	Limit        int    `query:"limit" minimum:"1" maximum:"100" default:"50" doc:"Most recordings to list."`
	Offset       int    `query:"offset" minimum:"0" maximum:"10000" default:"0" doc:"Recordings to skip, in the same order, for paging. Past the end answers no recordings and the real total."`
}

type rumReplaysOutput struct {
	Body struct {
		Range   string      `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From    time.Time   `json:"from" doc:"Start of the window (inclusive)."`
		To      time.Time   `json:"to" doc:"End of the window (exclusive)."`
		Replays []rumReplay `json:"replays" nullable:"false" doc:"One page of the recordings with a segment in the window, in the order sort names. Each one is summed over all of its segments, also those outside the window."`
		Total   uint64      `json:"total" doc:"Recordings with a segment in the window that match, over every page."`
		More    bool        `json:"more" doc:"Whether recordings follow this page: ask again with offset moved by the number listed."`
	}
}

// RumReplayPath names one recording. It is exported so Huma reads its fields
// where it is embedded.
type RumReplayPath struct {
	ProjectInput
	SessionID string `path:"session_id" format:"uuid" doc:"The RUM session of the recording."`
}

// rumReplaySegment is one stored segment, without its recorder events.
type rumReplaySegment struct {
	SegmentID       uint32    `json:"segment_id" doc:"Number of the segment in its recording, from 0."`
	StartedAt       time.Time `json:"started_at" doc:"Time of the segment's first recorder event."`
	EndedAt         time.Time `json:"ended_at" doc:"Time of its last recorder event."`
	Events          uint32    `json:"events" doc:"Recorder events in the segment."`
	SizeBytes       uint64    `json:"size_bytes" doc:"Size of the segment as JSON."`
	HasFullSnapshot bool      `json:"has_full_snapshot" doc:"Whether the segment holds a full snapshot of the DOM: a point playback can start from."`
}

// rumReplayEvent is one event of the recording's session, for the timeline
// next to the player.
type rumReplayEvent struct {
	Timestamp  time.Time `json:"timestamp" doc:"When the browser saw the event."`
	Type       string    `json:"type" enum:"view,resource,error" doc:"view: a page view. resource: a fetch or XMLHttpRequest call. error: an error."`
	ViewID     string    `json:"view_id" format:"uuid" doc:"Page view the event belongs to."`
	ViewName   string    `json:"view_name" doc:"Route template of that page view."`
	ViewPath   string    `json:"view_path" doc:"Path of that page view."`
	Method     string    `json:"method,omitempty" doc:"HTTP method of a call."`
	URLHost    string    `json:"url_host,omitempty" doc:"Host a call went to."`
	URLPath    string    `json:"url_path,omitempty" doc:"Path a call went to."`
	StatusCode uint16    `json:"status_code,omitempty" doc:"Status a call got; absent when it got no response."`
	DurationMs float64   `json:"duration_ms,omitempty" doc:"How long a call took, in milliseconds."`
	TraceID    string    `json:"trace_id,omitempty" doc:"Trace of the API request a call caused, when the SDK propagated one."`
	ErrorType  string    `json:"error_type,omitempty" doc:"Class of an error."`
	Message    string    `json:"message,omitempty" doc:"Message of an error."`
	Handled    bool      `json:"handled,omitempty" doc:"Whether the app caught the error and reported it itself."`
}

type rumReplayOutput struct {
	Body struct {
		Replay       rumReplay          `json:"replay" doc:"The recording."`
		Segments     []rumReplaySegment `json:"segments" nullable:"false" doc:"The stored segments, in order."`
		Events       []rumReplayEvent   `json:"events" nullable:"false" doc:"The session's page views, calls and errors in time order: what to show next to the recording."`
		EventsCapped bool               `json:"events_capped" doc:"Whether the session has more events than the 2000 listed."`
	}
}

type rumReplaySegmentsInput struct {
	RumReplayPath
	From  uint32 `query:"from" minimum:"0" default:"0" doc:"First segment number to return."`
	Limit int    `query:"limit" minimum:"1" maximum:"200" default:"200" doc:"Most segments to return; a page also ends at 4 MiB of recorder events."`
}

// rumReplaySegmentEvents is one segment with what the recorder sent in it.
type rumReplaySegmentEvents struct {
	SegmentID uint32          `json:"segment_id" doc:"Number of the segment."`
	Events    json.RawMessage `json:"events" doc:"The recorder events of the segment, as the browser sent them: a JSON array in the recorder's own format, for the player."`
}

type rumReplaySegmentsOutput struct {
	Body struct {
		Segments []rumReplaySegmentEvents `json:"segments" nullable:"false" doc:"Segments from the one asked for on, in order."`
		Next     *uint32                  `json:"next,omitempty" doc:"Segment number to ask for next; absent when no stored segment follows. A live recording gets more: ask again with the last segment number plus one."`
	}
}

func registerRumReplays(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-rum-replays",
		Method:      http.MethodGet,
		Path:        "/api/v1/rum/replays",
		Summary:     "Session replays of the browser app",
		Description: "The recorded sessions of the browser app (ADR 0020), the latest started first unless `sort` says otherwise, " +
			"a page at a time (`limit`, `offset`, with `total` over every page): how long each recording is, " +
			"whether it was recorded from the start or kept because of an error, whether it is still being recorded, and the " +
			"session's page views, calls and errors. A recording is made only by a browser app that turned session replay on in " +
			"the browser SDK. `click`, `console` and `console_level` search inside the recordings (ADR 0024): they keep the " +
			"recordings in which something matching was clicked or printed, and each one then carries `match`, the first place " +
			"it matched. Recordings stored before search existed do not match." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.rumReplays)
	huma.Register(api, huma.Operation{
		OperationID: "get-rum-replay",
		Method:      http.MethodGet,
		Path:        "/api/v1/rum/replays/{session_id}",
		Summary:     "One session replay with its session's events",
		Description: "One recording (ADR 0020): its summary, the index of its stored segments, and the session's page views, " +
			"calls and errors in time order, to show next to the player. The recorder events themselves come from the segments " +
			"operation. Answers 404 when the session has no recording in this project." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.rumReplay)
	huma.Register(api, huma.Operation{
		OperationID: "list-rum-replay-segments",
		Method:      http.MethodGet,
		Path:        "/api/v1/rum/replays/{session_id}/segments",
		Summary:     "Recorder events of a session replay",
		Description: "The recorder events of one recording, segment by segment from the number asked for, as they were " +
			"stored. A page holds at most 4 MiB of events and always at least one segment; next is where the following page " +
			"starts. What was recorded was masked in the browser; the server replaced secrets with a fixed shape (card numbers, " +
			"tokens) with asterisks when it stored the segment and returns it as stored." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.rumReplaySegments)
}

func (s *Service) rumReplays(ctx context.Context, in *rumReplaysInput) (*rumReplaysOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	where += " AND first_timestamp >= ? AND first_timestamp < ?"
	args = append(args, w.from, w.to)
	limit := in.Limit
	if limit < 1 || limit > rumReplaysMax {
		limit = 50
	}
	search := rumReplaySearch{level: in.ConsoleLevel}
	if search.click, err = rumReplaySearchTerm("click", in.Click); err != nil {
		return nil, err
	}
	if search.console, err = rumReplaySearchTerm("console", in.Console); err != nil {
		return nil, err
	}
	if search.active() {
		having, hargs := search.having()
		where += " GROUP BY session_id HAVING " + having
		args = append(args, hargs...)
	}

	out := &rumReplaysOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Replays = w.name, w.from, w.to, []rumReplay{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()

	// The inner query picks the sessions with a segment in the window (and,
	// when searching, with a matching click or console line in it); the
	// outer one sums each over all of its segments, so a recording that began
	// before the window keeps its real start and length.
	const sessions = `SELECT session_id FROM rum_replay_segments WHERE `
	if err := s.ch.QueryRow(qctx, `SELECT uniqExact(session_id) FROM (`+sessions+where+`)`, args...).Scan(&b.Total); err != nil {
		return nil, internalError("rum replays total", err)
	}
	summed := `SELECT ` + rumReplayColumns + ` FROM rum_replay_segments FINAL WHERE project_id = ? AND session_id IN (` + sessions + where + `) GROUP BY session_id`
	sumArgs := append([]any{p.ProjectID}, args...)
	var sql string
	switch in.Sort {
	case "duration":
		sql = summed + ` ORDER BY dateDiff('millisecond', started, ended) DESC, started DESC, session_id`
	case "errors":
		// The errors are the session's, in rum_events. A session lives at most
		// 4 hours, so its errors lie within that of the window on each side.
		sql = `SELECT r.* FROM (` + summed + `) AS r LEFT JOIN (SELECT session_id, count() AS errors FROM rum_events ` +
			`WHERE project_id = ? AND type = 'error' AND timestamp >= ? AND timestamp < ? AND session_id IN (` + sessions + where +
			`) GROUP BY session_id) AS e USING (session_id) ORDER BY e.errors DESC, r.started DESC, r.session_id`
		sumArgs = append(append(sumArgs, p.ProjectID, w.from.Add(-rumSessionMaxLife), w.to.Add(rumSessionMaxLife)), args...)
	default:
		sql = summed + ` ORDER BY started DESC, session_id`
	}
	rows, err := s.ch.Query(qctx, sql+` LIMIT ? OFFSET ?`, append(sumArgs, limit, max(in.Offset, 0))...)
	if err != nil {
		return nil, internalError("rum replays", err)
	}
	defer func() { _ = rows.Close() }()
	now := s.now()
	for rows.Next() {
		r, err := scanRumReplay(rows, now)
		if err != nil {
			return nil, internalError("rum replays scan", err)
		}
		b.Replays = append(b.Replays, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("rum replays rows", err)
	}
	b.More = uint64(max(in.Offset, 0)+len(b.Replays)) < b.Total
	if err := s.rumReplaySessionCounts(qctx, p.ProjectID, b.Replays); err != nil {
		return nil, err
	}
	if err := s.rumReplayMatches(qctx, p.ProjectID, search, w.from, w.to, b.Replays); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Service) rumReplay(ctx context.Context, in *RumReplayPath) (*rumReplayOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	session, err := uuid.Parse(in.SessionID)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity("session_id must be a UUID")
	}
	out := &rumReplayOutput{}
	b := &out.Body
	b.Segments, b.Events = []rumReplaySegment{}, []rumReplayEvent{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()

	segments, err := s.ch.Query(qctx,
		`SELECT segment_id, first_timestamp, last_timestamp, event_count, size_bytes, has_full_snapshot `+
			`FROM rum_replay_segments FINAL WHERE project_id = ? AND session_id = ? ORDER BY segment_id`, p.ProjectID, session)
	if err != nil {
		return nil, internalError("rum replay segments", err)
	}
	defer func() { _ = segments.Close() }()
	for segments.Next() {
		var (
			seg  rumReplaySegment
			full uint8
		)
		if err := segments.Scan(&seg.SegmentID, &seg.StartedAt, &seg.EndedAt, &seg.Events, &seg.SizeBytes, &full); err != nil {
			return nil, internalError("rum replay segments scan", err)
		}
		seg.StartedAt, seg.EndedAt, seg.HasFullSnapshot = seg.StartedAt.UTC(), seg.EndedAt.UTC(), full == 1
		b.Segments = append(b.Segments, seg)
	}
	if err := segments.Err(); err != nil {
		return nil, internalError("rum replay segments rows", err)
	}
	if len(b.Segments) == 0 {
		return nil, huma.Error404NotFound("session replay not found")
	}

	summary := s.ch.QueryRow(qctx,
		`SELECT `+rumReplayColumns+` FROM rum_replay_segments FINAL WHERE project_id = ? AND session_id = ? GROUP BY session_id`,
		p.ProjectID, session)
	if b.Replay, err = scanRumReplay(summary, s.now()); err != nil {
		return nil, internalError("rum replay", err)
	}
	one := []rumReplay{b.Replay}
	if err := s.rumReplaySessionCounts(qctx, p.ProjectID, one); err != nil {
		return nil, err
	}
	b.Replay = one[0]

	events, err := s.ch.Query(qctx,
		`SELECT timestamp, type, view_id, view_name, view_path, method, url_host, url_path, status_code, duration_ms, trace_id, `+
			`error_type, message, handled FROM rum_events WHERE project_id = ? AND session_id = ? AND type IN ('view', 'resource', 'error') `+
			`AND timestamp >= ? AND timestamp < ? ORDER BY timestamp, event_id LIMIT ?`,
		p.ProjectID, session, b.Replay.StartedAt.Add(-rumSessionMaxLife), b.Replay.EndedAt.Add(rumSessionMaxLife), rumReplayEventsMax+1)
	if err != nil {
		return nil, internalError("rum replay events", err)
	}
	defer func() { _ = events.Close() }()
	for events.Next() {
		var (
			e       rumReplayEvent
			view    uuid.UUID
			handled uint8
		)
		if err := events.Scan(&e.Timestamp, &e.Type, &view, &e.ViewName, &e.ViewPath, &e.Method, &e.URLHost, &e.URLPath,
			&e.StatusCode, &e.DurationMs, &e.TraceID, &e.ErrorType, &e.Message, &handled); err != nil {
			return nil, internalError("rum replay events scan", err)
		}
		e.Timestamp, e.ViewID, e.Handled, e.DurationMs = e.Timestamp.UTC(), view.String(), handled == 1, round2(e.DurationMs)
		b.Events = append(b.Events, e)
	}
	if err := events.Err(); err != nil {
		return nil, internalError("rum replay events rows", err)
	}
	if len(b.Events) > rumReplayEventsMax {
		b.Events, b.EventsCapped = b.Events[:rumReplayEventsMax], true
	}
	return out, nil
}

func (s *Service) rumReplaySegments(ctx context.Context, in *rumReplaySegmentsInput) (*rumReplaySegmentsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	session, err := uuid.Parse(in.SessionID)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity("session_id must be a UUID")
	}
	limit := in.Limit
	if limit < 1 || limit > rumReplayPageSegments {
		limit = rumReplayPageSegments
	}
	out := &rumReplaySegmentsOutput{}
	b := &out.Body
	b.Segments = []rumReplaySegmentEvents{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()

	// The sizes first, without the payloads: they say where the page ends.
	sizes, err := s.ch.Query(qctx,
		`SELECT segment_id, size_bytes FROM rum_replay_segments FINAL WHERE project_id = ? AND session_id = ? AND segment_id >= ? `+
			`ORDER BY segment_id LIMIT ?`, p.ProjectID, session, in.From, limit+1)
	if err != nil {
		return nil, internalError("rum replay segment sizes", err)
	}
	defer func() { _ = sizes.Close() }()
	var (
		ids   []uint32
		total uint64
	)
	for sizes.Next() {
		var (
			id   uint32
			size uint64
		)
		if err := sizes.Scan(&id, &size); err != nil {
			return nil, internalError("rum replay segment sizes scan", err)
		}
		if len(ids) == limit || (len(ids) > 0 && total+size > rumReplayPageBytes) {
			b.Next = &id
			break
		}
		ids, total = append(ids, id), total+size
	}
	if err := sizes.Err(); err != nil {
		return nil, internalError("rum replay segment sizes rows", err)
	}
	if len(ids) == 0 {
		if in.From > 0 {
			// Past the end of a recording that may still grow: an empty page.
			return out, nil
		}
		return nil, huma.Error404NotFound("session replay not found")
	}

	rows, err := s.ch.Query(qctx,
		`SELECT segment_id, payload, payload_key FROM rum_replay_segments FINAL WHERE project_id = ? AND session_id = ? AND segment_id IN (?) `+
			`ORDER BY segment_id`, p.ProjectID, session, ids)
	if err != nil {
		return nil, internalError("rum replay payloads", err)
	}
	defer func() { _ = rows.Close() }()
	type stored struct {
		id      uint32
		payload []byte
		key     string
	}
	var page []stored
	for rows.Next() {
		var (
			id           uint32
			payload, key string
		)
		if err := rows.Scan(&id, &payload, &key); err != nil {
			return nil, internalError("rum replay payloads scan", err)
		}
		page = append(page, stored{id: id, payload: []byte(payload), key: key})
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("rum replay payloads rows", err)
	}

	// Payloads kept in the object store (ADR 0021) are fetched a few at a
	// time. The row says where its payload is, not the configuration, so a
	// recording made before a change of backend is read the same way.
	g, gctx := errgroup.WithContext(qctx)
	g.SetLimit(rumReplayFetchParallel)
	for i := range page {
		seg := &page[i]
		if seg.key == "" {
			continue
		}
		if s.replays == nil {
			return nil, huma.Error503ServiceUnavailable("this recording is kept in an object store that is not configured (replay.storage.s3)")
		}
		g.Go(func() error {
			payload, err := s.replays.Get(gctx, seg.key)
			if errors.Is(err, replaystore.ErrNotFound) {
				// The object is gone (a bucket rule, say): a hole.
				seg.payload = nil
				return nil
			}
			seg.payload = payload
			return err
		})
	}
	if err := g.Wait(); err != nil {
		slog.ErrorContext(ctx, "replay object store read failed", "error", err)
		return nil, huma.Error503ServiceUnavailable("the recording could not be read from storage, retry later")
	}
	for _, seg := range page {
		// The edge stores only JSON arrays; a payload that is not one would
		// break the whole answer, so it is left out and the player sees the
		// hole.
		if !json.Valid(seg.payload) {
			continue
		}
		b.Segments = append(b.Segments, rumReplaySegmentEvents{SegmentID: seg.id, Events: json.RawMessage(seg.payload)})
	}
	return out, nil
}

// rumReplayFetchParallel is how many payloads of a page are read from the
// object store at a time.
const rumReplayFetchParallel = 8

// ReplayPayloads reads the recorder events of a segment kept outside its row
// (ADR 0021); replaystore.Store satisfies it.
type ReplayPayloads interface {
	Get(ctx context.Context, key string) ([]byte, error)
}

// WithReplayStore lets the segments endpoint read payloads kept in an object
// store; nil leaves it able to read only the ones in ClickHouse.
func (s *Service) WithReplayStore(store ReplayPayloads) *Service {
	s.replays = store
	return s
}
