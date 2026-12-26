package issues

import (
	"path"
	"strings"
)

// Matching a stack frame's file to a repository path. A stack trace names the
// file where it ran (/app/inventory/reserve.py, /usr/src/app/dist/x.js,
// webpack:///./src/cart.ts, com/acme/Reserve.java); a commit names it from
// the repository root (inventory/reserve.py, services/api/src/cart.ts,
// src/main/java/com/acme/Reserve.java). Neither side knows the other's root,
// so the two match by path segments from the end: one must be a suffix of the
// other once the frame's deploy root is stripped.

// deployRoots are directories code is commonly deployed under, stripped from
// the front of a frame's path so its repository-relative part is left.
// Longest first, so /usr/src/app goes before /usr/src.
var deployRoots = []string{
	"usr/src/app/", "usr/src/", "usr/app/", "var/task/", "var/www/", "opt/app/", "home/app/",
	"app/", "srv/", "code/", "workspace/",
}

// libraryMarkers end the part of a path that belongs to the runtime or a
// package manager; what follows is the package's own path. Such frames are
// not in-app (fingerprint skips them), but a path may still carry one.
var libraryMarkers = []string{"site-packages/", "dist-packages/", "node_modules/"}

// NormalizeFramePath turns a stack frame's file into a relative, cleaned
// path: backslashes become slashes; a URL scheme (webpack://, file://,
// app://) and its host-like first segment for webpack, a query and a
// fragment are dropped; anything up to a library marker; and one deploy root
// (/app/, /srv/, /usr/src/app/, ...) at the front. "" when nothing is left.
func NormalizeFramePath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), `\`, "/")
	if i := strings.IndexAny(p, "?#"); i >= 0 {
		p = p[:i]
	}
	if i := strings.Index(p, "://"); i >= 0 {
		scheme := strings.ToLower(p[:i])
		p = p[i+3:]
		// webpack://<namespace>/./src/x.js: the namespace is the bundle's name.
		if scheme == "webpack" && !strings.HasPrefix(p, "/") {
			if j := strings.IndexByte(p, '/'); j >= 0 {
				p = p[j:]
			}
		}
	}
	// C:/srv/app/x.py: a Windows drive letter.
	if len(p) >= 2 && p[1] == ':' {
		p = p[2:]
	}
	for _, m := range libraryMarkers {
		if i := strings.LastIndex(p, m); i >= 0 {
			p = p[i+len(m):]
		}
	}
	p = strings.TrimPrefix(path.Clean("/"+p), "/")
	if p == "." {
		return ""
	}
	for _, root := range deployRoots {
		if strings.HasPrefix(p, root) && len(p) > len(root) {
			p = p[len(root):]
			break
		}
	}
	return p
}

// NormalizeRepoPath cleans a repository-relative path: slashes, no leading
// "./" or "/".
func NormalizeRepoPath(p string) string {
	p = strings.ReplaceAll(strings.TrimSpace(p), `\`, "/")
	p = strings.TrimPrefix(path.Clean("/"+p), "/")
	if p == "." {
		return ""
	}
	return p
}

// PathMatch scores how well a normalised frame path and a normalised
// repository path name the same file: the number of path segments they share
// from the end. 0 when they do not match: the file names differ, or neither
// path is a segment suffix of the other (inventory/reserve.py matches
// services/inventory/reserve.py, and the other way round, but not
// billing/reserve.py).
func PathMatch(frame, repo string) int {
	if frame == "" || repo == "" {
		return 0
	}
	f, r := strings.Split(frame, "/"), strings.Split(repo, "/")
	n := 0
	for n < len(f) && n < len(r) && f[len(f)-1-n] == r[len(r)-1-n] {
		n++
	}
	if n == 0 || (n < len(f) && n < len(r)) {
		return 0
	}
	return n
}
