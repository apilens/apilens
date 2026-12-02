package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/apilens/apilens/internal/llmprice"
)

func fixtures(t *testing.T) (llmprice.Catalog, llmprice.Catalog) {
	t.Helper()
	prev, err := readCatalog("testdata/prev.json")
	if err != nil {
		t.Fatal(err)
	}
	next, err := readCatalog("testdata/next.json")
	if err != nil {
		t.Fatal(err)
	}
	return prev, next
}

func TestDiffCatalogs(t *testing.T) {
	prev, next := fixtures(t)
	d := diffCatalogs(prev, next)
	if len(d.Added) != 1 || d.Added[0] != (modelKey{"openai", "gpt-new", "chat"}) {
		t.Errorf("added = %v", d.Added)
	}
	if len(d.Removed) != 1 || d.Removed[0] != (modelKey{"openai", "gpt-old", "chat"}) {
		t.Errorf("removed = %v", d.Removed)
	}
	if d.Repriced != 3 { // claude-x, gem-x (new tier), dall-x
		t.Errorf("repriced = %d, want 3", d.Repriced)
	}
	var got []string
	for _, c := range d.Changed {
		got = append(got, fmt.Sprintf("%s/%s %s %s %s->%s %s", c.key.provider, c.key.model, c.key.sheet, c.key.bucket, price(c.old), price(c.new), changePct(c)))
	}
	want := []string{
		"anthropic/claude-x standard cache_read 0.3->0.25 -16.7%",
		"anthropic/claude-x standard input 3->2.5 -16.7%",
		"gemini/gem-x above_200k/standard input none->2.5 new",
		"gemini/gem-x above_200k/standard output none->15 new",
		"openai/dall-x standard unit:image 0.04->0.05 +25.0%",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("changed:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	for _, c := range d.Changed {
		if c.key.model == "gpt-same" {
			t.Errorf("unchanged model listed: %v", c)
		}
	}
}

func TestDiffMarkdown(t *testing.T) {
	prev, next := fixtures(t)
	md := diffCatalogs(prev, next).markdown("2026-12-02", "litellm@new")
	for _, s := range []string{
		"# LLM price catalog refresh 2026-12-02 (litellm@new)",
		"- Models added: 1\n- Models removed: 1\n- Models repriced: 3 (5 prices changed)",
		"| anthropic | `claude-x` | chat | standard | input | 3 | 2.5 | -16.7% |",
		"| gemini | `gem-x` | chat | above_200k/standard | input | none | 2.5 | new |",
		"## Added models\n\n- openai `gpt-new` (chat)",
		"## Removed models\n\n- openai `gpt-old` (chat)",
	} {
		if !strings.Contains(md, s) {
			t.Errorf("summary lacks %q:\n%s", s, md)
		}
	}
	if strings.Contains(md, "gpt-same") || strings.Contains(md, "\u2014") {
		t.Errorf("summary lists an unchanged model or an em dash:\n%s", md)
	}
	// Deterministic: map iteration order must not leak into the output.
	for i := 0; i < 20; i++ {
		if again := diffCatalogs(prev, next).markdown("2026-12-02", "litellm@new"); again != md {
			t.Fatalf("run %d differs", i)
		}
	}
	if md := diffCatalogs(next, next).markdown("d", "s"); !strings.Contains(md, "## Changed prices\n\nNone.") {
		t.Errorf("no-change summary:\n%s", md)
	}
}

func TestDiffCapsLongLists(t *testing.T) {
	var next llmprice.Catalog
	for i := 0; i < maxDiffRows+5; i++ {
		next.Models = append(next.Models, llmprice.Model{Provider: "openai", Model: fmt.Sprintf("m%03d", i), Operation: "chat"})
	}
	md := diffCatalogs(llmprice.Catalog{}, next).markdown("d", "s")
	if !strings.Contains(md, "- Models added: 205") || !strings.Contains(md, "And 5 more models.") {
		t.Errorf("cap:\n%s", md[:300])
	}
	if strings.Contains(md, "m204") {
		t.Error("listed past the cap")
	}
}

// The default -prev is the -out file as it was before the run overwrote it.
func TestRunDiffsAgainstPreviousOut(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "catalog.json")
	old, err := os.ReadFile("testdata/prev.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(out, old, 0o600); err != nil {
		t.Fatal(err)
	}
	in := filepath.Join(dir, "litellm.json")
	if err := os.WriteFile(in, []byte(sample), 0o600); err != nil {
		t.Fatal(err)
	}
	diffPath := filepath.Join(dir, "diff.md")
	cat, summary, err := run(syncOptions{in: in, out: out, source: "litellm@test", diff: diffPath, date: "2026-12-02"})
	if err != nil {
		t.Fatal(err)
	}
	// Every fixture model is gone from the converted sample, so the old -out was read.
	for _, m := range []string{"gpt-old", "gpt-same", "gem-x"} {
		if !strings.Contains(summary, "## Removed models") || !strings.Contains(summary, "`"+m+"`") {
			t.Errorf("summary does not remove %s:\n%s", m, summary)
		}
	}
	written, err := os.ReadFile(diffPath)
	if err != nil || string(written) != summary {
		t.Errorf("diff file = %q, %v", written, err)
	}
	now, err := readCatalog(out)
	if err != nil || now.Source != "litellm@test" || len(now.Models) != len(cat.Models) {
		t.Errorf("out not overwritten: %+v %v", now.Source, err)
	}
	// A second run diffs against the first run's output: nothing changed.
	_, again, err := run(syncOptions{in: in, out: out, source: "litellm@test", date: "2026-12-02"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(again, "- Models added: 0\n- Models removed: 0\n- Models repriced: 0 (0 prices changed)") {
		t.Errorf("second run:\n%s", again)
	}
}

func TestRunFirstSyncWithoutPrevious(t *testing.T) {
	dir := t.TempDir()
	in := filepath.Join(dir, "litellm.json")
	if err := os.WriteFile(in, []byte(sample), 0o600); err != nil {
		t.Fatal(err)
	}
	cat, summary, err := run(syncOptions{in: in, out: filepath.Join(dir, "new.json"), source: "s", date: "d"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(summary, fmt.Sprintf("- Models added: %d\n", len(cat.Models))) {
		t.Errorf("first sync:\n%s", summary)
	}
}
