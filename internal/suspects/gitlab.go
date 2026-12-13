package suspects

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/repoconn"
)

// GitLab is the Host of a GitLab.com or self-managed GitLab connection. A
// repository is the project's full path ("group/subgroup/project"), sent
// URL-encoded as the project id; paths are under /api/v4.
type GitLab struct {
	org uuid.UUID
	api fetcher
}

// NewGitLab returns the GitLab Host of org over api.
func NewGitLab(org uuid.UUID, api fetcher) GitLab { return GitLab{org: org, api: api} }

func (g GitLab) get(ctx context.Context, path string, out any) (http.Header, error) {
	return g.api.Fetch(ctx, g.org, http.MethodGet, path, nil, out)
}

func project(repo string) string { return "/projects/" + url.PathEscape(repo) }

type glDiff struct {
	NewPath   string `json:"new_path"`
	OldPath   string `json:"old_path"`
	TooLarge  bool   `json:"too_large"`
	Collapsed bool   `json:"collapsed"`
}

// Compare calls GitLab's compare, which lists every commit of the range,
// oldest first, and the diffs of the whole range. Like GitHub's cap, only
// the latest MaxCompareCommits are kept. A comparison that timed out lists
// its commits but may lack diffs, and a too large or collapsed diff has no
// patch: either way the diffs are incomplete.
func (g GitLab) Compare(ctx context.Context, repo, base, head string) (Comparison, error) {
	var out struct {
		Commits []struct {
			ID         string    `json:"id"`
			Message    string    `json:"message"`
			Title      string    `json:"title"`
			AuthorName string    `json:"author_name"`
			CreatedAt  time.Time `json:"created_at"`
		} `json:"commits"`
		Diffs   []glDiff `json:"diffs"`
		Timeout bool     `json:"compare_timeout"`
	}
	q := url.Values{"from": {base}, "to": {head}}
	if _, err := g.get(ctx, project(repo)+"/repository/compare?"+q.Encode(), &out); err != nil {
		return Comparison{}, err
	}
	cmp := Comparison{Total: len(out.Commits), FilesTruncated: out.Timeout, DiffsIncomplete: out.Timeout}
	commits := out.Commits[max(0, len(out.Commits)-MaxCompareCommits):]
	for _, c := range commits {
		msg := c.Message
		if msg == "" {
			msg = c.Title
		}
		cmp.Commits = append(cmp.Commits, HostCommit{SHA: c.ID, Message: msg, Author: c.AuthorName, Time: c.CreatedAt})
	}
	for _, d := range out.Diffs {
		cmp.Files = append(cmp.Files, d.NewPath)
		if d.OldPath != "" && d.OldPath != d.NewPath {
			cmp.Files = append(cmp.Files, d.OldPath)
		}
		if d.TooLarge || d.Collapsed {
			cmp.DiffsIncomplete = true
		}
	}
	return cmp, nil
}

// CommitFiles lists a commit's files from its paged diff.
func (g GitLab) CommitFiles(ctx context.Context, repo, sha string) ([]string, error) {
	var files []string
	for page := 1; page <= maxCommitFilePages; page++ {
		var out []glDiff
		h, err := g.get(ctx, project(repo)+"/repository/commits/"+url.PathEscape(sha)+"/diff?per_page=100&page="+strconv.Itoa(page), &out)
		if err != nil {
			return nil, err
		}
		for _, d := range out {
			files = append(files, d.NewPath)
		}
		if h.Get("X-Next-Page") == "" && !strings.Contains(h.Get("Link"), `rel="next"`) {
			break
		}
	}
	return files, nil
}

// Blame is GitLab's REST blame of path at ref: consecutive runs of lines,
// each with the commit that last changed them. A path missing at ref has
// none.
func (g GitLab) Blame(ctx context.Context, repo, ref, path string) ([]BlameRange, error) {
	var out []struct {
		Commit struct {
			ID string `json:"id"`
		} `json:"commit"`
		Lines []string `json:"lines"`
	}
	_, err := g.get(ctx, project(repo)+"/repository/files/"+url.PathEscape(path)+"/blame?ref="+url.QueryEscape(ref), &out)
	if notFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	ranges := make([]BlameRange, 0, len(out))
	line := 1
	for _, r := range out {
		if len(r.Lines) == 0 {
			continue
		}
		ranges = append(ranges, BlameRange{Start: line, End: line + len(r.Lines) - 1, SHA: r.Commit.ID})
		line += len(r.Lines)
	}
	return ranges, nil
}

// HasFile asks for path's metadata at ref; 404 is a miss.
func (g GitLab) HasFile(ctx context.Context, repo, ref, path string) (bool, error) {
	_, err := g.api.Fetch(ctx, g.org, http.MethodHead, project(repo)+"/repository/files/"+url.PathEscape(path)+"?ref="+url.QueryEscape(ref), nil, nil)
	if notFound(err) {
		return false, nil
	}
	return err == nil, err
}

func notFound(err error) bool {
	var up *repoconn.UpstreamError
	return errors.As(err, &up) && up.Status == http.StatusNotFound
}
