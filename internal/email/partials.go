package email

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Colours of the email partials (Figma 179:3), light mode, from the brand
// tokens (apps/ui/src/styles/tokens.css). The dark values live in the
// layout's <style> block under the same ap-* class names.

// Tone is the colours of a tag, callout, metric or strip.
type Tone struct {
	Name   string // the ap-tone-<name> / ap-strip-<name> class suffix
	Bg     string
	Text   string
	Border string
	Solid  string // the strip and danger button colour
}

var tones = map[string]Tone{
	"neutral": {"neutral", "#eef1f5", "#3d4451", "#dde2e9", "#556070"},
	"accent":  {"accent", "#eeecff", "#4a3ae6", "#eeecff", "#5b4bff"},
	"success": {"success", "#e6f4ec", "#17703d", "#e6f4ec", "#17703d"},
	"warning": {"warning", "#fbf0d9", "#8a5a00", "#8a5a00", "#8a5a00"},
	"danger":  {"danger", "#fbe5e2", "#c0362c", "#c0362c", "#c0362c"},
	"info":    {"info", "#f0f8fe", "#1d6fd1", "#bce2fe", "#1d6fd1"},
}

// tone returns the colours of a named tone; an unknown name fails the render.
func tone(name string) (Tone, error) {
	t, ok := tones[name]
	if !ok {
		return Tone{}, fmt.Errorf("tone: unknown %q (want neutral|accent|success|warning|danger|info)", name)
	}
	return t, nil
}

// ButtonStyle is the colours of a button kind.
type ButtonStyle struct {
	Kind   string // the ap-btn-<kind> class suffix
	Bg     string
	Text   string
	Border string
}

var buttons = map[string]ButtonStyle{
	"primary":   {"primary", "#5b4bff", "#ffffff", "#5b4bff"},
	"secondary": {"secondary", "#ffffff", "#0d1117", "#dde2e9"},
	"danger":    {"danger", "#c0362c", "#ffffff", "#c0362c"},
}

// button returns the colours of a button kind; an unknown kind fails the
// render.
func button(kind string) (ButtonStyle, error) {
	b, ok := buttons[kind]
	if !ok {
		return ButtonStyle{}, fmt.Errorf("button: unknown kind %q (want primary|secondary|danger)", kind)
	}
	return b, nil
}

// dict builds a map from key/value pairs, to pass several values to a
// partial: {{template "button" (dict "href" $url "label" "Sign in" "kind" "primary")}}.
func dict(pairs ...any) (map[string]any, error) {
	if len(pairs)%2 != 0 {
		return nil, fmt.Errorf("dict: odd number of arguments")
	}
	m := make(map[string]any, len(pairs)/2)
	for i := 0; i < len(pairs); i += 2 {
		k, ok := pairs[i].(string)
		if !ok {
			return nil, fmt.Errorf("dict: key %v is not a string", pairs[i])
		}
		m[k] = pairs[i+1]
	}
	return m, nil
}

// list returns its arguments as a slice, for the list, steps and links
// partials.
func list(items ...any) []any { return items }

// Row is one label/value line of the details partial.
type Row struct {
	Label string
	Value any
}

// rows builds details rows from label/value pairs; a row whose value is
// empty (or false) is left out, so optional facts (a location that could not be
// looked up) simply disappear.
func rows(pairs ...any) ([]Row, error) {
	if len(pairs)%2 != 0 {
		return nil, fmt.Errorf("rows: odd number of arguments")
	}
	out := make([]Row, 0, len(pairs)/2)
	for i := 0; i < len(pairs); i += 2 {
		label, ok := pairs[i].(string)
		if !ok {
			return nil, fmt.Errorf("rows: label %v is not a string", pairs[i])
		}
		if v := pairs[i+1]; v != nil && v != "" && v != false {
			out = append(out, Row{Label: label, Value: v})
		}
	}
	return out, nil
}

// spaced splits a 6-digit code into two groups of three ("482 913") so it
// reads at a glance; other lengths are returned as they are.
func spaced(code string) string {
	if utf8.RuneCountInString(code) != 6 {
		return code
	}
	r := []rune(code)
	return string(r[:3]) + " " + string(r[3:])
}

// capitalize upper-cases the first letter of s: roles are stored lower
// case ("member") and shown as "Member".
func capitalize(s string) string {
	r, n := utf8.DecodeRuneInString(s)
	if n == 0 {
		return s
	}
	return string(unicode.ToUpper(r)) + s[n:]
}

// pairs builds details rows from items, a list of maps (as JSON job data
// carries them), taking each row's label from key label and its value from
// key value: {{template "details" (pairs .projects "name" "role")}}. Values
// are capitalized, since they are roles and states.
func pairs(items any, label, value string) ([]Row, error) {
	list, ok := items.([]any)
	if !ok {
		if items == nil {
			return nil, nil
		}
		return nil, fmt.Errorf("pairs: want a list, got %T", items)
	}
	out := make([]Row, 0, len(list))
	for i, it := range list {
		m, ok := it.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("pairs: item %d is %T, not a map", i, it)
		}
		l, _ := m[label].(string)
		v, _ := m[value].(string)
		if l == "" {
			return nil, fmt.Errorf("pairs: item %d has no %q", i, label)
		}
		out = append(out, Row{Label: l, Value: capitalize(v)})
	}
	return out, nil
}

// Step is one item of the steps partial: a title, and optionally a detail
// line and a line of code to copy.
type Step struct {
	Title  string
	Detail string
	Code   string
}

// stepsOf reads the steps partial's items: plain strings (a title alone)
// or dicts with "title" and optional "detail" and "code".
func stepsOf(items []any) ([]Step, error) {
	out := make([]Step, 0, len(items))
	for i, it := range items {
		switch x := it.(type) {
		case string:
			out = append(out, Step{Title: x})
		case map[string]any:
			title, _ := x["title"].(string)
			if strings.TrimSpace(title) == "" {
				return nil, fmt.Errorf("steps: item %d has no title", i)
			}
			detail, _ := x["detail"].(string)
			code, _ := x["code"].(string)
			out = append(out, Step{Title: title, Detail: detail, Code: code})
		default:
			return nil, fmt.Errorf("steps: item %d is %T", i, it)
		}
	}
	return out, nil
}

// compact drops the nil entries of items, so a template can list optional
// footer links: (list (dict ...) help).
func compact(items []any) []any {
	out := make([]any, 0, len(items))
	for _, it := range items {
		if m, ok := it.(map[string]any); (ok && m != nil) || (!ok && it != nil) {
			out = append(out, it)
		}
	}
	return out
}

// approx marks a location as approximate ("Mumbai, India (approximate)"),
// or returns "" when there is none, so the details row is left out.
func approx(v any) string {
	s, _ := v.(string)
	if strings.TrimSpace(s) == "" {
		return ""
	}
	return s + " (approximate)"
}

// count is len for optional job data: 0 for a missing (nil) value.
func count(v any) int {
	switch x := v.(type) {
	case []any:
		return len(x)
	case []map[string]any:
		return len(x)
	}
	return 0
}

// article is "an" before a word starting with a vowel, else "a":
// "as an Admin", "as a Member".
func article(word string) string {
	if word != "" && strings.ContainsRune("aeiouAEIOU", rune(word[0])) {
		return "an"
	}
	return "a"
}

// who names a person with their address: "Ada Lovelace (ada@acme.dev)", or
// just one of them when the other is missing or the same.
func who(name, addr any) string {
	n, _ := name.(string)
	a, _ := addr.(string)
	switch {
	case n == "" || n == a:
		return a
	case a == "":
		return n
	}
	return n + " (" + a + ")"
}

// dot joins the non-empty parts with " · ": "production-ingest ·
// apl_live_7Kx".
func dot(parts ...any) string {
	var out []string
	for _, p := range parts {
		if s, _ := p.(string); strings.TrimSpace(s) != "" {
			out = append(out, s)
		}
	}
	return strings.Join(out, " · ")
}

// appendItem returns items with item added, for building lists in a
// template: {{$l = append $l (dict ...)}}.
func appendItem(items []any, item any) []any {
	return append(append([]any(nil), items...), item)
}

// projectsLine lists project grants on one line: "payments-api · Editor,
// ledger · Viewer".
func projectsLine(items any) (string, error) {
	rs, err := pairs(items, "name", "role")
	if err != nil {
		return "", err
	}
	parts := make([]string, len(rs))
	for i, r := range rs {
		parts[i] = dot(r.Label, r.Value)
	}
	return strings.Join(parts, ", "), nil
}

// thresholdWords turns an alert condition ("> 5%") into words for a
// heading: "above 5%"; back gives the resolved form: "back under 5%".
func thresholdWords(threshold string, back bool) string {
	op, rest, ok := strings.Cut(threshold, " ")
	if !ok {
		return threshold
	}
	words := map[string][2]string{
		">": {"above", "back under"}, "≥": {"at or above", "back under"},
		"<": {"below", "back over"}, "≤": {"at or below", "back over"},
	}
	w, ok := words[op]
	if !ok {
		return threshold
	}
	if back {
		return w[1] + " " + rest
	}
	return w[0] + " " + rest
}

// Impact is an incident's impact line split for the metric box: Value is
// the failing share ("41% failing") and Caption what it touches ("38
// consumers · 4 endpoints affected"). Value is empty when the line has no
// failing share.
type Impact struct {
	Value   string
	Caption string
}

func impactOf(line any) Impact {
	s, _ := line.(string)
	parts := strings.Split(s, " · ")
	last := parts[len(parts)-1]
	if s == "" || !strings.HasSuffix(last, "failing") {
		return Impact{}
	}
	caption := strings.Join(parts[:len(parts)-1], " · ")
	if caption != "" {
		caption += " affected"
	}
	return Impact{Value: last, Caption: caption}
}
