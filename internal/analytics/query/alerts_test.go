package query

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/alerts"
)

func ptr[T any](v T) *T { return &v }

func status(err error) int {
	var se huma.StatusError
	if errors.As(err, &se) {
		return se.GetStatus()
	}
	return 0
}

func TestCheckRuleFields(t *testing.T) {
	ok := AlertRuleBody{
		Environment: " production ", Name: " p95 too slow ", Metric: "p95", Condition: "gt",
		Threshold: 800, WindowS: 300, EveryS: ptr(int32(60)),
	}
	v, err := checkRuleFields(ok)
	if err != nil {
		t.Fatal(err)
	}
	if v.name != "p95 too slow" || v.environment != "production" || !v.enabled || v.cron != nil || *v.everyS != 60 {
		t.Fatalf("normalized = %+v", v)
	}

	ch := uuid.New()
	withCron := ok
	withCron.EveryS, withCron.Cron = nil, ptr(" */5 * * * * ")
	withCron.Enabled = ptr(false)
	withCron.ChannelIDs = []string{ch.String(), ch.String()}
	v, err = checkRuleFields(withCron)
	if err != nil {
		t.Fatal(err)
	}
	if *v.cron != "*/5 * * * *" || v.everyS != nil || v.enabled || len(v.channelIDs) != 1 || v.channelIDs[0] != ch {
		t.Fatalf("cron rule = %+v", v)
	}

	bad := map[string]func(b *AlertRuleBody){
		"blank name":              func(b *AlertRuleBody) { b.Name = "  " },
		"long name":               func(b *AlertRuleBody) { b.Name = strings.Repeat("n", 129) },
		"blank environment":       func(b *AlertRuleBody) { b.Environment = " " },
		"long description":        func(b *AlertRuleBody) { b.Description = strings.Repeat("d", 1025) },
		"unknown metric":          func(b *AlertRuleBody) { b.Metric = "p99" },
		"unknown condition":       func(b *AlertRuleBody) { b.Condition = "eq" },
		"negative threshold":      func(b *AlertRuleBody) { b.Threshold = -1 },
		"NaN threshold":           func(b *AlertRuleBody) { b.Threshold = math.NaN() },
		"error rate above 1":      func(b *AlertRuleBody) { b.Metric, b.Threshold = "error_rate", 5 },
		"apdex above 1":           func(b *AlertRuleBody) { b.Metric, b.Threshold = "apdex", 1.5 },
		"throttling above 1":      func(b *AlertRuleBody) { b.Metric, b.Threshold = "cpu_throttled_ratio", 2 },
		"cpu above 100":           func(b *AlertRuleBody) { b.Metric, b.Threshold = "cpu_pct_of_limit", 101 },
		"gc pause above 100":      func(b *AlertRuleBody) { b.Metric, b.Threshold = "gc_pause_pct", 150 },
		"unknown aggregation":     func(b *AlertRuleBody) { b.Aggregation = "p95" },
		"avg of a request metric": func(b *AlertRuleBody) { b.Aggregation = "avg" },
		"avg of a resource count": func(b *AlertRuleBody) { b.Metric, b.Aggregation = "restarts", "avg" },
		"filter on a resource metric": func(b *AlertRuleBody) {
			b.Metric, b.Filters = "memory_pct_of_limit", AlertFilters{Endpoint: "GET /a"}
		},
		"window not minutes":    func(b *AlertRuleBody) { b.WindowS = 90 },
		"window too short":      func(b *AlertRuleBody) { b.WindowS = 0 },
		"no schedule":           func(b *AlertRuleBody) { b.EveryS = nil },
		"both schedules":        func(b *AlertRuleBody) { b.Cron = ptr("@hourly") },
		"empty cron":            func(b *AlertRuleBody) { b.EveryS, b.Cron = nil, ptr(" ") },
		"bad cron":              func(b *AlertRuleBody) { b.EveryS, b.Cron = nil, ptr("every minute") },
		"every too often":       func(b *AlertRuleBody) { b.EveryS = ptr(int32(30)) },
		"notify after too long": func(b *AlertRuleBody) { b.NotifyAfterS = 86401 },
		"negative resolve":      func(b *AlertRuleBody) { b.ResolveAfterS = -1 },
		"bad channel id":        func(b *AlertRuleBody) { b.ChannelIDs = []string{"slack"} },
		"too many channels": func(b *AlertRuleBody) {
			for range 21 {
				b.ChannelIDs = append(b.ChannelIDs, uuid.NewString())
			}
		},
	}
	for name, mutate := range bad {
		b := ok
		mutate(&b)
		if _, err := checkRuleFields(b); status(err) != http.StatusUnprocessableEntity {
			t.Errorf("%s: err = %v, want 422", name, err)
		}
	}

	// Every metric accepts a zero threshold and defaults to max.
	for _, m := range alerts.Metrics {
		b := ok
		b.Metric, b.Threshold = string(m), 0
		if v, err := checkRuleFields(b); err != nil || v.aggregation != "max" {
			t.Errorf("%s: %v (aggregation %q)", m, err, v.aggregation)
		}
	}
	// A resource gauge can average over instances.
	b := ok
	b.Metric, b.Threshold, b.Aggregation = "cpu_pct_of_limit", 90, "avg"
	if v, err := checkRuleFields(b); err != nil || v.aggregation != "avg" {
		t.Errorf("cpu avg: %+v, %v", v, err)
	}
}

func TestChannelConfig(t *testing.T) {
	secret := strings.Repeat("s", alerts.MinWebhookSecretLen)
	good := []struct {
		typ    alerts.ChannelType
		config map[string]any
	}{
		{alerts.ChannelEmail, map[string]any{"addresses": []any{"oncall@example.com", "dev@example.com"}}},
		{alerts.ChannelSlack, map[string]any{"webhook_url": "https://hooks.slack.com/services/T/B/x"}},
		{alerts.ChannelTeams, map[string]any{"webhook_url": "https://example.webhook.office.com/webhookb2/x"}},
		{alerts.ChannelWebhook, map[string]any{"url": "https://example.com/hooks/apilens", "secret": secret}},
	}
	for _, c := range good {
		got, err := channelConfig(c.typ, c.config)
		if err != nil {
			t.Errorf("%s %v: %v", c.typ, c.config, err)
			continue
		}
		if _, err := alerts.ParseChannelConfig(c.typ, got); err != nil {
			t.Errorf("%s: stored config %s does not parse: %v", c.typ, got, err)
		}
	}

	bad := []struct {
		typ    alerts.ChannelType
		config map[string]any
	}{
		{"pager", map[string]any{"url": "https://example.com"}},
		{alerts.ChannelEmail, nil},
		{alerts.ChannelEmail, map[string]any{}},
		{alerts.ChannelEmail, map[string]any{"addresses": []any{"not-an-address"}}},
		{alerts.ChannelEmail, map[string]any{"addresses": []any{"oncall@example.com"}, "cc": []any{"x@example.com"}}},
		{alerts.ChannelSlack, map[string]any{"webhook_url": "http://hooks.slack.com/services/x"}},
		{alerts.ChannelTeams, map[string]any{"webhook_url": 42}},
		{alerts.ChannelWebhook, map[string]any{"url": "https://example.com/x", "secret": "short"}},
		{alerts.ChannelWebhook, map[string]any{"url": "https://user:pw@example.com/x", "secret": secret}},
	}
	for _, c := range bad {
		_, err := channelConfig(c.typ, c.config)
		if status(err) != http.StatusUnprocessableEntity {
			t.Errorf("%s %v: err = %v, want 422", c.typ, c.config, err)
			continue
		}
		// The message never quotes a config value.
		for _, v := range []string{"hooks.slack.com", "user:pw", "x@example.com", "not-an-address"} {
			if strings.Contains(err.Error(), v) {
				t.Errorf("%s: error %q quotes the config", c.typ, err)
			}
		}
	}
}

func TestTestSenderPostsWebhooks(t *testing.T) {
	var got []byte
	code := http.StatusOK
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got, _ = io.ReadAll(r.Body)
		w.WriteHeader(code)
	}))
	defer srv.Close()
	// httptest listens on loopback, which the default poster refuses; its
	// client trusts the test certificate.
	sender := NewTestSender(nil, nil, alerts.NewPoster(alerts.PosterOptions{Client: srv.Client()}), "https://apilens.example.com/")
	cfg, _ := json.Marshal(map[string]string{"webhook_url": srv.URL})
	n := TestNotification{ProjectSlug: "shop", Type: alerts.ChannelSlack, Name: "#ops", Config: cfg}
	if err := sender.SendTest(context.Background(), n); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), "Test notification from APILens") || !strings.Contains(string(got), "https://apilens.example.com/project/shop/incidents") {
		t.Fatalf("posted %s", got)
	}

	code = http.StatusNotFound
	err := sender.SendTest(context.Background(), n)
	var de *alerts.DeliveryError
	if !errors.As(err, &de) || de.Status != http.StatusNotFound || strings.Contains(err.Error(), srv.URL) {
		t.Fatalf("404 send = %v", err)
	}

	// A config that no longer parses is refused before anything is sent.
	if err := sender.SendTest(context.Background(), TestNotification{Type: alerts.ChannelSlack, Config: []byte(`{}`)}); !errors.Is(err, alerts.ErrInvalidChannelConfig) {
		t.Fatalf("bad config = %v", err)
	}
}

func TestEventCursorRoundTrip(t *testing.T) {
	c := eventCursor{startedAt: time.Date(2026, 11, 5, 10, 30, 0, 123456000, time.UTC), id: uuid.New()}
	got, err := decodeEventCursor(c.encode())
	if err != nil || !got.startedAt.Equal(c.startedAt) || got.id != c.id {
		t.Fatalf("%+v round-tripped to %+v, %v", c, got, err)
	}
	// Not base64, no colon, bad micros, bad uuid.
	for _, bad := range []string{"!!", "bm8tY29sb24", "eHg6eQ", "MTI6bm90LWEtdXVpZA"} {
		if _, err := decodeEventCursor(bad); err == nil {
			t.Errorf("%q: expected an error", bad)
		}
	}
}

// The create body embeds AlertRuleBody; Huma documents (and validates
// against) the embedded fields only while that type is exported.
func TestCreateAlertRuleSchemaHasRuleFields(t *testing.T) {
	_, api := humatest.New(t)
	Register(api, nil, nil)
	schema := api.OpenAPI().Components.Schemas.Map()["CreateAlertRuleBody"]
	if schema == nil {
		t.Fatal("no CreateAlertRuleBody schema")
	}
	for _, prop := range []string{"app_id", "environment", "name", "metric", "condition", "threshold", "window_s", "every_s", "filters", "channel_ids"} {
		if _, ok := schema.Properties[prop]; !ok {
			t.Errorf("CreateAlertRuleBody has no %q property", prop)
		}
	}
}
