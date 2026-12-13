package gitlabfake

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Commit is a commit of a fake project's linear history.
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
	// timeout: compare answers compare_timeout with no diffs.
	timeout bool
	// tooLarge: paths whose diff compare lists as too large.
	tooLarge map[string]bool
}

type failure struct {
	match  string
	status int
	header http.Header
	times  int
}

func refKey(ref, path string) string { return ref + "\x00" + path }

func (s *Server) repoData(full string) *repoData {
	key := strings.ToLower(full)
	r := s.repos[key]
	if r == nil {
		r = &repoData{blame: map[string][]BlameRange{}, files: map[string]bool{}, tooLarge: map[string]bool{}}
		s.repos[key] = r
	}
	return r
}

// AddCommits appends commits, oldest first, to the history of project
// ("group/name"). Compare answers with the commits after its from up to its
// to, found by SHA.
func (s *Server) AddCommits(project string, commits ...Commit) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.repoData(project)
	r.commits = append(r.commits, commits...)
}

// SetBlame sets what blaming path at ref answers for project.
func (s *Server) SetBlame(project, ref, path string, ranges ...BlameRange) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.repoData(project).blame[refKey(ref, path)] = ranges
}

// AddFile makes path exist at ref in project.
func (s *Server) AddFile(project, ref, path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.repoData(project).files[refKey(ref, path)] = true
}

// TimeOutCompare makes compare of project list its commits but flag
// compare_timeout with no diffs, as when GitLab ran out of time computing
// them.
func (s *Server) TimeOutCompare(project string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.repoData(project).timeout = true
}

// TruncateDiff makes compare of project list path's diff as too_large: the
// file is named, its patch is not.
func (s *Server) TruncateDiff(project, path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.repoData(project).tooLarge[path] = true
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

// project resolves the URL-encoded project in the path and checks the user
// can read it: 404 otherwise, as GitLab answers for a project it hides.
func (s *Server) project(w http.ResponseWriter, r *http.Request, id string) *repoData {
	if !s.authenticated(w, r) {
		return nil
	}
	full := unescape(id)
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.projects {
		if strings.EqualFold(p.Path, full) {
			return s.repoData(full)
		}
	}
	message(w, http.StatusNotFound, "404 Project Not Found")
	return nil
}

func (s *Server) repoAPI(w http.ResponseWriter, r *http.Request, rest string) {
	id, rest, _ := strings.Cut(rest, "/")
	switch {
	case rest == "repository/compare" && r.Method == http.MethodGet:
		s.compare(w, r, id)
	case strings.HasPrefix(rest, "repository/commits/") && strings.HasSuffix(rest, "/diff") && r.Method == http.MethodGet:
		s.commitDiff(w, r, id, strings.TrimSuffix(strings.TrimPrefix(rest, "repository/commits/"), "/diff"))
	case strings.HasPrefix(rest, "repository/files/") && strings.HasSuffix(rest, "/blame") && r.Method == http.MethodGet:
		s.blame(w, r, id, strings.TrimSuffix(strings.TrimPrefix(rest, "repository/files/"), "/blame"))
	case strings.HasPrefix(rest, "repository/files/") && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.file(w, r, id, strings.TrimPrefix(rest, "repository/files/"))
	default:
		message(w, http.StatusNotFound, "404 Not Found")
	}
}

func indexOf(commits []Commit, sha string) int {
	for i, c := range commits {
		if c.SHA == sha {
			return i
		}
	}
	return -1
}

func commitJSON(c Commit) map[string]any {
	title, _, _ := strings.Cut(c.Message, "\n")
	return map[string]any{
		"id": c.SHA, "short_id": c.SHA[:min(8, len(c.SHA))], "title": title, "message": c.Message,
		"author_name": c.Author, "created_at": c.Date.UTC().Format(time.RFC3339), "committed_date": c.Date.UTC().Format(time.RFC3339),
	}
}

func diffJSON(path string, tooLarge bool) map[string]any {
	return map[string]any{
		"old_path": path, "new_path": path, "new_file": false, "renamed_file": false, "deleted_file": false,
		"too_large": tooLarge, "collapsed": false, "diff": map[bool]string{false: "@@ -1 +1 @@\n-a\n+b\n", true: ""}[tooLarge],
	}
}

// compare answers the range's commits oldest first, as GitLab's
// Gitlab::Git::Commit.between orders them, and the diffs of the whole range;
// GitLab does not say which commit changed which file.
func (s *Server) compare(w http.ResponseWriter, r *http.Request, id string) {
	repo := s.project(w, r, id)
	if repo == nil {
		return
	}
	q := r.URL.Query()
	s.mu.Lock()
	history := append([]Commit(nil), repo.commits...)
	timeout := repo.timeout
	tooLarge := map[string]bool{}
	for k, v := range repo.tooLarge {
		tooLarge[k] = v
	}
	s.mu.Unlock()
	bi, hi := indexOf(history, q.Get("from")), indexOf(history, q.Get("to"))
	if bi < 0 || hi < 0 || hi < bi {
		message(w, http.StatusNotFound, "404 Commit Not Found")
		return
	}
	between := history[bi+1 : hi+1]
	commits := make([]map[string]any, 0, len(between))
	seen := map[string]bool{}
	diffs := []map[string]any{}
	for _, c := range between {
		commits = append(commits, commitJSON(c))
	}
	for _, c := range between {
		for _, f := range c.Files {
			if !seen[f] {
				seen[f] = true
				diffs = append(diffs, diffJSON(f, tooLarge[f]))
			}
		}
	}
	if timeout {
		diffs = []map[string]any{}
	}
	out := map[string]any{"commits": commits, "diffs": diffs, "compare_timeout": timeout, "compare_same_ref": false}
	if len(between) > 0 {
		out["commit"] = commits[len(commits)-1]
	}
	reply(w, http.StatusOK, out)
}

func (s *Server) commitDiff(w http.ResponseWriter, r *http.Request, id, sha string) {
	repo := s.project(w, r, id)
	if repo == nil {
		return
	}
	s.mu.Lock()
	history := append([]Commit(nil), repo.commits...)
	s.mu.Unlock()
	i := indexOf(history, unescape(sha))
	if i < 0 {
		message(w, http.StatusNotFound, "404 Commit Not Found")
		return
	}
	files := history[i].Files
	page, perPage := 1, 20
	if n, err := strconv.Atoi(r.URL.Query().Get("page")); err == nil && n > 0 {
		page = n
	}
	if n, err := strconv.Atoi(r.URL.Query().Get("per_page")); err == nil && n > 0 {
		perPage = min(n, 100)
	}
	start := min((page-1)*perPage, len(files))
	end := min(start+perPage, len(files))
	if end < len(files) {
		w.Header().Set("X-Next-Page", strconv.Itoa(page+1))
		w.Header().Set("Link", fmt.Sprintf(`<%s/api/v4/projects/%s/repository/commits/%s/diff?per_page=%d&page=%d>; rel="next"`, s.URL, id, sha, perPage, page+1))
	}
	out := make([]map[string]any, 0, end-start)
	for _, f := range files[start:end] {
		out = append(out, diffJSON(f, false))
	}
	reply(w, http.StatusOK, out)
}

// blame answers consecutive ranges, each with its commit and its lines.
func (s *Server) blame(w http.ResponseWriter, r *http.Request, id, path string) {
	repo := s.project(w, r, id)
	if repo == nil {
		return
	}
	ref := r.URL.Query().Get("ref")
	if ref == "" {
		message(w, http.StatusBadRequest, "ref is missing")
		return
	}
	s.mu.Lock()
	ranges, ok := repo.blame[refKey(ref, unescape(path))]
	history := append([]Commit(nil), repo.commits...)
	s.mu.Unlock()
	if !ok {
		message(w, http.StatusNotFound, "404 File Not Found")
		return
	}
	out := make([]map[string]any, len(ranges))
	for i, br := range ranges {
		lines := make([]string, br.End-br.Start+1)
		for j := range lines {
			lines[j] = fmt.Sprintf("line %d", br.Start+j)
		}
		c := Commit{SHA: br.SHA}
		if k := indexOf(history, br.SHA); k >= 0 {
			c = history[k]
		}
		out[i] = map[string]any{"commit": map[string]any{
			"id": c.SHA, "message": c.Message, "author_name": c.Author,
			"authored_date": c.Date.UTC().Format(time.RFC3339), "committed_date": c.Date.UTC().Format(time.RFC3339),
		}, "lines": lines}
	}
	reply(w, http.StatusOK, out)
}

// file answers a file's metadata: HEAD carries headers only, GET also its
// base64 content.
func (s *Server) file(w http.ResponseWriter, r *http.Request, id, path string) {
	repo := s.project(w, r, id)
	if repo == nil {
		return
	}
	path = unescape(path)
	ref := r.URL.Query().Get("ref")
	s.mu.Lock()
	ok := repo.files[refKey(ref, path)]
	s.mu.Unlock()
	if !ok {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		message(w, http.StatusNotFound, "404 File Not Found")
		return
	}
	name := path[strings.LastIndex(path, "/")+1:]
	w.Header().Set("X-Gitlab-File-Path", url.PathEscape(path))
	w.Header().Set("X-Gitlab-Ref", ref)
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	reply(w, http.StatusOK, map[string]any{"file_name": name, "file_path": path, "size": 1, "encoding": "base64", "ref": ref, "content": base64.StdEncoding.EncodeToString([]byte("x"))})
}
