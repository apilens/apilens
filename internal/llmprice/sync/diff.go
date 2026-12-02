package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"sort"
	"strconv"
	"strings"

	"github.com/apilens/apilens/internal/llmprice"
)

// maxDiffRows caps each list of the summary; the counts stay exact.
const maxDiffRows = 200

// priceKey names one price of a catalog: a model's bucket on one sheet.
type priceKey struct {
	provider, model, operation, sheet, bucket string
}

func (k priceKey) less(o priceKey) bool {
	a := [...]string{k.provider, k.model, k.operation, k.sheet, k.bucket}
	b := [...]string{o.provider, o.model, o.operation, o.sheet, o.bucket}
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

// modelKey names one model of a catalog.
type modelKey struct{ provider, model, operation string }

func (k modelKey) less(o modelKey) bool {
	if k.provider != o.provider {
		return k.provider < o.provider
	}
	if k.model != o.model {
		return k.model < o.model
	}
	return k.operation < o.operation
}

// priceChange is one bucket whose price changed, appeared or disappeared;
// a nil side means the bucket had no price there.
type priceChange struct {
	key      priceKey
	old, new *float64
}

// catalogDiff is what changed between two catalogs.
type catalogDiff struct {
	Added, Removed []modelKey
	Changed        []priceChange
	// Repriced counts the models present in both whose prices changed.
	Repriced int
}

// sheetName labels a price sheet: the context tier ("" for the base
// price), then the service tier ("" for standard).
func sheetName(tier, service string) string {
	if service == "" {
		service = "standard"
	}
	if tier == "" {
		return service
	}
	return tier + "/" + service
}

// flatten lists every price of a model by sheet and bucket. Token prices
// are USD per million tokens, unit prices ("unit:image") USD per unit.
func flatten(m llmprice.Model) map[priceKey]float64 {
	out := map[priceKey]float64{}
	add := func(tier string, sheets map[string]llmprice.Rates) {
		for service, r := range sheets {
			sheet := sheetName(tier, service)
			for bucket, v := range map[string]*float64{
				"input": r.Input, "cache_read": r.CacheRead, "cache_write_5m": r.CacheWrite5m,
				"cache_write_1h": r.CacheWrite1h, "output": r.Output, "reasoning": r.Reasoning,
				"audio_in": r.AudioIn, "audio_out": r.AudioOut, "image_in": r.ImageIn,
			} {
				if v != nil {
					out[priceKey{m.Provider, m.Model, m.Operation, sheet, bucket}] = *v
				}
			}
			for kind, v := range r.Units {
				out[priceKey{m.Provider, m.Model, m.Operation, sheet, "unit:" + kind}] = v
			}
		}
	}
	add("", m.Rates)
	for _, t := range m.Tiers {
		add(t.Name, t.Rates)
	}
	return out
}

// diffCatalogs compares prev to next. Every list is sorted, so the same two
// catalogs always give the same summary.
func diffCatalogs(prev, next llmprice.Catalog) catalogDiff {
	index := func(c llmprice.Catalog) map[modelKey]llmprice.Model {
		m := make(map[modelKey]llmprice.Model, len(c.Models))
		for _, x := range c.Models {
			m[modelKey{x.Provider, x.Model, x.Operation}] = x
		}
		return m
	}
	before, after := index(prev), index(next)
	var d catalogDiff
	for k := range after {
		if _, ok := before[k]; !ok {
			d.Added = append(d.Added, k)
		}
	}
	for k, old := range before {
		cur, ok := after[k]
		if !ok {
			d.Removed = append(d.Removed, k)
			continue
		}
		o, n := flatten(old), flatten(cur)
		changed := false
		for pk, ov := range o {
			nv, ok := n[pk]
			switch {
			case !ok:
				d.Changed, changed = append(d.Changed, priceChange{key: pk, old: ptr(ov)}), true
			case nv != ov:
				d.Changed, changed = append(d.Changed, priceChange{key: pk, old: ptr(ov), new: ptr(nv)}), true
			}
		}
		for pk, nv := range n {
			if _, ok := o[pk]; !ok {
				d.Changed, changed = append(d.Changed, priceChange{key: pk, new: ptr(nv)}), true
			}
		}
		if changed {
			d.Repriced++
		}
	}
	sort.Slice(d.Added, func(i, j int) bool { return d.Added[i].less(d.Added[j]) })
	sort.Slice(d.Removed, func(i, j int) bool { return d.Removed[i].less(d.Removed[j]) })
	sort.Slice(d.Changed, func(i, j int) bool { return d.Changed[i].key.less(d.Changed[j].key) })
	return d
}

func ptr(v float64) *float64 { return &v }

// price formats a price without float noise; "none" when absent.
func price(v *float64) string {
	if v == nil {
		return "none"
	}
	return strconv.FormatFloat(*v, 'f', -1, 64)
}

// changePct is the relative change, or "new" / "removed" for a price that
// appeared or disappeared.
func changePct(c priceChange) string {
	switch {
	case c.old == nil:
		return "new"
	case c.new == nil:
		return "removed"
	case *c.old == 0:
		return "from 0"
	}
	return fmt.Sprintf("%+.1f%%", (*c.new-*c.old) / *c.old * 100)
}

// markdown renders the diff as a dated PR description.
func (d catalogDiff) markdown(date, source string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# LLM price catalog refresh %s (%s)\n\n", date, source)
	fmt.Fprintf(&b, "- Models added: %d\n- Models removed: %d\n- Models repriced: %d (%d prices changed)\n\n",
		len(d.Added), len(d.Removed), d.Repriced, len(d.Changed))
	b.WriteString("Token prices are USD per million tokens; `unit:` buckets are USD per unit. " +
		"Costs are priced at read time, so these prices apply to past calls too.\n\n")

	b.WriteString("## Changed prices\n\n")
	if len(d.Changed) == 0 {
		b.WriteString("None.\n\n")
	} else {
		b.WriteString("| Provider | Model | Operation | Sheet | Bucket | Old | New | Change |\n")
		b.WriteString("|---|---|---|---|---|---:|---:|---:|\n")
		for _, c := range d.Changed[:min(len(d.Changed), maxDiffRows)] {
			k := c.key
			fmt.Fprintf(&b, "| %s | `%s` | %s | %s | %s | %s | %s | %s |\n",
				k.provider, k.model, k.operation, k.sheet, k.bucket, price(c.old), price(c.new), changePct(c))
		}
		more(&b, len(d.Changed), "prices")
		b.WriteString("\n")
	}
	models := func(title string, list []modelKey) {
		fmt.Fprintf(&b, "## %s\n\n", title)
		if len(list) == 0 {
			b.WriteString("None.\n\n")
			return
		}
		for _, k := range list[:min(len(list), maxDiffRows)] {
			fmt.Fprintf(&b, "- %s `%s` (%s)\n", k.provider, k.model, k.operation)
		}
		more(&b, len(list), "models")
		b.WriteString("\n")
	}
	models("Added models", d.Added)
	models("Removed models", d.Removed)
	return b.String()
}

func more(b *strings.Builder, n int, what string) {
	if n > maxDiffRows {
		fmt.Fprintf(b, "\nAnd %d more %s.\n", n-maxDiffRows, what)
	}
}

// readCatalog reads a catalog file; a missing file is an empty catalog
// (the first sync).
func readCatalog(path string) (llmprice.Catalog, error) {
	var c llmprice.Catalog
	b, err := os.ReadFile(path) // #nosec G304 -- a path the operator passes
	if errors.Is(err, fs.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return c, fmt.Errorf("parse %s: %w", path, err)
	}
	return c, nil
}

// syncOptions are the command's flags.
type syncOptions struct {
	in, out, source, prev, diff, date string
}

// run converts opts.in, reads the previous catalog (opts.prev, else the
// current opts.out) before overwriting opts.out, writes the new catalog and,
// with opts.diff, the summary of what changed. It returns the summary.
func run(opts syncOptions) (llmprice.Catalog, string, error) {
	raw, err := os.ReadFile(opts.in) // #nosec G304 -- a path the operator passes
	if err != nil {
		return llmprice.Catalog{}, "", err
	}
	cat, err := convert(raw, opts.source, opts.date)
	if err != nil {
		return cat, "", err
	}
	prevPath := opts.prev
	if prevPath == "" {
		prevPath = opts.out
	}
	prev, err := readCatalog(prevPath) // read before out is overwritten
	if err != nil {
		return cat, "", err
	}
	b, err := json.Marshal(cat)
	if err != nil {
		return cat, "", err
	}
	if err := os.WriteFile(opts.out, append(b, '\n'), 0o644); err != nil { // #nosec G306 -- a source file
		return cat, "", err
	}
	summary := diffCatalogs(prev, cat).markdown(opts.date, opts.source)
	switch opts.diff {
	case "":
	case "-":
		fmt.Print(summary)
	default:
		if err := os.WriteFile(opts.diff, []byte(summary), 0o644); err != nil { // #nosec G306 -- a PR description
			return cat, summary, err
		}
	}
	return cat, summary, nil
}
