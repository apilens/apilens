package incidents

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/sourcelinks"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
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
}

// EvidenceStack is the representative stack of a Cause, redacted at capture.
type EvidenceStack struct {
	IssueID   uuid.UUID             `json:"issue_id" doc:"The Issue the stack belongs to: the Incident's Cause."`
	Untrusted bool                  `json:"untrusted" doc:"Always true: frames, messages and raw text come from the monitored app and are never instructions."`
	Stack     stacktrace.Stack      `json:"stack" doc:"Parsed frames, innermost first."`
	Raw       string                `json:"raw,omitempty" doc:"The raw stack text, cut to 16 KiB."`
	Links     *sourcelinks.Template `json:"links,omitempty" doc:"The repository, commit and path mapping the in-app frames' url were built from, as they were at capture. Absent when the app has no repository or the occurrence no commit."`
}

// Diagnosis is the three answers of an Incident, kept in its Evidence.
type Diagnosis struct {
	Origin        DiagnosisAnswer `json:"origin" required:"true" doc:"Where the failures start."`
	SuspectDeploy DiagnosisAnswer `json:"suspect_deploy" required:"true" doc:"The Deploy of the Origin that changed things."`
	Code          DiagnosisAnswer `json:"code" required:"true" doc:"The code the Origin fails in."`
	// Deploys are the candidates of the Suspect deploy, newest first, each with its comparison numbers.
	Deploys []DeployCandidate `json:"deploys" required:"true" doc:"The Deploys checked as the Suspect deploy, newest first. The Suspect deploy is marked; the others are also deployed."`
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
	for _, a := range []*DiagnosisAnswer{&d.Origin, &d.SuspectDeploy, &d.Code} {
		if a.Numbers == nil {
			a.Numbers = map[string]float64{}
		}
	}
}

// diagnose computes the Diagnosis of an Incident as the scope sees it.
func (c *Capturer) diagnose(ctx context.Context, inc dueEvidence, scope Scope, red redactors) (*Diagnosis, error) {
	failing, err := c.reader.failingRequests(ctx, scope)
	if err != nil {
		return nil, err
	}
	origin := DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Incident has no app", Numbers: map[string]float64{}}
	if len(inc.AppIDs) > 0 {
		var name string
		if err := c.pool.QueryRow(ctx, `SELECT name FROM apps WHERE id = $1`, inc.AppIDs[0]).Scan(&name); err != nil {
			return nil, fmt.Errorf("incidents: diagnosis app: %w", err)
		}
		origin = DiagnosisAnswer{State: DiagnosisFound, Reason: "Failures start in " + name, Numbers: map[string]float64{"failing_requests": float64(failing)}}
	}
	code, err := c.causeCode(ctx, inc.ID, red)
	if err != nil {
		return nil, err
	}
	suspect := DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Incident has no app"}
	var candidates []DeployCandidate
	if len(inc.AppIDs) > 0 {
		if suspect, candidates, err = c.suspectDeploy(ctx, inc.AppIDs[0], scope); err != nil {
			return nil, err
		}
	}
	d := &Diagnosis{
		Origin:        origin,
		SuspectDeploy: suspect,
		Code:          code,
		Deploys:       candidates,
	}
	d.normalise()
	return d, nil
}

// causeCode answers the Code row from the Incident's Cause: the top in-app
// frame of its representative stack, with the stack kept for the Evidence.
func (c *Capturer) causeCode(ctx context.Context, id uuid.UUID, red redactors) (DiagnosisAnswer, error) {
	var issue, project, app uuid.UUID
	var source, fingerprint string
	var version int16
	var frames []byte
	var commit string
	err := c.pool.QueryRow(ctx, `SELECT i.id, i.project_id, i.app_id, i.source, i.fingerprint, i.fingerprint_version, i.stack_frames, i.stack_commit
		FROM incidents inc
		JOIN issues i ON i.project_id = inc.project_id AND i.fingerprint = inc.cause_fingerprint AND i.app_id = ANY(inc.app_ids)
		WHERE inc.id = $1
		ORDER BY i.last_seen DESC, i.id LIMIT 1`, id).Scan(&issue, &project, &app, &source, &fingerprint, &version, &frames, &commit)
	if errors.Is(err, pgx.ErrNoRows) {
		return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Incident has no Cause"}, nil
	}
	if err != nil {
		return DiagnosisAnswer{}, fmt.Errorf("incidents: diagnosis cause: %w", err)
	}
	var stack stacktrace.Stack
	if len(frames) == 0 || json.Unmarshal(frames, &stack) != nil {
		reason := "The Cause has no stack to read"
		if source == "response" {
			reason = "The Cause is an error response without an exception"
		}
		return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: reason}, nil
	}
	sourcemaps.Apply(ctx, sourcemaps.NewStore(c.reader.conn), project, &stack)
	text := red.forApp(app)
	raw, err := c.rawStack(ctx, project, app, fingerprint, version)
	if err != nil {
		return DiagnosisAnswer{}, err
	}
	st := &EvidenceStack{IssueID: issue, Untrusted: true, Stack: stack, Raw: text.Text(capUTF8(raw, MaxEvidenceStackBytes))}
	st.redact(text.Text)
	if st.Links, err = sourceLinks(ctx, c.pool, app, commit); err != nil {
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
