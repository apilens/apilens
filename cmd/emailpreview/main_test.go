package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRunWritesEveryEmailLightDarkAndText(t *testing.T) {
	out := t.TempDir()
	if err := run(out, "https://app.example.com", "", "", "help@example.com"); err != nil {
		t.Fatal(err)
	}
	index, err := os.ReadFile(filepath.Join(out, "index.html"))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"auth_code", "security_change-passkey_added", "project_change-project_paused", "incident"} {
		if !strings.Contains(string(index), `href="`+name+`.dark.html"`) {
			t.Errorf("index lacks %s", name)
		}
		dark, err := os.ReadFile(filepath.Join(out, name+".dark.html"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(dark), "@media all {") || strings.Contains(string(dark), "prefers-color-scheme: dark") {
			t.Errorf("%s.dark.html does not force the dark palette", name)
		}
		text, err := os.ReadFile(filepath.Join(out, name+".txt"))
		if err != nil || !strings.HasPrefix(string(text), "Subject: ") {
			t.Errorf("%s.txt: %v %q", name, err, text)
		}
	}
}
