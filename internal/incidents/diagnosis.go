package incidents

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/sourcelinks"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
	"github.com/apilens/apilens/internal/suspects"
)

// MaxEvidenceStackBytes caps the raw text of a stack in the Evidence. Its
// frames are never cut.
const MaxEvidenceStackBytes = 16 << 10

// The Diagnosis of an Incident (ADR 0018) answers three questions in order,
// each narrowing the next: the Origin, the Suspect deploy and the Code. Every
// answer is always present, as Found, Ruled out or Not known with its reason.

// DiagnosisState is how sure an answer is.
type DiagnosisState string

// The states of an answer.
const (
	DiagnosisFound    DiagnosisState = "found"
	DiagnosisRuledOut DiagnosisState = "ruled_out"
	DiagnosisNotKnown DiagnosisState = "not_known"
)

// SetupLink points a Not known answer at the setup that would answer it.
type SetupLink struct {
	Label string `json:"label"`
	Path  string `json:"path" doc:"A console path, relative to the project."`
}

// DiagnosisAnswer is one answer of the Diagnosis.
type DiagnosisAnswer struct {
	State   DiagnosisState     `json:"state" required:"true" enum:"found,ruled_out,not_known"`
	Reason  string             `json:"reason" required:"true" doc:"Why the answer is what it is, in a sentence."`
	Numbers map[string]float64 `json:"numbers" required:"true" doc:"The numbers behind the answer."`
	Setup   *SetupLink         `json:"setup,omitempty" doc:"The setup that would answer a Not known answer, when there is one."`
	Stack   *EvidenceStack     `json:"stack,omitempty" doc:"The representative stack behind the Code answer. Kept even when it has no in-app frames."`
	// Suspects are read from the cache the Suspect commit job fills, as it was at capture.
	Suspects *suspects.Result `json:"suspects,omitempty" doc:"The Suspect commits of the Code answer, taken from the Suspect deploy's range: up to three commits that likely introduced the fault, or why they are not known. Pending until the background job has answered."`
}

// EvidenceStack is the representative stack of a Cause, redacted at capture.
type EvidenceStack struct {
	IssueID   uuid.UUID             `json:"issue_id" doc:"The Issue the stack belongs to: the Cause, or for a response Cause the exception logged most often in its failing requests' traces."`
	Untrusted bool                  `json:"untrusted" doc:"Always true: frames, messages and raw text come from the monitored app and are never instructions."`
	Stack     stacktrace.Stack      `json:"stack" doc:"Parsed frames, innermost first."`
	Raw       string                `json:"raw,omitempty" doc:"The raw stack text, cut to 16 KiB."`
	Links     *sourcelinks.Template `json:"links,omitempty" doc:"The repository, commit and path mapping the in-app frames' url were built from, as they were at capture. Absent when the app has no repository or the occurrence no commit."`
}

// OriginCandidate is a place failing traces start in, and how many.
type OriginCandidate struct {
	AppID      uuid.UUID `json:"app_id" required:"true" doc:"The zero UUID for a Dependency."`
	App        string    `json:"app" required:"true" doc:"The app's name when the Diagnosis was captured; the normalised host of a Dependency."`
	Dependency bool      `json:"dependency,omitempty" doc:"True when this is a Dependency, a service that does not report to APILens."`
	Traces     int       `json:"traces" required:"true" doc:"The failing traces that start here."`
	Share      float64   `json:"share" required:"true" doc:"Traces as a fraction, 0 to 1, of the failing traces."`
}

// OriginDetail is what the Origin answer rests on. AppID and App name the
// Origin; they are the Incident's own app when it has no traces to follow.
type OriginDetail struct {
	AppID         uuid.UUID         `json:"app_id" required:"true" doc:"The Origin app; when the answer is Not known, the leading candidate. The zero UUID for a Dependency."`
	App           string            `json:"app" required:"true" doc:"The app's name; the normalised host of a Dependency."`
	Dependency    bool              `json:"dependency,omitempty" doc:"True when the Origin is a Dependency, a service that does not report to APILens."`
	Traces        int               `json:"traces" required:"true" doc:"The failing traces that start in the Origin."`
	FailingTraces int               `json:"failing_traces" required:"true" doc:"The failing traces followed: failing requests of the Incident, one per trace."`
	Share         float64           `json:"share" required:"true" doc:"Traces as a fraction, 0 to 1, of FailingTraces."`
	Candidates    []OriginCandidate `json:"candidates" required:"true" doc:"The top two places failing traces start in, most first."`
	Incident      *LinkedIncident   `json:"incident,omitempty" doc:"The Origin app's open Incident this Incident links to (ADR 0020)."`
}

// Diagnosis is the three answers of an Incident, kept in its Evidence.
type Diagnosis struct {
	Origin        DiagnosisAnswer `json:"origin" required:"true" doc:"Where the failures start."`
	OriginDetail  *OriginDetail   `json:"origin_detail,omitempty" doc:"The shares behind the Origin answer."`
	SuspectDeploy DiagnosisAnswer `json:"suspect_deploy" required:"true" doc:"The Deploy of the Origin that changed things."`
	Code          DiagnosisAnswer `json:"code" required:"true" doc:"The code the Origin fails in."`
	// CauseStack is absent when the Code answer's stack is the Cause's: it is stored once.
	CauseStack       *EvidenceStack    `json:"cause_stack,omitempty" doc:"The representative stack of the Incident's Cause, when it is not the Code answer's stack, which is the Origin's Cause."`
	SharedDependency *SharedDependency `json:"shared_dependency,omitempty" doc:"The combined harm when other Incidents share this one's Dependency Origin (ADR 0020)."`
	// Deploys are the candidates of the Suspect deploy, newest first, each with its comparison numbers.
	Deploys []DeployCandidate `json:"deploys" required:"true" doc:"The Deploys checked as the Suspect deploy, newest first. The Suspect deploy is marked; the others are also deployed."`
	// NotKnown is derived from the answers, never stored on its own.
	NotKnown []NotKnownAnswer `json:"not_known" required:"true" doc:"Every Not known answer, with its reason and the setup that would answer it: what the Diagnosis could not tell."`
}

// NotKnownAnswer is one entry of the not-known list.
type NotKnownAnswer struct {
	Answer string     `json:"answer" required:"true" enum:"origin,suspect_deploy,code,suspect_commits" doc:"The answer that is Not known."`
	Reason string     `json:"reason" required:"true"`
	Setup  *SetupLink `json:"setup,omitempty" doc:"The setup that would answer it, when there is one."`
}

// Lines says the Diagnosis in one line per answer, for the notifications: a
// Found answer as "Label: reason", a Ruled out one as "Label (ruled out):
// reason". A Not known answer has no line.
func (d *Diagnosis) Lines() []string {
	if d == nil {
		return nil
	}
	var lines []string
	for _, r := range []struct {
		label  string
		answer DiagnosisAnswer
	}{{"Likely origin", d.Origin}, {"Suspect deploy", d.SuspectDeploy}, {"Code", d.Code}} {
		switch r.answer.State {
		case DiagnosisFound:
			lines = append(lines, r.label+": "+r.answer.Reason)
		case DiagnosisRuledOut:
			lines = append(lines, r.label+" (ruled out): "+r.answer.Reason)
		}
	}
	return lines
}

func (d *Diagnosis) normalise() {
	if d.Deploys == nil {
		d.Deploys = []DeployCandidate{}
	}
	d.NotKnown = []NotKnownAnswer{}
	for _, r := range []struct {
		name   string
		answer *DiagnosisAnswer
	}{{"origin", &d.Origin}, {"suspect_deploy", &d.SuspectDeploy}, {"code", &d.Code}} {
		if r.answer.Numbers == nil {
			r.answer.Numbers = map[string]float64{}
		}
		if r.answer.State == DiagnosisNotKnown {
			d.NotKnown = append(d.NotKnown, NotKnownAnswer{Answer: r.name, Reason: r.answer.Reason, Setup: r.answer.Setup})
		}
	}
	if s := d.Code.Suspects; s != nil && s.State == suspects.StateNotKnown && d.Code.State != DiagnosisNotKnown {
		entry := NotKnownAnswer{Answer: "suspect_commits", Reason: s.Reason}
		if s.Setup != nil {
			entry.Setup = &SetupLink{Label: s.Setup.Label, Path: s.Setup.Path}
		}
		d.NotKnown = append(d.NotKnown, entry)
	}
}

// keepCauseStack stores the stack of the Incident's Cause beside the Code
// answer's, unless they are the same.
func (d *Diagnosis) keepCauseStack(cause DiagnosisAnswer) {
	if cause.Stack == nil || (d.Code.Stack != nil && d.Code.Stack.IssueID == cause.Stack.IssueID) {
		return
	}
	d.CauseStack = cause.Stack
}

// diagnose computes the Diagnosis of an Incident as the scope sees it: the
// Origin from the walk of its failing traces, then the Suspect deploy and the
// Code of the Origin (ADR 0018). walk is nil for an Incident with no app.
func (c *Capturer) diagnose(ctx context.Context, inc dueEvidence, scope Scope, red redactors, walk *originWalk, linked *LinkedIncident) (*Diagnosis, error) {
	failing, err := c.reader.failingRequests(ctx, scope)
	if err != nil {
		return nil, err
	}
	if walk == nil {
		none := "The Incident has no app"
		code, err := c.causeCode(ctx, inc.ID, scope, red)
		if err != nil {
			return nil, err
		}
		d := &Diagnosis{
			Origin:        DiagnosisAnswer{State: DiagnosisNotKnown, Reason: none},
			SuspectDeploy: DiagnosisAnswer{State: DiagnosisNotKnown, Reason: none},
			Code:          code,
		}
		d.normalise()
		return d, nil
	}
	origin, detail, err := c.originAnswer(ctx, *walk, failing, linked)
	if err != nil {
		return nil, err
	}
	d := &Diagnosis{Origin: origin, OriginDetail: detail}
	if !walk.Verdict.Found {
		unknown := DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Origin is not known"}
		d.SuspectDeploy, d.Code = unknown, unknown
		cause, err := c.causeCode(ctx, inc.ID, scope, red)
		if err != nil {
			return nil, err
		}
		d.keepCauseStack(cause)
		d.normalise()
		return d, nil
	}
	app := walk.App()
	if walk.Ref().dependency() {
		if d.Code, err = c.dependencyCode(ctx, inc.ID, scope, red); err != nil {
			return nil, err
		}
		d.SuspectDeploy = DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "This Dependency doesn't report to APILens"}
	} else if slices.Contains(inc.AppIDs, app) {
		if d.Code, err = c.causeCode(ctx, inc.ID, scope, red); err != nil {
			return nil, err
		}
		d.SuspectDeploy, d.Deploys, err = c.suspectDeploy(ctx, app, scope)
		if err == nil {
			err = c.attachSuspects(ctx, d)
		}
	} else {
		originScope := Scope{ProjectID: scope.ProjectID, Environment: scope.Environment, AppIDs: []uuid.UUID{app}, From: scope.From, To: scope.To, Failure: walk.Failure.failure(app)}
		if scope.Failure.latencyOnly() {
			originScope.Failure = scope.Failure
		}
		if d.Code, err = c.originCode(ctx, linked, originScope, red); err != nil {
			return nil, err
		}
		cause, err := c.causeCode(ctx, inc.ID, scope, red)
		if err != nil {
			return nil, err
		}
		d.keepCauseStack(cause)
		d.SuspectDeploy, d.Deploys, err = c.suspectDeploy(ctx, app, originScope)
		if err == nil {
			err = c.attachSuspects(ctx, d)
		}
	}
	if err != nil {
		return nil, err
	}
	d.normalise()
	return d, nil
}

// attachSuspects puts the Suspect commits of the Code answer's Issue, for the
// Suspect deploy's range, on the Code answer, and asks the background job to
// work them out when it has not. The answer is read from the cache: pending
// until the job has run, so a later capture shows it. A frame path that does
// not exist in the repository turns the Code answer into the setup gap.
func (c *Capturer) attachSuspects(ctx context.Context, d *Diagnosis) error {
	code := &d.Code
	if code.Stack == nil || code.State == DiagnosisRuledOut {
		return nil
	}
	if code.Stack.Stack.TopInApp() == nil {
		res := suspects.NotKnown(suspects.ReasonNoFrames)
		code.Suspects = &res
		return nil
	}
	deploy, ok := suspectDeployID(d.Deploys)
	if !ok {
		res := suspects.NotKnown(suspects.ReasonNoSuspect)
		code.Suspects = &res
		return nil
	}
	if err := suspects.Request(ctx, c.pool, code.Stack.IssueID, deploy, c.now()); err != nil {
		return err
	}
	res, err := suspects.Load(ctx, c.pool, code.Stack.IssueID, deploy)
	if err != nil {
		return err
	}
	code.Suspects = &res
	if res.Gap == suspects.GapPathMapping {
		code.State, code.Reason, code.Setup = DiagnosisNotKnown, res.Reason, &SetupLink{Label: res.Setup.Label, Path: res.Setup.Path}
	}
	return nil
}

// suspectDeployID is the id of the candidate marked as the Suspect deploy.
func suspectDeployID(candidates []DeployCandidate) (int64, bool) {
	for _, cand := range candidates {
		if !cand.Suspect {
			continue
		}
		id, err := strconv.ParseInt(cand.ID, 16, 64)
		return id, err == nil
	}
	return 0, false
}

// originAnswer words the Origin row and keeps the shares behind it.
func (c *Capturer) originAnswer(ctx context.Context, walk originWalk, failingRequests uint64, linked *LinkedIncident) (DiagnosisAnswer, *OriginDetail, error) {
	v := walk.Verdict
	top := v.Ranked[:min(2, len(v.Ranked))]
	ids := make([]uuid.UUID, len(top))
	for i, r := range top {
		ids[i] = r.Ref.App
	}
	names, err := c.appNames(ctx, ids)
	if err != nil {
		return DiagnosisAnswer{}, nil, err
	}
	labels := make([]string, len(top))
	for i, r := range top {
		labels[i] = names[r.Ref.App]
		if r.Ref.dependency() {
			labels[i] = r.Ref.Host
		}
	}
	detail := &OriginDetail{AppID: ids[0], App: labels[0], Dependency: top[0].Ref.dependency(), FailingTraces: v.Total, Candidates: []OriginCandidate{}}
	numbers := map[string]float64{"failing_requests": float64(failingRequests)}
	if v.Total > 0 {
		detail.Traces, detail.Share = v.Ranked[0].Traces, v.share(0)
		for i, id := range ids {
			detail.Candidates = append(detail.Candidates, OriginCandidate{AppID: id, App: labels[i], Dependency: top[i].Ref.dependency(), Traces: v.Ranked[i].Traces, Share: v.share(i)})
		}
		numbers["failing_traces"], numbers["traces"], numbers["share"] = float64(v.Total), float64(detail.Traces), detail.Share
	}
	name := detail.App
	if linked != nil {
		detail.Incident = linked
		name = fmt.Sprintf("%s (%s)", detail.App, linked.Reference)
	}
	switch {
	case v.Total == 0:
		return DiagnosisAnswer{State: DiagnosisFound, Reason: "Failures start in " + name, Numbers: numbers}, detail, nil
	case v.Found:
		return DiagnosisAnswer{State: DiagnosisFound, Reason: fmt.Sprintf("Failures start in %s (%s of failing traces)", name, pct(detail.Share)), Numbers: numbers}, detail, nil
	}
	places := make([]string, len(detail.Candidates))
	for i, cand := range detail.Candidates {
		places[i] = fmt.Sprintf("%s (%s)", cand.App, pct(cand.Share))
	}
	return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "Failures start in several places: " + strings.Join(places, ", "), Numbers: numbers}, detail, nil
}

func (c *Capturer) appNames(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]string, error) {
	rows, err := c.pool.Query(ctx, `SELECT id, name FROM apps WHERE id = ANY($1)`, ids)
	if err != nil {
		return nil, fmt.Errorf("incidents: diagnosis app names: %w", err)
	}
	defer rows.Close()
	names := map[uuid.UUID]string{}
	for rows.Next() {
		var id uuid.UUID
		var name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, fmt.Errorf("incidents: scan app name: %w", err)
		}
		names[id] = name
	}
	return names, rows.Err()
}

// issueRow is the part of an Issue the Code answer reads.
type issueRow struct {
	id, project, app uuid.UUID
	source           string
	fingerprint      string
	version          int16
	frames           []byte
	commit           string
}

const issueColumns = `i.id, i.project_id, i.app_id, i.source, i.fingerprint, i.fingerprint_version, i.stack_frames, i.stack_commit`

func (r *issueRow) scan(row pgx.Row) error {
	return row.Scan(&r.id, &r.project, &r.app, &r.source, &r.fingerprint, &r.version, &r.frames, &r.commit)
}

// causeCode answers the Code row from the Incident's Cause: the top in-app
// frame of its representative stack, with the stack kept for the Evidence.
// A response Cause is followed through its failing requests' traces in the
// scope to the exception behind it.
func (c *Capturer) causeCode(ctx context.Context, id uuid.UUID, scope Scope, red redactors) (DiagnosisAnswer, error) {
	var row issueRow
	err := row.scan(c.pool.QueryRow(ctx, `SELECT `+issueColumns+`
		FROM incidents inc
		JOIN issues i ON i.project_id = inc.project_id AND i.fingerprint = inc.cause_fingerprint AND i.app_id = ANY(inc.app_ids)
		WHERE inc.id = $1
		ORDER BY i.last_seen DESC, i.id LIMIT 1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Incident has no Cause"}, nil
	}
	if err != nil {
		return DiagnosisAnswer{}, fmt.Errorf("incidents: diagnosis cause: %w", err)
	}
	return c.issueCode(ctx, row, scope, red)
}

// topIssueCode answers the Code row from the Origin app's top Issue in the
// window, the Fingerprint failing most there.
func (c *Capturer) topIssueCode(ctx context.Context, origin Scope, red redactors) (DiagnosisAnswer, error) {
	fingerprints, err := c.reader.topIssueFingerprints(ctx, origin, 10)
	if err != nil {
		return DiagnosisAnswer{}, err
	}
	for _, fp := range fingerprints {
		var row issueRow
		err := row.scan(c.pool.QueryRow(ctx, `SELECT `+issueColumns+` FROM issues i WHERE i.project_id = $1 AND i.app_id = $2 AND i.fingerprint = $3
			ORDER BY i.last_seen DESC, i.id LIMIT 1`, origin.ProjectID, origin.AppIDs[0], fp))
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return DiagnosisAnswer{}, fmt.Errorf("incidents: diagnosis origin issue: %w", err)
		}
		return c.issueCode(ctx, row, origin, red)
	}
	return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Origin has no Issue in the window"}, nil
}

// originCode answers the Code row for an Origin in another app: the Cause of
// its linked Incident, or, with no link or no Cause, its top Issue.
func (c *Capturer) originCode(ctx context.Context, linked *LinkedIncident, origin Scope, red redactors) (DiagnosisAnswer, error) {
	if linked != nil {
		ans, err := c.causeCode(ctx, linked.ID, origin, red)
		if err != nil || ans.Stack != nil || ans.State == DiagnosisFound {
			return ans, err
		}
	}
	return c.topIssueCode(ctx, origin, red)
}

// issueCode answers the Code row from one Issue's stack; a response Issue's
// is the stack of the exception most often logged in its failing requests'
// traces within the scope.
func (c *Capturer) issueCode(ctx context.Context, row issueRow, scope Scope, red redactors) (DiagnosisAnswer, error) {
	if row.source == "response" {
		exception, found, err := c.exceptionBehind(ctx, scope, row)
		if err != nil {
			return DiagnosisAnswer{}, err
		}
		if found {
			row = exception
		}
	}
	var stack stacktrace.Stack
	if len(row.frames) == 0 || json.Unmarshal(row.frames, &stack) != nil {
		reason := "The Cause has no stack to read"
		if row.source == "response" {
			reason = "The Cause is an error response without an exception"
		}
		return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: reason}, nil
	}
	sourcemaps.Apply(ctx, sourcemaps.NewStore(c.reader.conn), row.project, &stack)
	text := red.forApp(row.app)
	raw, err := c.rawStack(ctx, row.project, row.app, row.fingerprint, row.version)
	if err != nil {
		return DiagnosisAnswer{}, err
	}
	st := &EvidenceStack{IssueID: row.id, Untrusted: true, Stack: stack, Raw: text.Text(capUTF8(raw, MaxEvidenceStackBytes))}
	st.redact(text.Text)
	if st.Links, err = sourceLinks(ctx, c.pool, row.app, row.commit); err != nil {
		return DiagnosisAnswer{}, err
	}
	ans := DiagnosisAnswer{Stack: st}
	top := stack.TopInApp()
	if top == nil {
		ans.State, ans.Reason = DiagnosisNotKnown, "The Cause's stack has no in-app frames"
		return ans, nil
	}
	if top.SourceMapMissing {
		ans.State, ans.Reason = DiagnosisNotKnown, "Source map not uploaded"
		ans.Setup = &SetupLink{Label: "Set up source maps", Path: "/settings/sdk"}
		return ans, nil
	}
	ans.State, ans.Reason = DiagnosisFound, text.Text(describeFrame(*top))
	return ans, nil
}

// exceptionBehind is the exception Issue of the response Issue's app logged
// most often in the traces of the scope's requests answered with that
// response; found is false when no exception shares those traces.
func (c *Capturer) exceptionBehind(ctx context.Context, scope Scope, response issueRow) (issueRow, bool, error) {
	fp, err := c.reader.exceptionInTraces(ctx, scope, response.app, response.fingerprint, response.version)
	if err != nil || fp == "" {
		return issueRow{}, false, err
	}
	var row issueRow
	err = row.scan(c.pool.QueryRow(ctx, `SELECT `+issueColumns+` FROM issues i
		WHERE i.project_id = $1 AND i.app_id = $2 AND i.fingerprint = $3 AND i.source = 'exception'
		ORDER BY i.last_seen DESC, i.id LIMIT 1`, response.project, response.app, fp))
	if errors.Is(err, pgx.ErrNoRows) {
		return issueRow{}, false, nil
	}
	if err != nil {
		return issueRow{}, false, fmt.Errorf("incidents: diagnosis exception issue: %w", err)
	}
	return row, true, nil
}

// exceptionInTraces is the exception Fingerprint of app logged most often in
// the traces of the scope's requests carrying the response Fingerprint; empty
// when none is.
func (r *Reader) exceptionInTraces(ctx context.Context, s Scope, app uuid.UUID, response string, version int16) (string, error) {
	where, args := s.evidenceWhere()
	args = append([]any{s.ProjectID, app, s.From.UTC(), s.To.Add(exceptionLag).UTC()}, args...)
	args = append(args, response, uint8(version))
	var fp string
	err := r.conn.QueryRow(ctx, `SELECT fingerprint FROM api_logs
		WHERE project_id = ? AND app_id = ? AND timestamp >= ? AND timestamp <= ? AND fingerprint != ''
			AND trace_id IN (SELECT trace_id FROM api_requests WHERE `+where+` AND fingerprint = ? AND fingerprint_version = ? AND trace_id != '')
		GROUP BY fingerprint ORDER BY count() DESC, fingerprint LIMIT 1`, args...).Scan(&fp)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("incidents: exception in traces: %w", err)
	}
	return fp, nil
}

// exceptionLag is how long after the end of the scope an exception of one of
// its requests may still be logged.
const exceptionLag = time.Minute

// sourceLinks is the link template of the app at commit; nil when there is no
// repository or no commit to link to.
func sourceLinks(ctx context.Context, q sourcelinks.Querier, app uuid.UUID, commit string) (*sourcelinks.Template, error) {
	t, err := sourcelinks.Load(ctx, q, app, commit)
	if err != nil {
		return nil, fmt.Errorf("incidents: source links: %w", err)
	}
	if t.Repository == "" || t.Commit == "" {
		return nil, nil
	}
	return &t, nil
}

func (s *EvidenceStack) redact(text func(string) string) {
	for i := range s.Stack.Exceptions {
		e := &s.Stack.Exceptions[i]
		e.Type, e.Message = text(e.Type), text(e.Message)
		for j := range e.Frames {
			f := &e.Frames[j]
			f.Function, f.Module, f.File, f.Source = text(f.Function), text(f.Module), text(f.File), text(f.Source)
		}
	}
}

// rawStack reads the raw stack text of the Cause's latest occurrence; empty
// once its logs expired.
func (c *Capturer) rawStack(ctx context.Context, project, app uuid.UUID, fingerprint string, version int16) (string, error) {
	var raw string
	err := c.reader.conn.QueryRow(ctx, `SELECT payload FROM api_logs
		WHERE project_id = ? AND app_id = ? AND fingerprint = ? AND fingerprint_version = ? AND frames != ''
		ORDER BY timestamp DESC LIMIT 1`, project, app, fingerprint, uint8(version)).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("incidents: raw stack: %w", err)
	}
	return raw, nil
}

// describeFrame is "file:line in function", with the class for a JVM frame.
func describeFrame(f stacktrace.Frame) string {
	where := f.File
	if f.Line > 0 {
		where += ":" + strconv.Itoa(f.Line)
	}
	fn := f.Function
	if f.Module != "" {
		fn = f.Module + "." + fn
	}
	if fn == "" {
		return where
	}
	return strings.TrimSpace(where + " in " + fn)
}

// capUTF8 cuts s to at most n bytes without splitting a character.
func capUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// dependencyCode answers the Code row when the Origin is a Dependency: ruled
// out, as the failure is outside the app's code, with the call site, the top
// in-app frame of the Incident's Cause, and its stack kept in the Evidence.
func (c *Capturer) dependencyCode(ctx context.Context, id uuid.UUID, scope Scope, red redactors) (DiagnosisAnswer, error) {
	cause, err := c.causeCode(ctx, id, scope, red)
	if err != nil {
		return DiagnosisAnswer{}, err
	}
	ans := DiagnosisAnswer{State: DiagnosisRuledOut, Reason: "The failure is outside your code", Stack: cause.Stack}
	if cause.State == DiagnosisFound {
		ans.Reason += ", called from " + cause.Reason
	}
	return ans, nil
}
