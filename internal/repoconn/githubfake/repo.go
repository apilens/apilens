package githubfake

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// maxCompareCommits is how many commits a compare lists without paging
// parameters, the most recent ones, as GitHub does.
const maxCompareCommits = 250

// maxCompareFiles is how many changed files a compare lists.
const maxCompareFiles = 300

// Commit is a commit of a fake repository's linear history.
type Commit struct {
	SHA     string
	Message string
	Author  string
	Date    time.Time
	// Files are the paths the commit changed.
	Files []string
}

// BlameRange is a run of lines last changed by the commit SHA.
type BlameRange struct {
	Start, End int
	SHA        string
}

type repoData struct {
	commits []Commit
	blame   map[string][]BlameRange
	files   map[string]bool
}

type failure struct {
	match  string
	status int
	header http.Header
	times  int
}

func refKey(ref, path string) string { return ref + "\x00" + path }

func (s *Server) repoData(full string) *repoData {
	if s.repos == nil {
		s.repos = map[string]*repoData{}
	}
	key := strings.ToLower(full)
	r := s.repos[key]
	if r == nil {
		r = &repoData{blame: map[string][]BlameRange{}, files: map[string]bool{}}
		s.repos[key] = r
	}
	return r
}

// AddCommits appends commits, oldest first, to the history of repo
// ("owner/name"). Compare answers with the commits after its base up to its
// head, found by SHA.
func (s *Server) AddCommits(repo string, commits ...Commit) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.repoData(repo)
	r.commits = append(r.commits, commits...)
}

// SetBlame sets what blaming path at ref answers for repo.
func (s *Server) SetBlame(repo, ref, path string, ranges ...BlameRange) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.repoData(repo).blame[refKey(ref, path)] = ranges
}

// AddFile makes path exist at ref in repo, as the contents API sees it.
func (s *Server) AddFile(repo, ref, path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.repoData(repo).files[refKey(ref, path)] = true
}

// Fail answers the next times requests whose path contains match with status
// and header, as a rate limit or an outage would. A negative times fails
// every request until ClearFailures.
func (s *Server) Fail(match string, status int, header http.Header, times int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failures = append(s.failures, &failure{match: match, status: status, header: header, times: times})
}

// ClearFailures removes every failure Fail set.
func (s *Server) ClearFailures() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failures = nil
}

// injected answers a request a failure matches; it reports whether it did.
func (s *Server) injected(w http.ResponseWriter, path string) bool {
	s.mu.Lock()
	var hit *failure
	for _, f := range s.failures {
		if f.times != 0 && strings.Contains(path, f.match) {
			hit = f
			if f.times > 0 {
				f.times--
			}
			break
		}
	}
	s.mu.Unlock()
	if hit == nil {
		return false
	}
	for k, v := range hit.header {
		w.Header()[k] = v
	}
	message(w, hit.status, "injected failure")
	return true
}

// repoRoute splits "/repos/{owner}/{repo}/{rest}".
func repoRoute(path string) (full, rest string, ok bool) {
	p, ok := strings.CutPrefix(path, "/repos/")
	if !ok {
		return "", "", false
	}
	parts := strings.SplitN(p, "/", 3)
	if len(parts) < 3 {
		return "", "", false
	}
	return parts[0] + "/" + parts[1], parts[2], true
}

// repoFor authenticates the request and returns the repository's data, 404
// when the installation cannot read the repository.
func (s *Server) repoFor(w http.ResponseWriter, r *http.Request, full string) *repoData {
	in := s.installationFor(w, r)
	if in == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, repo := range in.repos {
		if strings.EqualFold(repo.FullName, full) {
			return s.repoData(full)
		}
	}
	message(w, http.StatusNotFound, "Not Found")
	return nil
}

func (s *Server) repoAPI(w http.ResponseWriter, r *http.Request, path string) bool {
	full, rest, ok := repoRoute(path)
	if !ok || r.Method != http.MethodGet {
		return false
	}
	switch {
	case strings.HasPrefix(rest, "compare/"):
		s.compare(w, r, full, strings.TrimPrefix(rest, "compare/"))
	case strings.HasPrefix(rest, "commits/"):
		s.commit(w, r, full, strings.TrimPrefix(rest, "commits/"))
	case strings.HasPrefix(rest, "contents/"):
		s.contents(w, r, full, strings.TrimPrefix(rest, "contents/"))
	default:
		return false
	}
	return true
}

func commitJSON(c Commit) map[string]any {
	return map[string]any{
		"sha": c.SHA,
		"commit": map[string]any{
			"message": c.Message,
			"author":  map[string]any{"name": c.Author, "date": c.Date.UTC().Format(time.RFC3339)},
		},
		"author": map[string]any{"login": strings.ToLower(strings.ReplaceAll(c.Author, " ", "-"))},
	}
}

func fileList(commits []Commit, limit int) []map[string]any {
	seen := map[string]bool{}
	out := []map[string]any{}
	for _, c := range commits {
		for _, f := range c.Files {
			if !seen[f] && len(out) < limit {
				seen[f] = true
				out = append(out, map[string]any{"filename": f, "status": "modified"})
			}
		}
	}
	return out
}

func indexOf(commits []Commit, sha string) int {
	for i, c := range commits {
		if c.SHA == sha {
			return i
		}
	}
	return -1
}

func paging(r *http.Request) (page, perPage int, paged bool) {
	q := r.URL.Query()
	page, perPage = 1, 30
	if n, err := strconv.Atoi(q.Get("page")); err == nil && n > 0 {
		page, paged = n, true
	}
	if n, err := strconv.Atoi(q.Get("per_page")); err == nil && n > 0 {
		perPage, paged = min(n, 100), true
	}
	return page, perPage, paged
}

func (s *Server) compare(w http.ResponseWriter, r *http.Request, full, basehead string) {
	repo := s.repoFor(w, r, full)
	if repo == nil {
		return
	}
	basehead, _ = url.PathUnescape(basehead)
	base, head, ok := strings.Cut(basehead, "...")
	s.mu.Lock()
	history := append([]Commit(nil), repo.commits...)
	s.mu.Unlock()
	bi, hi := indexOf(history, base), indexOf(history, head)
	if !ok || bi < 0 || hi < 0 || hi < bi {
		message(w, http.StatusNotFound, "Not Found")
		return
	}
	between := history[bi+1 : hi+1]
	listed, files := between, fileList(between, maxCompareFiles)
	if page, perPage, paged := paging(r); paged {
		start := min((page-1)*perPage, len(between))
		listed = between[start:min(start+perPage, len(between))]
		if page > 1 {
			files = []map[string]any{}
		}
	} else if len(listed) > maxCompareCommits {
		listed = listed[len(listed)-maxCompareCommits:]
	}
	commits := make([]map[string]any, len(listed))
	for i, c := range listed {
		commits[i] = commitJSON(c)
	}
	reply(w, http.StatusOK, map[string]any{
		"status": "ahead", "ahead_by": len(between), "behind_by": 0, "total_commits": len(between),
		"commits": commits, "files": files,
	})
}

func (s *Server) commit(w http.ResponseWriter, r *http.Request, full, sha string) {
	repo := s.repoFor(w, r, full)
	if repo == nil {
		return
	}
	s.mu.Lock()
	history := append([]Commit(nil), repo.commits...)
	s.mu.Unlock()
	i := indexOf(history, sha)
	if i < 0 {
		message(w, http.StatusNotFound, "No commit found for SHA: "+sha)
		return
	}
	c := history[i]
	page, perPage, _ := paging(r)
	perPage = max(perPage, 1)
	if r.URL.Query().Get("per_page") == "" {
		perPage = 300
	}
	start := min((page-1)*perPage, len(c.Files))
	end := min(start+perPage, len(c.Files))
	if end < len(c.Files) {
		w.Header().Set("Link", fmt.Sprintf(`<%s/api/v3/repos/%s/commits/%s?per_page=%d&page=%d>; rel="next"`, s.URL, full, sha, perPage, page+1))
	}
	out := commitJSON(c)
	files := make([]map[string]any, 0, end-start)
	for _, f := range c.Files[start:end] {
		files = append(files, map[string]any{"filename": f, "status": "modified"})
	}
	out["files"] = files
	reply(w, http.StatusOK, out)
}

func (s *Server) contents(w http.ResponseWriter, r *http.Request, full, path string) {
	repo := s.repoFor(w, r, full)
	if repo == nil {
		return
	}
	path, _ = url.PathUnescape(path)
	s.mu.Lock()
	ok := repo.files[refKey(r.URL.Query().Get("ref"), path)]
	s.mu.Unlock()
	if !ok {
		message(w, http.StatusNotFound, "Not Found")
		return
	}
	reply(w, http.StatusOK, map[string]any{"type": "file", "path": path, "name": path[strings.LastIndex(path, "/")+1:], "size": 1})
}

// graphql answers the blame query: variables owner, name, expression (the
// commit) and path.
func (s *Server) graphql(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Query     string `json:"query"`
		Variables struct {
			Owner      string `json:"owner"`
			Name       string `json:"name"`
			Expression string `json:"expression"`
			Path       string `json:"path"`
		} `json:"variables"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || !strings.Contains(req.Query, "blame") {
		message(w, http.StatusBadRequest, "Problems parsing JSON")
		return
	}
	v := req.Variables
	repo := s.repoFor(w, r, v.Owner+"/"+v.Name)
	if repo == nil {
		return
	}
	s.mu.Lock()
	ranges, ok := repo.blame[refKey(v.Expression, v.Path)]
	s.mu.Unlock()
	if !ok {
		reply(w, http.StatusOK, map[string]any{"data": map[string]any{"repository": map[string]any{"object": nil}}})
		return
	}
	out := make([]map[string]any, len(ranges))
	for i, br := range ranges {
		out[i] = map[string]any{"startingLine": br.Start, "endingLine": br.End, "age": 1, "commit": map[string]any{"oid": br.SHA}}
	}
	reply(w, http.StatusOK, map[string]any{"data": map[string]any{"repository": map[string]any{
		"object": map[string]any{"blame": map[string]any{"ranges": out}},
	}}})
}
