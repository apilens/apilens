// Package sourcelinks builds links from a stack frame to its file and line in
// the app's repository, and from a Deploy to the compare view with the
// previous one. The links are plain URLs built from the repository's address:
// no OAuth, no API call (Incidents v2, Source links).
package sourcelinks

import (
	"net/url"
	"strconv"
	"strings"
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

// FileURL is the link to file at line on the commit; "" when there is no
// repository, commit or file, or the repository's host is not GitHub, GitLab
// or Bitbucket. Line 0 links the file.
func (t Template) FileURL(file string, line int) string {
	if t.Repository == "" || t.Commit == "" || file == "" {
		return ""
	}
	path := t.Mapped(file)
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
