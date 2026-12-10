package email

import (
	"fmt"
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
// empty is left out, so optional facts (a location that could not be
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
		if v := pairs[i+1]; v != nil && v != "" {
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
