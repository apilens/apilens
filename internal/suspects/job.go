package suspects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/repoconn"
	"github.com/apilens/apilens/internal/sourcelinks"
	"github.com/apilens/apilens/internal/sourcemaps"
	"github.com/apilens/apilens/internal/stacktrace"
)

// Interval is how often the job runs.
const Interval = time.Minute

const (
	// batch is how many answers one run works.
	batch = 20
	// discoverLimit is how many Issues one run adds as new subjects.
	discoverLimit = 200
	// activeWindow is how recently an Issue was seen to be searched at all.
	activeWindow = 7 * 24 * time.Hour
	// recheckNotKnown is how often a Not known answer is looked at again,
	// since the setup gap may have been closed.
	recheckNotKnown = 15 * time.Minute
	// retryRateLimited and retryError are the waits after a failed attempt.
	retryRateLimited = 5 * time.Minute
	retryError       = 10 * time.Minute
	maxMessage       = 200
)

// refPattern is what a commit may look like before it goes into a URL.
var refPattern = regexp.MustCompile(`^[0-9A-Za-z._-]{4,128}$`)

// Options tune a Job; the zero value is for production.
type Options struct {
	// Now is the clock; nil is time.Now.
	Now func() time.Time
	// SourceMaps maps minified frames before their files are looked up; nil
	// leaves frames as stored.
	SourceMaps sourcemaps.Loader
}

// Job computes the Suspect commits of Issues and Incidents.
type Job struct {
	pool   *pgxpool.Pool
	hosts  Hosts
	logger *slog.Logger
	opts   Options
}

// New returns a Job over the Postgres pool and the organizations' hosts.
func New(pool *pgxpool.Pool, hosts Hosts, logger *slog.Logger, opts Options) *Job {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Job{pool: pool, hosts: hosts, logger: logger, opts: opts}
}

type subject struct {
	issue  uuid.UUID
	deploy int64
}

// Run adds the Issues that have no answer yet and works the answers that are
// due. A failing answer keeps its previous result and is retried later; Run
// itself fails only when it cannot read its queue.
func (j *Job) Run(ctx context.Context) error {
	now := j.opts.Now()
	if _, err := j.pool.Exec(ctx, `INSERT INTO suspect_commits (issue_id, deploy_id, next_attempt_at)
		SELECT i.id, d.id, $1 FROM issues i `+issueDeployJoin+`
		WHERE COALESCE(i.regressed_in_release, i.first_seen_release) IS NOT NULL AND i.last_seen > $2
			AND NOT EXISTS (SELECT 1 FROM suspect_commits s WHERE s.issue_id = i.id AND s.deploy_id = d.id)
		ORDER BY i.last_seen DESC LIMIT $3
		ON CONFLICT DO NOTHING`, now, now.Add(-activeWindow), discoverLimit); err != nil {
		return fmt.Errorf("suspects: discover: %w", err)
	}
	rows, err := j.pool.Query(ctx, `SELECT s.issue_id, s.deploy_id FROM suspect_commits s JOIN issues i ON i.id = s.issue_id
		WHERE s.next_attempt_at <= $1 AND (s.result IS NULL OR i.last_seen > $2)
		ORDER BY s.next_attempt_at LIMIT $3`, now, now.Add(-activeWindow), batch)
	if err != nil {
		return fmt.Errorf("suspects: due: %w", err)
	}
	var due []subject
	for rows.Next() {
		var s subject
		if err := rows.Scan(&s.issue, &s.deploy); err != nil {
			rows.Close()
			return fmt.Errorf("suspects: scan due: %w", err)
		}
		due = append(due, s)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("suspects: due: %w", err)
	}
	for _, s := range due {
		if err := j.work(ctx, s); err != nil && ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return nil
}

// work answers one subject and stores the answer, or on failure keeps the
// previous answer and schedules a retry.
func (j *Job) work(ctx context.Context, s subject) error {
	now := j.opts.Now()
	res, err := j.compute(ctx, s)
	if err != nil {
		wait := retryError
		if errors.Is(err, repoconn.ErrRateLimited) {
			wait = retryRateLimited
		}
		j.logger.WarnContext(ctx, "suspect commits: attempt failed, keeping the previous answer", "issue", s.issue, "deploy", s.deploy, "retry_in", wait, "error", err)
		_, uerr := j.pool.Exec(ctx, `UPDATE suspect_commits SET attempted_at = $3, next_attempt_at = $4, last_error = $5 WHERE issue_id = $1 AND deploy_id = $2`,
			s.issue, s.deploy, now, now.Add(wait), truncate(err.Error(), 300))
		return errors.Join(err, uerr)
	}
	res.ComputedAt = now.UTC()
	raw, err := json.Marshal(res)
	if err != nil {
		return fmt.Errorf("suspects: encode result: %w", err)
	}
	var next *time.Time
	if res.State == StateNotKnown {
		at := now.Add(recheckNotKnown)
		next = &at
	}
	_, err = j.pool.Exec(ctx, `UPDATE suspect_commits SET result = $3, computed_at = $4, attempted_at = $4, next_attempt_at = $5, last_error = ''
		WHERE issue_id = $1 AND deploy_id = $2`, s.issue, s.deploy, raw, now, next)
	if err != nil {
		return fmt.Errorf("suspects: store result: %w", err)
	}
	return nil
}

type subjectRow struct {
	project, app, org uuid.UUID
	source            string
	frames            []byte
	connected         string
	release, commit   string
	hasPrevious       bool
	previousCommit    string
}

func (j *Job) load(ctx context.Context, s subject) (subjectRow, error) {
	var r subjectRow
	err := j.pool.QueryRow(ctx, `SELECT i.project_id, i.app_id, p.org_id, i.source, i.stack_frames, COALESCE(a.connected_repository, ''),
			d.release, d.commit, prev.id IS NOT NULL, COALESCE(prev.commit, '')
		FROM issues i JOIN apps a ON a.id = i.app_id JOIN projects p ON p.id = i.project_id
		JOIN deploys d ON d.id = $2 LEFT JOIN deploys prev ON prev.id = d.previous_id
		WHERE i.id = $1`, s.issue, s.deploy).
		Scan(&r.project, &r.app, &r.org, &r.source, &r.frames, &r.connected, &r.release, &r.commit, &r.hasPrevious, &r.previousCommit)
	return r, err
}

// frame is an in-app frame with its path in the repository.
type frame struct {
	file, path, function string
	line                 int
}

// topFrames are the first MaxFrames distinct in-app frames, innermost first.
func topFrames(stack stacktrace.Stack, t sourcelinks.Template) []frame {
	var out []frame
	for _, e := range stack.Exceptions {
		for _, f := range e.Frames {
			if !f.InApp || len(out) == MaxFrames {
				continue
			}
			p := t.Mapped(f.File)
			if p == "" || slices.ContainsFunc(out, func(o frame) bool { return o.path == p && o.line == f.Line }) {
				continue
			}
			out = append(out, frame{file: f.File, path: p, line: f.Line, function: f.Function})
		}
	}
	return out
}

func setup(label string) *Setup { return &Setup{Label: label, Path: "/apps"} }

// compute reaches the answer for a subject. Not known answers come back as
// results; an error means the host could not be asked.
func (j *Job) compute(ctx context.Context, s subject) (Result, error) {
	r, err := j.load(ctx, s)
	if errors.Is(err, pgx.ErrNoRows) {
		return NotKnown("The Issue or the Deploy no longer exists"), nil
	}
	if err != nil {
		return Result{}, err
	}
	tmpl, err := sourcelinks.Load(ctx, j.pool, r.app, r.commit)
	if err != nil {
		return Result{}, err
	}
	if sourcelinks.HostKind(tmpl.Repository) == sourcelinks.HostBitbucket {
		return NotKnown(ReasonBitbucket), nil
	}
	if r.commit == "" {
		return NotKnown(ReasonNoCommit), nil
	}
	if r.connected == "" {
		res := NotKnown(ReasonNoConnection)
		res.Setup = setup("Connect a repository")
		return res, nil
	}
	host, err := j.hosts.For(ctx, r.org)
	switch {
	case errors.Is(err, repoconn.ErrNotConnected):
		res := NotKnown(ReasonNoConnection)
		res.Setup = setup("Connect a repository")
		return res, nil
	case errors.Is(err, repoconn.ErrBroken):
		res := NotKnown(ReasonBroken)
		res.Setup = setup("Reconnect the repository")
		return res, nil
	case err != nil:
		return Result{}, err
	}

	var stack stacktrace.Stack
	if len(r.frames) == 0 || json.Unmarshal(r.frames, &stack) != nil {
		return NotKnown(ReasonNoFrames), nil
	}
	if j.opts.SourceMaps != nil {
		sourcemaps.Apply(ctx, j.opts.SourceMaps, r.project, &stack)
	}
	if top := stack.TopInApp(); top == nil {
		return NotKnown(ReasonNoFrames), nil
	} else if top.SourceMapMissing {
		res := NotKnown(ReasonSourceMap)
		res.Setup = &Setup{Label: "Set up source maps", Path: "/settings/sdk"}
		return res, nil
	}
	frames := topFrames(stack, tmpl)
	if len(frames) == 0 || !refPattern.MatchString(r.commit) {
		return NotKnown(ReasonNoFrames), nil
	}

	return j.search(ctx, host, tmpl, r, frames)
}

func (j *Job) search(ctx context.Context, host Host, tmpl sourcelinks.Template, r subjectRow, frames []frame) (Result, error) {
	repo := r.connected
	ok, err := host.HasFile(ctx, repo, r.commit, frames[0].path)
	if err != nil {
		return j.gap(err)
	}
	if !ok {
		res := NotKnown(ReasonPathMapping)
		res.Gap, res.Setup = GapPathMapping, setup("Set the path mapping")
		return res, nil
	}
	if !r.hasPrevious {
		return NotKnown(ReasonNoPrevious), nil
	}
	if r.previousCommit == "" {
		return NotKnown(ReasonNoCommit), nil
	}
	if !refPattern.MatchString(r.previousCommit) {
		return NotKnown("The previous Deploy's commit is not a usable commit"), nil
	}

	cmp, err := host.Compare(ctx, repo, r.previousCommit, r.commit)
	if err != nil {
		return j.gap(err)
	}
	res := Result{
		State: StateFound, Commits: []Commit{}, Untrusted: true, Base: r.previousCommit, Head: r.commit,
		CompareURL: sourcelinks.CompareURL(tmpl.Repository, r.previousCommit, r.commit),
		Checked:    len(cmp.Commits), Total: cmp.Total, Partial: cmp.Total > len(cmp.Commits) || cmp.DiffsIncomplete,
	}
	partial := ""
	if cmp.Total > len(cmp.Commits) {
		partial = fmt.Sprintf("Only the latest %d of %d commits were checked", res.Checked, res.Total)
	}
	if cmp.DiffsIncomplete {
		partial = strings.TrimPrefix(partial+". The host cut the range's diffs short, so a change may have been missed", ". ")
	}
	res.Reason = partial

	changed := map[string]bool{}
	for _, f := range cmp.Files {
		changed[f] = true
	}
	var touched []frame
	for _, f := range frames {
		if changed[f.path] || cmp.FilesTruncated {
			touched = append(touched, f)
		}
	}
	if len(touched) == 0 {
		res.Reason = strings.TrimSpace("No commit in the range changed the files of the failing frames. " + partial)
		return res, nil
	}

	byCommit := map[string]HostCommit{}
	for _, c := range cmp.Commits {
		byCommit[c.SHA] = c
	}
	picked := map[string]bool{}
	add := func(c HostCommit, f frame, match string) {
		picked[c.SHA] = true
		res.Commits = append(res.Commits, Commit{
			SHA: c.SHA, URL: sourcelinks.CommitURL(tmpl.Repository, c.SHA), Message: firstLine(c.Message), Author: c.Author, Time: c.Time.UTC(),
			File: f.file, Line: f.line, Function: f.function, Match: match,
		})
	}

	blames := map[string][]BlameRange{}
	for _, f := range touched {
		if f.line <= 0 {
			continue
		}
		ranges, seen := blames[f.path]
		if !seen {
			if ranges, err = host.Blame(ctx, repo, r.commit, f.path); err != nil {
				return j.gap(err)
			}
			blames[f.path] = ranges
		}
		for _, br := range ranges {
			if f.line < br.Start || f.line > br.End {
				continue
			}
			if c, in := byCommit[br.SHA]; in && !picked[br.SHA] {
				add(c, f, MatchLine)
			}
			break
		}
	}

	if len(res.Commits) < MaxCommits {
		newestFirst := slices.Clone(cmp.Commits)
		slices.Reverse(newestFirst)
		files := make(map[string][]string, len(newestFirst))
		for _, f := range touched {
			for _, c := range newestFirst {
				if len(res.Commits) == MaxCommits {
					break
				}
				if picked[c.SHA] {
					continue
				}
				if _, have := files[c.SHA]; !have {
					if files[c.SHA], err = j.commitFiles(ctx, host, tmpl.Repository, repo, c.SHA); err != nil {
						return j.gap(err)
					}
				}
				if slices.Contains(files[c.SHA], f.path) {
					add(c, f, MatchFile)
				}
			}
		}
	}
	res.Commits = res.Commits[:min(len(res.Commits), MaxCommits)]
	if len(res.Commits) == 0 {
		res.Reason = strings.TrimSpace("No commit in the range changed the failing code. " + partial)
	}
	return res, nil
}

// gap turns a connection found broken into the setup gap; other errors stay
// errors.
func (j *Job) gap(err error) (Result, error) {
	if errors.Is(err, repoconn.ErrBroken) {
		res := NotKnown(ReasonBroken)
		res.Setup = setup("Reconnect the repository")
		return res, nil
	}
	return Result{}, err
}

// commitFiles reads a commit's files from the cache or the host; a commit
// never changes, so what is read is kept for good.
func (j *Job) commitFiles(ctx context.Context, host Host, key, repo, sha string) ([]string, error) {
	var files []string
	err := j.pool.QueryRow(ctx, `SELECT files FROM suspect_commit_files WHERE repository = $1 AND sha = $2`, key, sha).Scan(&files)
	if err == nil {
		return files, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("suspects: cached files: %w", err)
	}
	if files, err = host.CommitFiles(ctx, repo, sha); err != nil {
		return nil, err
	}
	if files == nil {
		files = []string{}
	}
	if _, err := j.pool.Exec(ctx, `INSERT INTO suspect_commit_files (repository, sha, files) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, key, sha, files); err != nil {
		return nil, fmt.Errorf("suspects: cache files: %w", err)
	}
	return files, nil
}

func firstLine(msg string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(msg), "\n")
	return truncate(strings.TrimSpace(line), maxMessage)
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// Args is the periodic job.
type Args struct{}

// Kind is the job's name.
func (Args) Kind() string { return "suspects.compute" }

// Worker works Args.
type Worker struct {
	river.WorkerDefaults[Args]
	job *Job
}

// NewWorker returns the worker of the job.
func NewWorker(j *Job) *Worker { return &Worker{job: j} }

// Work runs the job.
func (w *Worker) Work(ctx context.Context, _ *river.Job[Args]) error { return w.job.Run(ctx) }
