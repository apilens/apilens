package email

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/platform/config"
)

// Alert emails come from email.alerts_from and carry a one-click
// unsubscribe; the welcome email replies to support; others keep the
// defaults.
func TestRenderSenderHeaders(t *testing.T) {
	r, err := DefaultRenderer(WithPublicUIURL(testUIURL), WithSupport("Help <help@example.com>"), WithAlertsFrom("APILens alerts <alerts@example.com>"))
	if err != nil {
		t.Fatal(err)
	}
	alert, err := r.Render(TemplateAlertTriggered, "ops@example.com", sampleData[TemplateAlertTriggered])
	if err != nil {
		t.Fatal(err)
	}
	if alert.From != "APILens alerts <alerts@example.com>" || alert.ReplyTo != "" {
		t.Errorf("alert From = %q, ReplyTo = %q", alert.From, alert.ReplyTo)
	}
	if want := testUIURL + "/api/unsubscribe/uns_5Jk2pQ"; alert.Unsubscribe != want {
		t.Errorf("alert Unsubscribe = %q, want %q", alert.Unsubscribe, want)
	}
	assertContains(t, "alert text", alert.Text, "Stop these emails: "+testUIURL+"/unsubscribe/uns_5Jk2pQ",
		"Edit this rule: "+testUIURL+"/project/payments-api/incidents/rules/6f1c2a9e-0d4b-4f53-9a1e-2b7c8d9e0f11")

	welcome, err := r.Render(TemplateWelcome, "neel@acme.dev", sampleData[TemplateWelcome])
	if err != nil {
		t.Fatal(err)
	}
	if welcome.ReplyTo != "help@example.com" || welcome.From != "" || welcome.Unsubscribe != "" {
		t.Errorf("welcome From = %q, ReplyTo = %q, Unsubscribe = %q", welcome.From, welcome.ReplyTo, welcome.Unsubscribe)
	}
	assertContains(t, "welcome text", welcome.Text, "Reply to this email", "Get help: help@example.com")
	assertContains(t, "welcome html", welcome.HTML, `href="mailto:help@example.com"`)

	code, err := r.Render(TemplateAuthCode, "neel@acme.dev", sampleData[TemplateAuthCode])
	if err != nil {
		t.Fatal(err)
	}
	if code.From != "" || code.ReplyTo != "" || code.Unsubscribe != "" {
		t.Errorf("auth_code From = %q, ReplyTo = %q, Unsubscribe = %q", code.From, code.ReplyTo, code.Unsubscribe)
	}

	// Without a support address there is no help link and no reply promise.
	plain := defaultRenderer(t)
	welcome, err = plain.Render(TemplateWelcome, "neel@acme.dev", sampleData[TemplateWelcome])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(welcome.Text, "Get help") || strings.Contains(welcome.Text, "Reply to this email") || welcome.ReplyTo != "" {
		t.Errorf("welcome without support:\n%s", welcome.Text)
	}
	for _, bad := range []Option{WithSupport("not an address"), WithAlertsFrom("nope")} {
		if _, err := DefaultRenderer(bad); err == nil {
			t.Error("a bad address was accepted")
		}
	}
}

func TestSMTPBuildHeaders(t *testing.T) {
	s, err := NewSMTPSender(config.EmailConfig{From: "APILens <no-reply@example.com>", ReplyTo: "team@example.com", Host: "localhost", Port: 25, Timeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	head := func(msg *Message) string {
		t.Helper()
		m, err := s.build(msg)
		if err != nil {
			t.Fatal(err)
		}
		var b bytes.Buffer
		if _, err := m.WriteTo(&b); err != nil {
			t.Fatal(err)
		}
		h, _, _ := strings.Cut(b.String(), "\r\n\r\n")
		return h
	}
	h := head(&Message{To: "a@example.com", Subject: "s", Text: "t", ID: "1@example.com"})
	assertContains(t, "default headers", h, "From: \"APILens\" <no-reply@example.com>", "Reply-To: <team@example.com>")
	if strings.Contains(h, "List-Unsubscribe") {
		t.Errorf("List-Unsubscribe without an unsubscribe URL:\n%s", h)
	}
	h = head(&Message{
		To: "a@example.com", Subject: "s", Text: "t", ID: "2@example.com",
		From: "APILens alerts <alerts@example.com>", ReplyTo: "help@example.com",
		Unsubscribe: "https://app.example.com/api/unsubscribe/uns_1",
	})
	assertContains(t, "override headers", h,
		"From: \"APILens alerts\" <alerts@example.com>", "Reply-To: <help@example.com>",
		"List-Unsubscribe: <https://app.example.com/api/unsubscribe/uns_1>",
		"List-Unsubscribe-Post: List-Unsubscribe=One-Click")
}
