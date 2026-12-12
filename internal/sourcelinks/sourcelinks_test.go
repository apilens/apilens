package sourcelinks

import (
	"testing"

	"github.com/apilens/apilens/internal/stacktrace"
)

func TestFileURLPerHost(t *testing.T) {
	for _, tc := range []struct {
		name, repo, want string
	}{
		{"github", "https://github.com/acme/shop", "https://github.com/acme/shop/blob/abc123/src/app.py#L42"},
		{"gitlab", "https://gitlab.com/acme/shop", "https://gitlab.com/acme/shop/-/blob/abc123/src/app.py#L42"},
		{"bitbucket", "https://bitbucket.org/acme/shop", "https://bitbucket.org/acme/shop/src/abc123/src/app.py#app.py-42"},
		{"self-hosted gitlab", "https://gitlab.example.com/acme/shop", "https://gitlab.example.com/acme/shop/-/blob/abc123/src/app.py#L42"},
		{"unknown host", "https://git.example.com/acme/shop", ""},
		{"no repository", "", ""},
	} {
		got := Template{Repository: tc.repo, Commit: "abc123"}.FileURL("src/app.py", 42)
		if got != tc.want {
			t.Errorf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestNoLinkWithoutCommitOrLine(t *testing.T) {
	tpl := Template{Repository: "https://github.com/acme/shop"}
	if got := tpl.FileURL("a.py", 1); got != "" {
		t.Errorf("no commit: %q", got)
	}
	tpl.Commit = "abc"
	if got := tpl.FileURL("", 1); got != "" {
		t.Errorf("no file: %q", got)
	}
	if got := tpl.FileURL("a.py", 0); got != "https://github.com/acme/shop/blob/abc/a.py" {
		t.Errorf("no line: %q", got)
	}
}

func TestPathMapping(t *testing.T) {
	for _, tc := range []struct{ name, from, to, file, want string }{
		{"container prefix", "/app/", "services/pay/", "/app/src/charge.py", "services/pay/src/charge.py"},
		{"drop prefix", "/app/", "", "/app/src/charge.py", "src/charge.py"},
		{"no mapping, absolute path", "", "", "/src/charge.py", "src/charge.py"},
		{"prefix only", "", "services/pay/", "src/charge.py", "services/pay/src/charge.py"},
		{"not matching", "/app/", "x/", "/other/charge.py", "other/charge.py"},
		{"dot slash", "", "", "./src/a.js", "src/a.js"},
	} {
		got := Template{Repository: "https://github.com/a/b", Commit: "c", PathFrom: tc.from, PathTo: tc.to}.FileURL(tc.file, 1)
		want := "https://github.com/a/b/blob/c/" + tc.want + "#L1"
		if got != want {
			t.Errorf("%s: %q, want %q", tc.name, got, want)
		}
	}
}

func TestCompareURL(t *testing.T) {
	for _, tc := range []struct{ repo, want string }{
		{"https://github.com/acme/shop", "https://github.com/acme/shop/compare/aaa...bbb"},
		{"https://gitlab.com/acme/shop", "https://gitlab.com/acme/shop/-/compare/aaa...bbb"},
		{"https://bitbucket.org/acme/shop", ""},
		{"", ""},
	} {
		if got := CompareURL(tc.repo, "aaa", "bbb"); got != tc.want {
			t.Errorf("%q: %q, want %q", tc.repo, got, tc.want)
		}
	}
	if CompareURL("https://github.com/a/b", "", "bbb") != "" || CompareURL("https://github.com/a/b", "aaa", "") != "" {
		t.Error("a compare link needs both commits")
	}
}

func TestPathIsEscapedPerSegment(t *testing.T) {
	got := Template{Repository: "https://github.com/a/b", Commit: "c"}.FileURL("src/my file#1?.py", 3)
	want := "https://github.com/a/b/blob/c/src/my%20file%231%3F.py#L3"
	if got != want {
		t.Errorf("%q, want %q", got, want)
	}
}

func TestLinkSetsInAppFramesOnly(t *testing.T) {
	stack := &stacktrace.Stack{Exceptions: []stacktrace.Exception{{Frames: []stacktrace.Frame{
		{File: "/app/a.py", Line: 1, InApp: true},
		{File: "/usr/lib/python3/site-packages/x.py", Line: 2},
	}}}}
	Template{Repository: "https://github.com/a/b", Commit: "c"}.Link(stack)
	frames := stack.Exceptions[0].Frames
	if frames[0].URL != "https://github.com/a/b/blob/c/app/a.py#L1" || frames[1].URL != "" {
		t.Errorf("frames = %+v", frames)
	}
	Template{}.Link(nil) // a nil stack is left alone
}
