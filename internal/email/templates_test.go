package email

import (
	"flag"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite testdata/golden from the built-in templates")

const testUIURL = "https://app.example.com"

// sampleData is the job data for each built-in template (samples.go).
var sampleData = Samples()

// projectChangeDetail is the detail each project_change variant is sent with.
var projectChangeDetail = map[string]string{
	ProjectChangeKeyCreated: "production <ingest>", ProjectChangeKeyRotated: "production <ingest>",
	ProjectChangeKeyRevoked: "production <ingest>", ProjectChangeDefaultAccessChanged: "everyone in the organization can view",
}

// optionalData are the job data keys a template renders without: keys added
// with the redesign (jobs queued before it lack them) and facts that are
// not always known. Every other key is required.
var optionalData = map[string][]string{
	TemplateAuthCode:       {"email", "device", "location", "time"},
	TemplateEmailChange:    {"current"},
	TemplateNewSignin:      {"method", "location"},
	TemplateInvitation:     {"email", "inviter_email", "projects"},
	TemplateSecurityChange: {"detail"},
	TemplateAlertTriggered: {"rule_id", "unsubscribe"},
	// The resolved email does not repeat the environment and window.
	TemplateAlertResolved: {"rule_id", "unsubscribe", "duration", "environment", "window"},
	// ended_at and duration are shown once the incident is resolved.
	TemplateIncident:       {"breakdown", "throttled", "unsubscribe", "ended_at", "duration"},
	TemplateProjectChange:  {"prefix"},
	TemplateAPIKeyExpiring: {"expires_in"},
	TemplateWelcome:        {"name"},
}

func defaultRenderer(t *testing.T) *Renderer {
	t.Helper()
	r, err := DefaultRenderer(WithPublicUIURL(testUIURL + "/"))
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// TestTemplatesGolden renders every built-in template with sample data and
// compares it to testdata/golden. Run with -update after changing a template
// and review the diff (open the .html files in a browser, light and dark).
func TestTemplatesGolden(t *testing.T) {
	r := defaultRenderer(t)
	if got, want := strings.Join(r.Names(), ","), strings.Join(slices.Sorted(maps.Keys(sampleData)), ","); got != want {
		t.Fatalf("templates = %s; sample data for %s", got, want)
	}
	for _, name := range r.Names() {
		t.Run(name, func(t *testing.T) {
			msg, err := r.Render(name, "user@example.com", sampleData[name])
			if err != nil {
				t.Fatal(err)
			}
			if msg.HTML == "" {
				t.Fatal("no HTML part")
			}
			checkGolden(t, name+".txt", "Subject: "+msg.Subject+"\n\n"+msg.Text)
			checkGolden(t, name+".html", msg.HTML+"\n")
		})
	}
}

func checkGolden(t *testing.T, file, got string) {
	t.Helper()
	path := filepath.Join("testdata", "golden", file)
	if *update {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run go test -update)", err)
	}
	if got != string(want) {
		t.Errorf("%s differs from golden (run go test -update and review the diff)\n--- got ---\n%s", path, got)
	}
}

var (
	urlPattern = regexp.MustCompile(`https?://[^\s"'<>)]+`)
	// Copy rules: no exclamation marks, no "Oops".
	bannedCopy = regexp.MustCompile(`!|(?i)\boops\b`)
)

// TestTemplatesCopyAndLinks checks rules every template must follow, for
// every variant of security_change.
func TestTemplatesCopyAndLinks(t *testing.T) {
	r := defaultRenderer(t)
	type tc struct {
		name string
		data map[string]any
	}
	var cases []tc
	for name, data := range sampleData {
		if name != "security_change" && name != "project_change" { // covered below, once per change
			cases = append(cases, tc{name, data})
		}
	}
	for _, change := range ProjectChanges {
		data := maps.Clone(sampleData["project_change"])
		data["change"] = change
		data["detail"] = projectChangeDetail[change]
		cases = append(cases, tc{"project_change", data})
	}
	for _, change := range securityChanges {
		data := map[string]any{}
		for k, v := range sampleData["security_change"] {
			data[k] = v
		}
		data["change"] = change
		cases = append(cases, tc{"security_change", data})
	}
	subjects := map[string]bool{}
	for _, c := range cases {
		msg, err := r.Render(c.name, "user@example.com", c.data)
		if err != nil {
			t.Fatalf("%s %v: %v", c.name, c.data["change"], err)
		}
		label := c.name
		if ch, ok := c.data["change"]; ok {
			label += "/" + ch.(string)
		}
		subjects[msg.Subject] = true
		// Sentence case: first letter upper, no Title Case Words beyond names.
		// A subject may start with a name ("payments-api will be deleted").
		if s := msg.Subject; s == "" || (strings.ToUpper(s[:1]) != s[:1] && !startsWithName(s, c.data)) || strings.HasSuffix(s, ".") {
			t.Errorf("%s: subject %q not in sentence case", label, s)
		}
		html := stripDoctypeAndCSS(msg.HTML)
		for part, body := range map[string]string{"subject": msg.Subject, "text": msg.Text, "html": html} {
			if m := bannedCopy.FindString(body); m != "" {
				t.Errorf("%s %s: banned copy %q", label, part, m)
			}
			for _, u := range urlPattern.FindAllString(body, -1) {
				if !strings.HasPrefix(u, testUIURL+"/") {
					t.Errorf("%s %s: link %q not on identity.public_ui_url", label, part, u)
				}
			}
		}
		if strings.Contains(strings.ToLower(msg.HTML), "<img") {
			t.Errorf("%s: HTML has an image", label)
		}
		if !strings.Contains(msg.HTML, `name="color-scheme" content="light dark"`) ||
			!strings.Contains(msg.HTML, "prefers-color-scheme: dark") {
			t.Errorf("%s: HTML does not declare a dark scheme", label)
		}
	}
	if len(subjects) != len(cases) {
		t.Errorf("%d subjects for %d emails; each should be distinct", len(subjects), len(cases))
	}
}

// startsWithName reports whether subject starts with one of data's string
// values, a name the copy cannot capitalize.
func startsWithName(subject string, data map[string]any) bool {
	for _, v := range data {
		if s, ok := v.(string); ok && s != "" && strings.HasPrefix(subject, s) {
			return true
		}
	}
	return false
}

// stripDoctypeAndCSS drops the parts of the HTML that legitimately contain
// "!" (<!doctype>, !important) so the copy check sees only words.
func stripDoctypeAndCSS(html string) string {
	html = regexp.MustCompile(`(?s)<style>.*?</style>`).ReplaceAllString(html, "")
	return strings.ReplaceAll(html, "<!doctype html>", "")
}

func TestSecurityChangeUnknown(t *testing.T) {
	data := map[string]any{}
	for k, v := range sampleData["security_change"] {
		data[k] = v
	}
	data["change"] = "nope"
	if _, err := defaultRenderer(t).Render("security_change", "a@example.com", data); err == nil {
		t.Error("unknown change rendered")
	}
}

func TestProjectChangeUnknown(t *testing.T) {
	data := maps.Clone(sampleData["project_change"])
	data["change"] = "nope"
	if _, err := defaultRenderer(t).Render("project_change", "a@example.com", data); err == nil {
		t.Error("unknown change rendered")
	}
}

// TestProjectChangeVariants renders every project_change value: each names
// the project and the actor, links into the project, and escapes names in
// HTML.
func TestProjectChangeVariants(t *testing.T) {
	r := defaultRenderer(t)
	for _, change := range ProjectChanges {
		data := maps.Clone(sampleData["project_change"])
		data["change"] = change
		data["project"] = "Shop <EU>"
		data["detail"] = projectChangeDetail[change]
		msg, err := r.Render("project_change", "admin@example.com", data)
		if err != nil {
			t.Fatalf("%s: %v", change, err)
		}
		for _, want := range []string{"Shop <EU>", "Amit Shah", testUIURL + "/project/payments-api/", testUIURL + "/settings/preferences"} {
			if !strings.Contains(msg.Text, want) {
				t.Errorf("%s: text lacks %q", change, want)
			}
		}
		if d := projectChangeDetail[change]; d != "" && !strings.Contains(msg.Text, d) {
			t.Errorf("%s: text lacks the detail %q", change, d)
		}
		if strings.Contains(msg.HTML, "<EU>") || !strings.Contains(msg.HTML, "Shop &lt;EU&gt;") {
			t.Errorf("%s: HTML does not escape the project name", change)
		}
		if c, _ := projectChangeCopy(change, "p", "a", "d"); c.Key != strings.Contains(msg.Text, "Key: ") {
			t.Errorf("%s: Key row = %v, want %v", change, !c.Key, c.Key)
		}
	}
}

// TestAPIKeyExpiring checks the expiry reminder names the key, its prefix,
// the project and the expiry, links to the project's API keys and escapes
// names in HTML; without expires_in it gives the date.
func TestAPIKeyExpiring(t *testing.T) {
	r := defaultRenderer(t)
	msg, err := r.Render(TemplateAPIKeyExpiring, "admin@example.com", sampleData["api_key_expiring"])
	if err != nil {
		t.Fatal(err)
	}
	if want := "An API key in payments-api expires in 7 days"; msg.Subject != want {
		t.Errorf("subject = %q; want %q", msg.Subject, want)
	}
	assertContains(t, "text", msg.Text,
		"“production <ingest>”", "Key: production <ingest> · apl_live_7Kx", "Expires: 17 Dec 2026, 00:00 UTC",
		testUIURL+"/project/payments-api/access", "Turn off project emails: "+testUIURL+"/settings/preferences")
	if strings.Contains(msg.HTML, "<ingest>") || !strings.Contains(msg.HTML, "production &lt;ingest&gt;") {
		t.Error("HTML does not escape the key name")
	}
	data := maps.Clone(sampleData["api_key_expiring"])
	delete(data, "expires_in")
	if msg, err = r.Render(TemplateAPIKeyExpiring, "admin@example.com", data); err != nil {
		t.Fatal(err)
	}
	if want := "An API key in payments-api expires on 17 Dec 2026"; msg.Subject != want {
		t.Errorf("subject without expires_in = %q; want %q", msg.Subject, want)
	}
}

// TestInvitationProjects renders the invitation with one project (named in
// the subject), several (listed, not in the subject) and none, and the
// shape a job queued before the redesign carried.
func TestInvitationProjects(t *testing.T) {
	r := defaultRenderer(t)
	msg, err := r.Render("invitation", "neel@acme.dev", sampleData["invitation"])
	if err != nil {
		t.Fatal(err)
	}
	if want := "Amit Shah invited you to payments-api in Acme <Labs> on APILens"; msg.Subject != want {
		t.Errorf("subject = %q, want %q", msg.Subject, want)
	}
	assertContains(t, "text", msg.Text,
		"Amit Shah (amit@acme.dev) invited you to join Acme <Labs> as a Member, with Editor access to payments-api.",
		"Project: payments-api · Editor", "Expires: 17 Dec 2026", "sent to neel@acme.dev")
	if strings.Contains(msg.HTML, "<Labs>") || !strings.Contains(msg.HTML, "Acme &lt;Labs&gt;") {
		t.Errorf("HTML does not escape the organization:\n%s", msg.HTML)
	}

	several := Variants()["invitation-several"].Data
	if msg, err = r.Render("invitation", "neel@acme.dev", several); err != nil {
		t.Fatal(err)
	}
	if want := "Amit Shah invited you to join Acme <Labs> on APILens"; msg.Subject != want {
		t.Errorf("subject with several projects = %q, want %q", msg.Subject, want)
	}
	assertContains(t, "text", msg.Text, "with access to 3 projects.", "payments-api: Editor\ncheckout-web: Viewer\nledger: Editor\n", "It expires on 17 Dec 2026.")

	old := map[string]any{"org": "Acme", "inviter": "Amit Shah", "role": "admin", "token": "inv_1",
		"expires_at": "2026-12-17T14:58:00Z", "project": "", "project_role": ""}
	if msg, err = r.Render("invitation", "neel@acme.dev", old); err != nil {
		t.Fatalf("a job queued before the redesign: %v", err)
	}
	assertContains(t, "text", msg.Text, "invited you to join Acme as an Admin.", "Expires: 17 Dec 2026")
}

func TestTemplatesMissingData(t *testing.T) {
	r := defaultRenderer(t)
	for name, data := range sampleData {
		for key := range data {
			partial := map[string]any{}
			for k, v := range data {
				if k != key {
					partial[k] = v
				}
			}
			_, err := r.Render(name, "a@example.com", partial)
			if optional := slices.Contains(optionalData[name], key); optional && err != nil {
				t.Errorf("%s without the optional %s: %v", name, key, err)
			} else if !optional && err == nil {
				t.Errorf("%s without %s rendered", name, key)
			}
		}
	}
}

func TestLink(t *testing.T) {
	for base, want := range map[string]string{
		"https://app.example.com":       "https://app.example.com/invite/a%2Fb?next=%2Fx+y&t=1",
		"https://app.example.com/":      "https://app.example.com/invite/a%2Fb?next=%2Fx+y&t=1",
		"https://example.com/console/":  "https://example.com/console/invite/a%2Fb?next=%2Fx+y&t=1",
		"http://localhost:3000?x=1#top": "http://localhost:3000/invite/a%2Fb?next=%2Fx+y&t=1",
	} {
		r, err := NewRenderer(testTemplates, WithPublicUIURL(base))
		if err != nil {
			t.Fatal(err)
		}
		got, err := r.link("/invite/a%2Fb", "next", "/x y", "t", "1")
		if err != nil || got != want {
			t.Errorf("%s: link = %q, %v; want %q", base, got, err, want)
		}
	}
	r, _ := NewRenderer(testTemplates, WithPublicUIURL("https://app.example.com"))
	for _, bad := range [][]string{{"invite"}, {"//evil.example/x"}, {"/x", "k"}, {"/x", "k", ""}} {
		if got, err := r.link(bad[0], bad[1:]...); err == nil {
			t.Errorf("link(%q) = %q, want error", bad, got)
		}
	}
	if _, err := testRenderer(t).link("/"); err == nil {
		t.Error("link without a public UI URL succeeded")
	}
	for _, bad := range []string{"", "app.example.com", "ftp://x", "https://"} {
		if _, err := NewRenderer(testTemplates, WithPublicUIURL(bad)); err == nil {
			t.Errorf("public UI URL %q accepted", bad)
		}
	}
}

func TestFormatTime(t *testing.T) {
	ts := time.Date(2026, 11, 4, 15, 30, 0, 0, time.FixedZone("IST", 5*3600+1800))
	for _, v := range []any{ts, ts.Format(time.RFC3339)} {
		if got, err := formatTime(v, "2 Jan 2006, 15:04 MST"); err != nil || got != "4 Nov 2026, 10:00 UTC" {
			t.Errorf("formatTime(%v) = %q, %v", v, got, err)
		}
	}
	for _, missing := range []any{nil, ""} {
		if got, err := formatTime(missing, time.RFC3339); err != nil || got != "" {
			t.Errorf("formatTime(%#v) = %q, %v; want empty", missing, got, err)
		}
	}
	for _, bad := range []any{"yesterday", 42.0} {
		if _, err := formatTime(bad, time.RFC3339); err == nil {
			t.Errorf("formatTime(%v) succeeded", bad)
		}
	}
}
