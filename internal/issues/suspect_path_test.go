package issues

import "testing"

func TestNormalizeFramePath(t *testing.T) {
	cases := map[string]string{
		"/app/inventory/reserve.py":              "inventory/reserve.py",
		"/usr/src/app/dist/server.js":            "dist/server.js",
		"/srv/app/src/reserve.js":                "app/src/reserve.js",
		"webpack:///./src/cart.ts":               "src/cart.ts",
		"webpack://shop/./src/cart.ts?abc":       "src/cart.ts",
		"file:///home/app/api/main.py":           "api/main.py",
		`C:\srv\api\handlers\orders.py`:          "api/handlers/orders.py",
		"/venv/lib/site-packages/acme/client.py": "acme/client.py",
		"com/acme/inventory/Reserve.java":        "com/acme/inventory/Reserve.java",
		"./inventory/../inventory/reserve.py":    "inventory/reserve.py",
		"/app":                                   "app",
		"":                                       "",
	}
	for in, want := range cases {
		if got := NormalizeFramePath(in); got != want {
			t.Errorf("NormalizeFramePath(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestPathMatch(t *testing.T) {
	cases := []struct {
		frame, repo string
		want        int
	}{
		{"inventory/reserve.py", "inventory/reserve.py", 2},
		{"inventory/reserve.py", "services/api/inventory/reserve.py", 2}, // repo deeper than the frame
		{"opt/svc/inventory/reserve.py", "inventory/reserve.py", 2},      // frame deeper than the repo
		{"com/acme/Reserve.java", "src/main/java/com/acme/Reserve.java", 3},
		{"inventory/reserve.py", "billing/reserve.py", 0}, // same name, other directory
		{"reserve.py", "billing/reserve.py", 1},           // a bare file name matches any
		{"inventory/reserve.py", "inventory/reserve.pyc", 0},
		{"", "a.py", 0},
	}
	for _, c := range cases {
		if got := PathMatch(c.frame, c.repo); got != c.want {
			t.Errorf("PathMatch(%q, %q) = %d, want %d", c.frame, c.repo, got, c.want)
		}
	}
}

func TestFileMatch(t *testing.T) {
	files := func(paths ...string) []CommitFile {
		out := []CommitFile{}
		for _, p := range paths {
			out = append(out, CommitFile{Path: p, Change: "M"})
		}
		return out
	}
	commits := []ReleaseCommit{ // newest first
		{SHA: "c3", Files: files("docs/readme.md")},
		{SHA: "c2", Files: files("reserve.py")},                                             // weaker match
		{SHA: "c1", Files: files("services/inventory/reserve.py", "tests/test_reserve.py")}, // best match
		{SHA: "c0", Files: files("services/inventory/reserve.py")},                          // same match, older
		{SHA: "cd", Files: []CommitFile{{Path: "inventory/reserve.py", Change: "D"}}},
	}
	got, path, ok := FileMatch(commits, "inventory/reserve.py", nil)
	if !ok || got.SHA != "c1" || path != "services/inventory/reserve.py" {
		t.Fatalf("FileMatch = %s %q %v, want c1 (best match, newest)", got.SHA, path, ok)
	}
	if got, _, _ := FileMatch(commits, "inventory/reserve.py", map[string]bool{"c1": true}); got.SHA != "c0" {
		t.Fatalf("with c1 dismissed: %s, want c0", got.SHA)
	}
	if got, _, _ := FileMatch(commits, "reserve.py", nil); got.SHA != "c2" {
		t.Fatalf("bare name: %s, want the newest commit touching a reserve.py (c2)", got.SHA)
	}
	if _, _, ok := FileMatch(commits, "billing/charge.py", nil); ok {
		t.Fatal("no commit touched billing/charge.py")
	}
}
