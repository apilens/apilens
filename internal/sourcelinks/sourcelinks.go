// Package sourcelinks builds links from a stack frame to its file and line in
// the app's repository, and from a Deploy to the compare view with the
// previous one. The links are plain URLs built from the repository's address:
// no OAuth, no API call (Incidents v2, Source links).
package sourcelinks

import (
	"context"
	"errors"
	"net/url"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/stacktrace"
)

// Template is what a stack stores to link its frames: the repository, the
// commit that ran and the path mapping, as they were at capture. A URL per
// frame is built from it on read.
type Template struct {
	Repository string `json:"repository" doc:"The repository's https URL."`
	Commit     string `json:"commit" doc:"The commit the occurrence ran."`
	PathFrom   string `json:"path_from,omitempty" doc:"The stack-path prefix the path mapping replaces."`
	PathTo     string `json:"path_to,omitempty" doc:"The repository-path prefix it is replaced with."`
}

type host int

const (
	hostUnknown host = iota
	hostGitHub
	hostGitLab
	hostBitbucket
)

func hostOf(repo string) host {
	u, err := url.Parse(repo)
	if err != nil || u.Hostname() == "" {
		return hostUnknown
	}
	h := strings.ToLower(u.Hostname())
	switch {
	case strings.Contains(h, "github"):
		return hostGitHub
	case strings.Contains(h, "gitlab"):
		return hostGitLab
	case strings.Contains(h, "bitbucket"):
		return hostBitbucket
	}
	return hostUnknown
}

// Host kinds HostKind reports.
const (
	HostGitHub    = "github"
	HostGitLab    = "gitlab"
	HostBitbucket = "bitbucket"
)

// HostKind is the kind of host a repository URL is on, by its hostname:
// HostGitHub, HostGitLab or HostBitbucket; "" for anything else.
func HostKind(repo string) string {
	switch hostOf(repo) {
	case hostGitHub:
		return HostGitHub
	case hostGitLab:
		return HostGitLab
	case hostBitbucket:
		return HostBitbucket
	}
	return ""
}

// CommitURL is the page of one commit, for GitHub and GitLab; "" otherwise.
func CommitURL(repo, sha string) string {
	if repo == "" || sha == "" {
		return ""
	}
	repo = strings.TrimRight(repo, "/")
	switch hostOf(repo) {
	case hostGitHub:
		return repo + "/commit/" + sha
	case hostGitLab:
		return repo + "/-/commit/" + sha
	}
	return ""
}

// Mapped applies the path mapping to a stack path and returns the repository
// path: the prefix PathFrom is replaced by PathTo and leading "./" and "/"
// are dropped.
func (t Template) Mapped(file string) string {
	if t.PathFrom != "" && strings.HasPrefix(file, t.PathFrom) {
		file = t.PathTo + strings.TrimPrefix(file, t.PathFrom)
	} else if t.PathFrom == "" {
		file = t.PathTo + file
	}
	file = strings.TrimPrefix(file, "./")
	return strings.TrimLeft(file, "/")
}

func escapePath(p string) string {
	segments := strings.Split(p, "/")
	for i, s := range segments {
		segments[i] = url.PathEscape(s)
	}
	return strings.Join(segments, "/")
}

// FileURL is the link to file at line on the commit; "" when there is no
// repository, commit or file, or the repository's host is not GitHub, GitLab
// or Bitbucket. Line 0 links the file.
func (t Template) FileURL(file string, line int) string {
	if t.Repository == "" || t.Commit == "" || file == "" {
		return ""
	}
	path := escapePath(t.Mapped(file))
	if path == "" {
		return ""
	}
	base := strings.TrimRight(t.Repository, "/")
	var out, anchor string
	switch hostOf(base) {
	case hostGitHub:
		out, anchor = base+"/blob/"+t.Commit+"/"+path, "#L"
	case hostGitLab:
		out, anchor = base+"/-/blob/"+t.Commit+"/"+path, "#L"
	case hostBitbucket:
		out = base + "/src/" + t.Commit + "/" + path
		if line > 0 {
			name := path[strings.LastIndex(path, "/")+1:]
			return out + "#" + name + "-" + strconv.Itoa(line)
		}
		return out
	default:
		return ""
	}
	if line > 0 {
		out += anchor + strconv.Itoa(line)
	}
	return out
}

// CompareURL is the compare view between two commits, for GitHub and GitLab;
// "" otherwise (Bitbucket's layout differs by plan) or when a commit is missing.
func CompareURL(repo, base, head string) string {
	if repo == "" || base == "" || head == "" {
		return ""
	}
	repo = strings.TrimRight(repo, "/")
	switch hostOf(repo) {
	case hostGitHub:
		return repo + "/compare/" + base + "..." + head
	case hostGitLab:
		return repo + "/-/compare/" + base + "..." + head
	}
	return ""
}

// Querier is the part of a pgx pool or transaction Load needs.
type Querier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Load is the link template of the app at commit: the repository the app
// picked from its organization's Repository connection, else its own, else
// the project's, with the app's path mapping. The template is empty of a
// repository when none is set.
func Load(ctx context.Context, q Querier, app uuid.UUID, commit string) (Template, error) {
	t := Template{Commit: commit}
	err := q.QueryRow(ctx, `SELECT COALESCE(rc.base_url || '/' || a.connected_repository, a.repository_url, p.repository_url, ''), a.path_from, a.path_to
		FROM apps a JOIN projects p ON p.id = a.project_id
		LEFT JOIN repository_connections rc ON rc.org_id = p.org_id AND a.connected_repository IS NOT NULL
		WHERE a.id = $1`, app).Scan(&t.Repository, &t.PathFrom, &t.PathTo)
	if errors.Is(err, pgx.ErrNoRows) {
		return Template{Commit: commit}, nil
	}
	return t, err
}

// Link sets the URL of every in-app frame of stack (a nil stack is left alone).
func (t Template) Link(stack *stacktrace.Stack) {
	if stack == nil {
		return
	}
	for i := range stack.Exceptions {
		frames := stack.Exceptions[i].Frames
		for j := range frames {
			if frames[j].InApp {
				frames[j].URL = t.FileURL(frames[j].File, frames[j].Line)
			}
		}
	}
}
