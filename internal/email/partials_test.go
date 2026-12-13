package email

import (
	"fmt"
	"io/fs"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
)

// shellRenderer renders one page, page.{txt,html}.tmpl, on the real layouts,
// so the partials are tested exactly as the built-in templates use them.
func shellRenderer(t *testing.T, html, text string, opts ...Option) *Renderer {
	t.Helper()
	files := fstest.MapFS{
		"page.txt.tmpl":  {Data: []byte(`{{define "subject"}}Page{{end}}{{template "layout" .}}{{define "reason"}}You're getting this because of a test.{{end}}` + text)},
		"page.html.tmpl": {Data: []byte(`{{template "layout" .}}{{define "preheader"}}The key fact{{end}}{{define "reason"}}You're getting this because of a test.{{end}}` + html)},
	}
	for _, name := range []string{"layout.html.tmpl", "layout.txt.tmpl"} {
		b, err := fs.ReadFile(embedded, "templates/"+name)
		if err != nil {
			t.Fatal(err)
		}
		files[name] = &fstest.MapFile{Data: b}
	}
	r, err := NewRenderer(files, append([]Option{WithPublicUIURL(testUIURL)}, opts...)...)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func renderPage(t *testing.T, html, text string, data map[string]any, opts ...Option) *Message {
	t.Helper()
	msg, err := shellRenderer(t, html, text, opts...).Render("page", "a@example.com", data)
	if err != nil {
		t.Fatal(err)
	}
	return msg
}

func assertContains(t *testing.T, what, body string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(body, want) {
			t.Errorf("%s lacks %q\n%s", what, want, body)
		}
	}
}

func TestShellLayout(t *testing.T) {
	msg := renderPage(t, `{{define "content"}}<p>Body</p>{{end}}`, `{{define "content"}}Body{{end}}`, nil)
	assertContains(t, "html", msg.HTML,
		`max-width:600px`, `border-radius:12px`, `border:1px solid #dde2e9`, `padding:32px 32px 8px 32px;`, // the last block's margin makes up the bottom
		`background:#eef1f5`,                     // the grey page
		`opacity:0;mso-hide:all`, "The key fact", // hidden preheader
		"You're getting this because of a test.",
		"APILens · API observability for teams · apilens.ai",
		`name="color-scheme" content="light dark"`, "prefers-color-scheme: dark",
		`>APILens</span>`, // text wordmark without a logo
	)
	if strings.Contains(msg.HTML, "<img") {
		t.Error("an image without a configured logo")
	}
	if strings.Contains(msg.HTML, "ap-strip-") && strings.Contains(msg.HTML, `height="4"`) {
		t.Error("a severity strip the page did not ask for")
	}
	assertContains(t, "text", msg.Text, "APILens\n\nBody\n\n--\nYou're getting this because of a test.\nAPILens · API observability for teams · apilens.ai")
}

func TestShellLogo(t *testing.T) {
	page := `{{define "content"}}x{{end}}`
	msg := renderPage(t, page, page, nil, WithLogo("https://cdn.example.com/lockup.png", "https://cdn.example.com/lockup-dark.png"))
	assertContains(t, "html", msg.HTML,
		`<img class="ap-logo-light" src="https://cdn.example.com/lockup.png"`,
		`<img class="ap-logo-dark" src="https://cdn.example.com/lockup-dark.png"`,
		`alt="APILens"`,
	)
	if strings.Contains(msg.HTML, `>APILens</span>`) {
		t.Error("text wordmark next to the logo")
	}
	msg = renderPage(t, page, page, nil, WithLogo("https://cdn.example.com/lockup.png", ""))
	if strings.Count(msg.HTML, "<img") != 1 {
		t.Errorf("want only the light logo:\n%s", msg.HTML)
	}
	for _, bad := range [][2]string{{"/lockup.png", ""}, {"", "https://cdn.example.com/dark.png"}, {"https://x.example/l.png", "ftp://x"}} {
		if _, err := DefaultRenderer(WithLogo(bad[0], bad[1])); err == nil {
			t.Errorf("WithLogo(%q, %q) accepted", bad[0], bad[1])
		}
	}
}

func TestShellFooterLinksAndStrip(t *testing.T) {
	links := `{{define "footer_links"}}{{template "links" (list (dict "href" (link "/settings/security") "label" "Security settings") (dict "href" (link "/help") "label" "Get help"))}}{{end}}`
	msg := renderPage(t,
		`{{define "content"}}x{{end}}{{define "strip"}}{{template "strip_bar" "danger"}}{{end}}`+links,
		`{{define "content"}}x{{end}}`+links, nil)
	assertContains(t, "html", msg.HTML,
		`<td class="ap-strip-danger" height="4"`, `background:#c0362c`,
		`<a class="ap-link" href="https://app.example.com/settings/security"`, ">Security settings</a>",
		`href="https://app.example.com/help"`,
	)
	assertContains(t, "text", msg.Text,
		"Security settings: https://app.example.com/settings/security\nGet help: https://app.example.com/help\nAPILens ·")
}

func TestPartials(t *testing.T) {
	html := `{{define "content"}}
{{template "tag" (dict "label" "Sign-in" "tone" "accent")}}
{{template "heading" "Your sign-in code"}}
{{template "para" "Enter this code <now>."}}
{{template "code" .code}}
{{template "button" (dict "href" (link "/verify" "token" .token) "label" "Sign in to APILens" "kind" "primary")}}
{{template "button" (dict "href" (link "/x") "label" "Delete" "kind" "danger")}}
{{template "details" (rows "Requested from" "Chrome on macOS" "Location" "" "Time" "10 Dec 2026")}}
{{template "callout" (dict "text" "Didn't ask for this? Ignore this email." "tone" "info")}}
{{template "metric" (dict "value" "8.4%" "caption" "Error rate over 5 minutes" "tone" "danger")}}
{{template "list" (list "One" "Two")}}
{{template "steps" (list "Create a project" "Add the SDK" "Watch the first request")}}
{{end}}`
	text := `{{define "content"}}{{template "details" (rows "Requested from" "Chrome on macOS" "Location" "" "Time" "10 Dec 2026")}}{{end}}`
	msg := renderPage(t, html, text, map[string]any{"code": "482913", "token": "t1"})
	assertContains(t, "html", msg.HTML,
		// tag
		`<span class="ap-tone-accent"`, `background:#eeecff;color:#4a3ae6;`, `>Sign-in</span>`,
		// heading and escaped paragraph
		`font-size:18px;line-height:24px;font-weight:600;`, `>Your sign-in code</h1>`, "Enter this code &lt;now&gt;.",
		// code, spaced
		`class="ap-code"`, `font-size:28px;line-height:32px;`, ">482 913</td>",
		// buttons
		`<td class="ap-btn-primary" style="border-radius:8px;background:#5b4bff;border:1px solid #5b4bff;">`,
		`href="https://app.example.com/verify?token=t1"`, `>Sign in to APILens</a>`,
		`class="ap-btn-danger"`, `background:#c0362c`,
		// details: the empty Location row is left out
		`width:156px;`, ">Requested from</td>", ">Chrome on macOS</td>", ">Time</td>",
		// callout, metric, list, steps
		`<td class="ap-tone-info" style="padding:12px 16px;border-radius:8px;background:#f0f8fe;border:1px solid #bce2fe;`,
		`class="ap-tone-danger"`, ">8.4%</p>", ">Error rate over 5 minutes</p>",
		">One</td>", ">Two</td>",
		">1</span>", ">3</span>", ">Watch the first request</p>",
	)
	if strings.Contains(msg.HTML, ">Location<") {
		t.Error("an empty details row was rendered")
	}
	if strings.Contains(msg.HTML, "ZgotmplZ") {
		t.Errorf("html/template rejected a value:\n%s", msg.HTML)
	}
	assertContains(t, "text", msg.Text, "Requested from: Chrome on macOS\nTime: 10 Dec 2026\n")
}

func TestPartialsRejectUnknownKinds(t *testing.T) {
	for _, html := range []string{
		`{{define "content"}}{{template "tag" (dict "label" "x" "tone" "purple")}}{{end}}`,
		`{{define "content"}}{{template "button" (dict "href" "#" "label" "x" "kind" "ghost")}}{{end}}`,
		`{{define "content"}}{{template "details" (rows "odd")}}{{end}}`,
		`{{define "content"}}{{template "tag" (dict "label")}}{{end}}`,
	} {
		if _, err := shellRenderer(t, html, `{{define "content"}}x{{end}}`).Render("page", "a@example.com", nil); err == nil {
			t.Errorf("rendered %s", html)
		}
	}
}

func TestSpaced(t *testing.T) {
	for in, want := range map[string]string{"482913": "482 913", "12345": "12345", "": "", "abcdefg": "abcdefg"} {
		if got := spaced(in); got != want {
			t.Errorf("spaced(%q) = %q, want %q", in, got, want)
		}
	}
}

// partialNames lists the {{define}} blocks of a layout other than the shell's
// own (layout, font, lockup).
func partialNames(t *testing.T, file string) map[string]bool {
	t.Helper()
	b, err := fs.ReadFile(embedded, "templates/"+file)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, m := range regexp.MustCompile(`\{\{-?\s*define "([a-z_]+)"`).FindAllStringSubmatch(string(b), -1) {
		names[m[1]] = true
	}
	for _, own := range []string{"layout", "font", "lockup"} {
		delete(names, own)
	}
	return names
}

// Every HTML partial has a text twin with the same name, so a page writes
// its text body with the same calls as its HTML body. strip_bar is the
// exception: a coloured bar has no text form.
func TestPartialsHaveTextTwins(t *testing.T) {
	html, text := partialNames(t, "layout.html.tmpl"), partialNames(t, "layout.txt.tmpl")
	delete(html, "strip_bar")
	for name := range html {
		if !text[name] {
			t.Errorf("partial %q has no text version in layout.txt.tmpl", name)
		}
	}
	for name := range text {
		if !html[name] {
			t.Errorf("text partial %q has no HTML version", name)
		}
	}
}

// One body, written once, renders in both formats; every tone and button
// kind works in every partial that takes one, and a partial can be used
// several times on a page.
func TestPartialsReusable(t *testing.T) {
	var body strings.Builder
	body.WriteString(`{{define "content"}}`)
	for name := range tones {
		fmt.Fprintf(&body, `{{template "tag" (dict "label" "tag-%[1]s" "tone" "%[1]s")}}`, name)
		fmt.Fprintf(&body, `{{template "callout" (dict "text" "callout-%[1]s" "tone" "%[1]s")}}`, name)
		fmt.Fprintf(&body, `{{template "metric" (dict "value" "metric-%[1]s" "caption" "cap" "tone" "%[1]s")}}`, name)
	}
	for kind := range buttons {
		fmt.Fprintf(&body, `{{template "button" (dict "href" (link "/b") "label" "button-%s" "kind" "%[1]s")}}`, kind)
	}
	body.WriteString(`{{template "heading" .title}}{{template "para" "First."}}{{template "para" "Second."}}` +
		`{{template "code" .code}}{{template "details" (rows "Device" .device "Location" "")}}` +
		`{{template "list" (list "a" "b")}}{{template "steps" (list "x" "y")}}{{end}}`)
	page := body.String()
	msg := renderPage(t, page, page, map[string]any{"title": "Hello", "code": "123456", "device": "Chrome"})

	for _, out := range []struct{ what, body string }{{"html", msg.HTML}, {"text", msg.Text}} {
		for name := range tones {
			assertContains(t, out.what, out.body, "tag-"+name, "callout-"+name, "metric-"+name)
		}
		for kind := range buttons {
			assertContains(t, out.what, out.body, "button-"+kind)
		}
		assertContains(t, out.what, out.body, "Hello", "First.", "Second.", "123 456", "Device", "Chrome")
	}
	for name := range tones {
		assertContains(t, "html", msg.HTML, "ap-tone-"+name+" {") // a dark-mode rule for each tone
		assertContains(t, "html", msg.HTML, "ap-strip-"+name+" {")
	}
	for kind := range buttons {
		assertContains(t, "html", msg.HTML, "ap-btn-"+kind+" {")
	}
	assertContains(t, "text", msg.Text,
		"button-primary: https://app.example.com/b\n",
		"\n    123 456\n",
		"Device: Chrome\n",
		"- a\n- b\n",
		"1. x\n2. y\n",
	)
	if strings.Contains(msg.Text, "Location") {
		t.Error("an empty details row in the text body")
	}
	if strings.Contains(msg.Text, "\n\n\n") {
		t.Errorf("more than one blank line between blocks:\n%s", msg.Text)
	}
}

func TestTemplateHelpers(t *testing.T) {
	if got := approx("Mumbai, India"); got != "Mumbai, India (approximate)" {
		t.Errorf("approx = %q", got)
	}
	if approx(nil) != "" || approx(" ") != "" {
		t.Error("approx of nothing is not empty")
	}
	if count(nil) != 0 || count([]any{1, 2}) != 2 {
		t.Error("count")
	}
	if article("admin") != "an" || article("member") != "a" || article("Owner") != "an" {
		t.Error("article")
	}
	for _, c := range [][3]any{
		{"Ada", "ada@x.dev", "Ada (ada@x.dev)"}, {"", "ada@x.dev", "ada@x.dev"},
		{"ada@x.dev", "ada@x.dev", "ada@x.dev"}, {"Ada", nil, "Ada"},
	} {
		if got := who(c[0], c[1]); got != c[2] {
			t.Errorf("who(%v, %v) = %q", c[0], c[1], got)
		}
	}
	if got := dot("a", "", nil, "b"); got != "a · b" {
		t.Errorf("dot = %q", got)
	}
	if got, err := projectsLine([]any{map[string]any{"name": "api", "role": "editor"}, map[string]any{"name": "web", "role": "viewer"}}); err != nil || got != "api · Editor, web · Viewer" {
		t.Errorf("projects = %q, %v", got, err)
	}
	if _, err := pairs("nope", "name", "role"); err == nil {
		t.Error("pairs of a string")
	}
	for in, want := range map[string][2]string{
		"> 5%": {"above 5%", "back under 5%"}, "≤ 200 ms": {"at or below 200 ms", "back over 200 ms"}, "weird": {"weird", "weird"},
	} {
		if a, b := thresholdWords(in, false), thresholdWords(in, true); a != want[0] || b != want[1] {
			t.Errorf("thresholdWords(%q) = %q, %q", in, a, b)
		}
	}
	if i := impactOf("38 consumers · 4 endpoints · 41% failing"); i.Value != "41% failing" || i.Caption != "38 consumers · 4 endpoints affected" {
		t.Errorf("impact = %+v", i)
	}
	if i := impactOf("38 consumers"); i.Value != "" {
		t.Errorf("impact without a failing share = %+v", i)
	}
	if _, err := stepsOf([]any{map[string]any{"detail": "no title"}}); err == nil {
		t.Error("a step without a title")
	}
	if got := compact([]any{map[string]any(nil), map[string]any{"a": 1}, nil}); len(got) != 1 {
		t.Errorf("compact = %v", got)
	}
}
