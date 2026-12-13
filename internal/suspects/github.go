package suspects

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/repoconn"
)

// NewHosts returns the Hosts of the organizations' Repository connections:
// GitHub (below) or GitLab (gitlab.go).
func NewHosts(svc *repoconn.Service) Hosts { return connections{svc: svc} }

type connections struct{ svc *repoconn.Service }

func (c connections) For(ctx context.Context, org uuid.UUID) (Host, error) {
	conn, err := c.svc.Connection(ctx, org)
	if err != nil {
		return nil, err
	}
	switch conn.Kind {
	case repoconn.KindGitHub:
		return GitHub{org: org, api: c.svc}, nil
	case repoconn.KindGitLab:
		return GitLab{org: org, api: c.svc}, nil
	}
	return nil, fmt.Errorf("suspects: no host for connection kind %q", conn.Kind)
}

// fetcher is repoconn.Service's call into an organization's host, as its
// GitHub installation or its GitLab OAuth application.
type fetcher interface {
	Fetch(ctx context.Context, org uuid.UUID, method, path string, body, out any) (http.Header, error)
}

// GitHub is the Host of a GitHub (or Enterprise Server) connection.
type GitHub struct {
	org uuid.UUID
	api fetcher
}

// NewGitHub returns the GitHub Host of org over api.
func NewGitHub(org uuid.UUID, api fetcher) GitHub { return GitHub{org: org, api: api} }

func (g GitHub) get(ctx context.Context, path string, out any) (http.Header, error) {
	return g.api.Fetch(ctx, g.org, http.MethodGet, path, nil, out)
}

func escapePath(p string) string {
	parts := strings.Split(p, "/")
	for i, s := range parts {
		parts[i] = url.PathEscape(s)
	}
	return strings.Join(parts, "/")
}

type ghCommit struct {
	SHA    string `json:"sha"`
	Commit struct {
		Message string `json:"message"`
		Author  struct {
			Name string    `json:"name"`
			Date time.Time `json:"date"`
		} `json:"author"`
	} `json:"commit"`
}

// Compare calls the compare API without paging parameters, which lists the
// latest 250 commits of the range and up to 300 changed files; total_commits
// counts the whole range.
func (g GitHub) Compare(ctx context.Context, repo, base, head string) (Comparison, error) {
	var out struct {
		Total   int        `json:"total_commits"`
		Commits []ghCommit `json:"commits"`
		Files   []struct {
			Filename string `json:"filename"`
		} `json:"files"`
	}
	if _, err := g.get(ctx, "/repos/"+repo+"/compare/"+url.PathEscape(base)+"..."+url.PathEscape(head), &out); err != nil {
		return Comparison{}, err
	}
	cmp := Comparison{Total: max(out.Total, len(out.Commits)), FilesTruncated: len(out.Files) >= MaxCompareFiles}
	for _, c := range out.Commits {
		cmp.Commits = append(cmp.Commits, HostCommit{SHA: c.SHA, Message: c.Commit.Message, Author: c.Commit.Author.Name, Time: c.Commit.Author.Date})
	}
	for _, f := range out.Files {
		cmp.Files = append(cmp.Files, f.Filename)
	}
	return cmp, nil
}

// maxCommitFilePages bounds a commit's files: 100 a page, and GitHub lists at
// most 3000.
const maxCommitFilePages = 30

// CommitFiles lists a commit's files, following the pages GitHub adds past
// 300 files.
func (g GitHub) CommitFiles(ctx context.Context, repo, sha string) ([]string, error) {
	var files []string
	for page := 1; page <= maxCommitFilePages; page++ {
		var out struct {
			Files []struct {
				Filename string `json:"filename"`
			} `json:"files"`
		}
		h, err := g.get(ctx, "/repos/"+repo+"/commits/"+url.PathEscape(sha)+"?per_page=100&page="+strconv.Itoa(page), &out)
		if err != nil {
			return nil, err
		}
		for _, f := range out.Files {
			files = append(files, f.Filename)
		}
		if !strings.Contains(h.Get("Link"), `rel="next"`) {
			break
		}
	}
	return files, nil
}

const blameQuery = `query($owner: String!, $name: String!, $expression: String!, $path: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $expression) {
      ... on Commit { blame(path: $path) { ranges { startingLine endingLine commit { oid } } } }
    }
  }
}`

// Blame is GitHub's GraphQL blame of path at the commit ref; REST has none.
func (g GitHub) Blame(ctx context.Context, repo, ref, path string) ([]BlameRange, error) {
	owner, name, ok := strings.Cut(repo, "/")
	if !ok {
		return nil, fmt.Errorf("suspects: repository %q is not owner/name", repo)
	}
	var out struct {
		Data struct {
			Repository struct {
				Object *struct {
					Blame *struct {
						Ranges []struct {
							Start  int `json:"startingLine"`
							End    int `json:"endingLine"`
							Commit struct {
								OID string `json:"oid"`
							} `json:"commit"`
						} `json:"ranges"`
					} `json:"blame"`
				} `json:"object"`
			} `json:"repository"`
		} `json:"data"`
		Errors []struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"errors"`
	}
	body := map[string]any{"query": blameQuery, "variables": map[string]string{"owner": owner, "name": name, "expression": ref, "path": path}}
	if _, err := g.api.Fetch(ctx, g.org, http.MethodPost, "/graphql", body, &out); err != nil {
		return nil, err
	}
	for _, e := range out.Errors {
		if e.Type == "RATE_LIMITED" {
			return nil, repoconn.ErrRateLimited
		}
	}
	obj := out.Data.Repository.Object
	if obj == nil || obj.Blame == nil {
		return nil, nil
	}
	ranges := make([]BlameRange, len(obj.Blame.Ranges))
	for i, r := range obj.Blame.Ranges {
		ranges[i] = BlameRange{Start: r.Start, End: r.End, SHA: r.Commit.OID}
	}
	return ranges, nil
}

// HasFile asks the contents API for path at ref; 404 is a miss.
func (g GitHub) HasFile(ctx context.Context, repo, ref, path string) (bool, error) {
	_, err := g.get(ctx, "/repos/"+repo+"/contents/"+escapePath(path)+"?ref="+url.QueryEscape(ref), nil)
	var up *repoconn.UpstreamError
	if errors.As(err, &up) && up.Status == http.StatusNotFound {
		return false, nil
	}
	return err == nil, err
}
