package github

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Bounds of one compare.
const (
	// MaxCompareCommits is the most commits read from one range (GitHub's
	// compare pages hold 250 at most).
	MaxCompareCommits = 250
	// MaxCommitsWithFiles is how many of a range's newest commits get the
	// files they changed: one request each.
	MaxCommitsWithFiles = 50
)

// File is a file a commit changed: Change is A, M, D or R as release_commits
// keeps it.
type File struct {
	Path   string `json:"path"`
	Change string `json:"change"`
}

// Commit is a commit as the server keeps it.
type Commit struct {
	SHA         string
	Repository  string
	Message     string
	AuthorName  string
	AuthorEmail string
	CommittedAt *time.Time
	Files       []File
}

type apiCommit struct {
	SHA    string `json:"sha"`
	Commit struct {
		Message string `json:"message"`
		Author  struct {
			Name  string    `json:"name"`
			Email string    `json:"email"`
			Date  time.Time `json:"date"`
		} `json:"author"`
	} `json:"commit"`
	Files []struct {
		Filename string `json:"filename"`
		Status   string `json:"status"`
	} `json:"files"`
}

func (c apiCommit) commit(repo string) Commit {
	out := Commit{SHA: strings.ToLower(c.SHA), Repository: repo, Message: c.Commit.Message, AuthorName: c.Commit.Author.Name, AuthorEmail: c.Commit.Author.Email}
	if !c.Commit.Author.Date.IsZero() {
		at := c.Commit.Author.Date.UTC()
		out.CommittedAt = &at
	}
	return out
}

// change maps a GitHub file status to release_commits' change letter.
func change(status string) string {
	switch status {
	case "added", "copied":
		return "A"
	case "removed":
		return "D"
	case "renamed":
		return "R"
	}
	return "M"
}

// repoPath is /repos/<owner>/<name>.
func (a *App) repoPath(owner, repo string) string {
	return a.api + "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo)
}

// Compare returns the commits after base up to and including head in
// owner/repo, newest first (position 0 is head), at most MaxCompareCommits;
// the newest MaxCommitsWithFiles carry the files they changed.
func (a *App) Compare(ctx context.Context, installation int64, owner, repo, base, head string) ([]Commit, error) {
	tok, err := a.InstallationToken(ctx, installation)
	if err != nil {
		return nil, err
	}
	auth := "Bearer " + tok
	full := owner + "/" + repo
	var raw []apiCommit
	for page := 1; len(raw) < MaxCompareCommits; page++ {
		var out struct {
			TotalCommits int         `json:"total_commits"`
			Commits      []apiCommit `json:"commits"`
		}
		target := fmt.Sprintf("%s/compare/%s...%s?per_page=100&page=%d", a.repoPath(owner, repo), url.PathEscape(base), url.PathEscape(head), page)
		if err := a.do(ctx, http.MethodGet, target, auth, nil, &out); err != nil {
			return nil, err
		}
		raw = append(raw, out.Commits...)
		if len(out.Commits) < 100 || len(raw) >= out.TotalCommits {
			break
		}
	}
	if len(raw) > MaxCompareCommits {
		raw = raw[:MaxCompareCommits]
	}
	// The compare lists the oldest first.
	commits := make([]Commit, 0, len(raw))
	for i := len(raw) - 1; i >= 0; i-- {
		commits = append(commits, raw[i].commit(full))
	}
	for i := range commits {
		if i >= MaxCommitsWithFiles {
			break
		}
		var c apiCommit
		if err := a.do(ctx, http.MethodGet, a.repoPath(owner, repo)+"/commits/"+url.PathEscape(commits[i].SHA), auth, nil, &c); err != nil {
			return nil, err
		}
		files := make([]File, 0, len(c.Files))
		for _, f := range c.Files {
			files = append(files, File{Path: f.Filename, Change: change(f.Status)})
		}
		commits[i].Files = files
	}
	return commits, nil
}

const blameQuery = `query($owner: String!, $name: String!, $ref: String!, $path: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $ref) {
      ... on Commit {
        blame(path: $path) {
          ranges {
            startingLine
            endingLine
            commit { oid message committedDate author { name email } }
          }
        }
      }
    }
  }
}`

type blameResponse struct {
	Data struct {
		Repository *struct {
			Object *struct {
				Blame *struct {
					Ranges []struct {
						StartingLine int `json:"startingLine"`
						EndingLine   int `json:"endingLine"`
						Commit       struct {
							OID           string    `json:"oid"`
							Message       string    `json:"message"`
							CommittedDate time.Time `json:"committedDate"`
							Author        struct {
								Name  string `json:"name"`
								Email string `json:"email"`
							} `json:"author"`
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

// Blame returns the commit that last changed line of path in owner/repo as
// of ref. ErrNotFound when the repository, ref, file or line is not there.
func (a *App) Blame(ctx context.Context, installation int64, owner, repo, ref, path string, line int) (Commit, error) {
	tok, err := a.InstallationToken(ctx, installation)
	if err != nil {
		return Commit{}, err
	}
	var out blameResponse
	body := map[string]any{"query": blameQuery, "variables": map[string]any{"owner": owner, "name": repo, "ref": ref, "path": path}}
	if err := a.do(ctx, http.MethodPost, a.graphql, "Bearer "+tok, body, &out); err != nil {
		return Commit{}, err
	}
	for _, e := range out.Errors {
		if e.Type == "NOT_FOUND" {
			return Commit{}, ErrNotFound
		}
	}
	if len(out.Errors) > 0 {
		return Commit{}, errors.New("github: blame: " + out.Errors[0].Message)
	}
	r := out.Data.Repository
	if r == nil || r.Object == nil || r.Object.Blame == nil {
		return Commit{}, ErrNotFound
	}
	for _, rg := range r.Object.Blame.Ranges {
		if line >= rg.StartingLine && line <= rg.EndingLine {
			c := rg.Commit
			at := c.CommittedDate.UTC()
			out := Commit{SHA: strings.ToLower(c.OID), Repository: owner + "/" + repo, Message: c.Message, AuthorName: c.Author.Name, AuthorEmail: c.Author.Email}
			if !at.IsZero() {
				out.CommittedAt = &at
			}
			return out, nil
		}
	}
	return Commit{}, ErrNotFound
}
