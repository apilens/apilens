//go:build integration

package query_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/pipeline"
)

const priceBase = "/api/v1/projects/shop/ai/price-overrides"

// TestPriceOverridesSplitAndAlias: an override on the requested model
// (gpt-4o-mini) applies to calls answered by its dated snapshot, from its
// start day only, alike over the hourly rollup (the overview, 7 days), the
// raw calls (a session's spend) and one call's detail.
func TestPriceOverridesSplitAndAlias(t *testing.T) {
	e := newPriceEnv(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	today := now.Truncate(24 * time.Hour)
	todayAt := now.Add(-10 * time.Second)
	if todayAt.Before(today) {
		todayAt = today
	}
	yesterdayAt := today.Add(-2 * time.Hour)
	var rows []pipeline.LlmCallRow
	for i, at := range []time.Time{yesterdayAt, todayAt} {
		rows = append(rows, pipeline.LlmCallRow{ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Timestamp: at, TraceID: fmt.Sprintf("bbbb%028d", i), SpanID: fmt.Sprintf("%016d", i), Attribution: "request",
			Method: "POST", Path: "/chat", ConversationID: "conv-split", Provider: "openai", RequestModel: "gpt-4o-mini",
			ResponseModel: "gpt-4o-mini-2024-07-18", Operation: "chat", InputTokens: 1_000_000, Status: "ok", Attempt: 1, CaptureLayer: "L1"})
	}
	if err := pipeline.ClickHouseInserters(e.conn).LlmCalls(e.ctx, rows); err != nil {
		t.Fatal(err)
	}
	cat, err := llmprice.Default()
	if err != nil {
		t.Fatal(err)
	}
	mini, _, ok := (&llmprice.Pricer{Catalog: cat}).Price(llmprice.Call{Provider: "openai", RequestModel: "gpt-4o-mini",
		ResponseModel: "gpt-4o-mini-2024-07-18", Operation: "chat", Usage: llmprice.Usage{Input: 1_000_000}})
	if !ok {
		t.Fatal("gpt-4o-mini has no list price")
	}
	e.expect(http.StatusCreated, e.do(http.MethodPost, priceBase, e.admin,
		map[string]any{"provider": "openai", "model": "gpt-4o-mini", "kind": "discount", "discount_pct": 50, "effective_from": today.Format(time.DateOnly)}, nil), "create")
	want := mini + llmprice.Discount(mini, 50)

	var ov struct {
		Totals struct {
			CostNUSD uint64 `json:"cost_nusd"`
		} `json:"totals"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/overview?range=7d", uuid.Nil, nil, &ov), "overview")
	if ov.Totals.CostNUSD != want {
		t.Fatalf("overview (hourly rollup) cost %d, want %d (list yesterday, 50%% off today)", ov.Totals.CostNUSD, want)
	}
	var ss struct {
		Sessions []struct {
			Key      string `json:"key"`
			CostNUSD uint64 `json:"cost_nusd"`
		} `json:"sessions"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/sessions?range=7d", uuid.Nil, nil, &ss), "sessions")
	if len(ss.Sessions) != 1 || ss.Sessions[0].CostNUSD != want {
		t.Fatalf("session (raw calls) spend %+v, want %d", ss.Sessions, want)
	}
	var cs struct {
		Calls []struct {
			ID         string  `json:"id"`
			Timestamp  string  `json:"timestamp"`
			CostNUSD   *uint64 `json:"cost_nusd"`
			CostSource string  `json:"cost_source"`
		} `json:"calls"`
	}
	e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/calls?range=7d", uuid.Nil, nil, &cs), "calls")
	if len(cs.Calls) != 2 {
		t.Fatalf("calls = %+v", cs.Calls)
	}
	for _, c := range cs.Calls {
		var one struct {
			Call struct {
				CostNUSD   *uint64 `json:"cost_nusd"`
				CostSource string  `json:"cost_source"`
			} `json:"call"`
		}
		e.expect(http.StatusOK, e.do(http.MethodGet, "/api/v1/ai/calls/"+c.ID, uuid.Nil, nil, &one), "call detail")
		today := c.Timestamp >= today.Format(time.RFC3339)
		wantCost, wantSource := mini, "catalog"
		if today {
			wantCost, wantSource = llmprice.Discount(mini, 50), "override"
		}
		if one.Call.CostNUSD == nil || *one.Call.CostNUSD != wantCost || one.Call.CostSource != wantSource {
			t.Fatalf("call at %s: %v %s, want %d %s", c.Timestamp, one.Call.CostNUSD, one.Call.CostSource, wantCost, wantSource)
		}
	}
}

// TestPriceOverridesCap: a project holds at most 200 overrides; the 201st
// answers 409, also when two creates race for the last place.
func TestPriceOverridesCap(t *testing.T) {
	for _, audited := range []bool{true, false} {
		t.Run(map[bool]string{true: "audited", false: "unaudited"}[audited], func(t *testing.T) { priceOverridesCap(t, newPriceEnvWith(t, audited)) })
	}
}

func priceOverridesCap(t *testing.T, e priceEnv) {
	for i := range 199 {
		if _, err := e.pool.Exec(e.ctx, `INSERT INTO llm_price_overrides (project_id, provider, model, kind, discount_pct)
			VALUES ($1, 'openai', $2, 'discount', 10)`, e.seed.ProjectID, fmt.Sprintf("m%03d", i)); err != nil {
			t.Fatal(err)
		}
	}
	codes := make([]int, 2)
	var wg sync.WaitGroup
	for i := range 2 {
		wg.Go(func() {
			codes[i] = e.do(http.MethodPost, priceBase, e.admin, map[string]any{"provider": "openai", "model": fmt.Sprintf("race-%d", i), "kind": "discount", "discount_pct": 5}, nil)
		})
	}
	wg.Wait()
	if !(codes[0] == http.StatusCreated && codes[1] == http.StatusConflict) && !(codes[0] == http.StatusConflict && codes[1] == http.StatusCreated) {
		t.Fatalf("racing for the 200th place: %v, want one 201 and one 409", codes)
	}
	var n int
	if err := e.pool.QueryRow(e.ctx, `SELECT count(*) FROM llm_price_overrides WHERE project_id = $1`, e.seed.ProjectID).Scan(&n); err != nil || n != 200 {
		t.Fatalf("overrides = %d (%v), want 200", n, err)
	}
	e.expect(http.StatusConflict, e.do(http.MethodPost, priceBase, e.admin, map[string]any{"provider": "openai", "model": "one-more", "kind": "discount", "discount_pct": 5}, nil), "201st")
}

// TestPriceOverridesAudit: creating, changing and removing an override each
// write their audit event with the override as target and only the keys
// that changed; saving it unchanged writes none. Model and operation are
// stored normalized.
func TestPriceOverridesAudit(t *testing.T) {
	e := newPriceEnv(t)
	last := func(kind audit.Kind) (string, map[string]any, int) {
		t.Helper()
		var (
			typ, id string
			changes []byte
			n       int
		)
		if err := e.pool.QueryRow(e.ctx, `SELECT count(*) FROM audit_events WHERE event = $1`, string(kind)).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			return "", nil, 0
		}
		if err := e.pool.QueryRow(e.ctx, `SELECT target_type, target_id, changes FROM audit_events WHERE event = $1
			ORDER BY created_at DESC, id DESC LIMIT 1`, string(kind)).Scan(&typ, &id, &changes); err != nil {
			t.Fatal(err)
		}
		if typ != "llm_price_override" {
			t.Fatalf("%s target type %s", kind, typ)
		}
		var c map[string]any
		if err := json.Unmarshal(changes, &c); err != nil {
			t.Fatal(err)
		}
		return id, c, n
	}
	keys := func(side any) map[string]bool {
		out := map[string]bool{}
		m, _ := side.(map[string]any)
		for k := range m {
			out[k] = true
		}
		return out
	}

	body := map[string]any{"provider": "openai", "model": "OpenAI/GPT-4o", "operation": "Responses", "kind": "discount", "discount_pct": 18, "note": "contract"}
	var o struct {
		ID        string `json:"id"`
		Model     string `json:"model"`
		Operation string `json:"operation"`
	}
	e.expect(http.StatusCreated, e.do(http.MethodPost, priceBase, e.admin, body, &o), "create")
	if o.Model != "gpt-4o" || o.Operation != "chat" {
		t.Fatalf("stored model %q operation %q, want gpt-4o and chat", o.Model, o.Operation)
	}
	// The same override spelled differently is the same key.
	e.expect(http.StatusConflict, e.do(http.MethodPost, priceBase, e.admin,
		map[string]any{"provider": "openai", "model": "gpt-4o", "operation": "chat", "kind": "discount", "discount_pct": 5}, nil), "same key")
	id, c, _ := last(audit.LLMPriceOverrideCreated)
	if id != o.ID || c["previous"] != nil || !keys(c["next"])["discount_pct"] || !keys(c["next"])["model"] {
		t.Fatalf("created event %s %v", id, c)
	}

	body["note"] = "renewed contract"
	e.expect(http.StatusOK, e.do(http.MethodPut, priceBase+"/"+o.ID, e.admin, body, nil), "update")
	id, c, n := last(audit.LLMPriceOverrideUpdated)
	if id != o.ID || n != 1 || len(keys(c["next"])) != 1 || !keys(c["next"])["note"] {
		t.Fatalf("updated event %s %v (%d events), want only note", id, c, n)
	}
	e.expect(http.StatusOK, e.do(http.MethodPut, priceBase+"/"+o.ID, e.admin, body, nil), "unchanged update")
	if _, _, n := last(audit.LLMPriceOverrideUpdated); n != 1 {
		t.Fatalf("an unchanged save wrote an event (%d)", n)
	}

	e.expect(http.StatusNoContent, e.do(http.MethodDelete, priceBase+"/"+o.ID, e.admin, nil, nil), "delete")
	id, c, _ = last(audit.LLMPriceOverrideDeleted)
	if id != o.ID || c["next"] != nil || !keys(c["previous"])["provider"] {
		t.Fatalf("deleted event %s %v", id, c)
	}
}
