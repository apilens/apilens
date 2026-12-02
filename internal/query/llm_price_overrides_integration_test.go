//go:build integration

package query_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	v1 "github.com/authzed/authzed-go/proto/authzed/api/v1"
	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"

	schema "github.com/apilens/apilens/authz"
	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
	"github.com/apilens/apilens/internal/query"
	"github.com/apilens/apilens/internal/testutil"
)

// TestPriceOverridesAPI drives the AI pricing operations against Postgres,
// ClickHouse and a real SpiceDB: project admins write, members and the read
// key read, strangers never learn the project exists, bodies are checked,
// and every priced read (the AI overview, the calls list, a call) reflects
// an override at once, from its effective day.
// priceEnv is the AI pricing operations against Postgres, ClickHouse and a
// real SpiceDB, every write audited in its transaction as in production:
// shop's org admin, a member and an outsider, and do, which sends a request
// as a user (uuid.Nil: shop's read key) and decodes a 2xx answer.
type priceEnv struct {
	ctx                     context.Context
	pool                    *pgxpool.Pool
	conn                    driver.Conn
	seed                    bootstrap.Result
	admin, member, outsider uuid.UUID
	do                      func(method, path string, user uuid.UUID, body any, out any) int
	expect                  func(want, got int, what string)
}

func newPriceEnv(t *testing.T) priceEnv { t.Helper(); return newPriceEnvWith(t, true) }

// newPriceEnvWith is priceEnv, with audit off when audited is false (writes
// then run in their own transaction on the alerts pool).
func newPriceEnvWith(t *testing.T, audited bool) priceEnv {
	t.Helper()
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	sdb, err := spicedb.Connect(testutil.SpiceDB(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sdb.Close() })
	if err := spicedb.ApplySchema(ctx, sdb, schema.Schema, logger); err != nil {
		t.Fatal(err)
	}
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "storefront", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	admin, member, outsider := uuid.New(), uuid.New(), uuid.New()
	for i, u := range []uuid.UUID{admin, member, outsider} {
		email := []string{"admin@example.com", "member@example.com", "outsider@example.com"}[i]
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES ($1, $2)`, u, email); err != nil {
			t.Fatal(err)
		}
	}
	client := authz.New(sdb, nil, authz.Options{}, logger, nil)
	if _, err := client.WriteRelationships(ctx, seed.OrgID.String(), []*v1.RelationshipUpdate{
		touch("project", seed.ProjectID.String(), "org", "organization", seed.OrgID.String()),
		orgRoleDefault(seed.ProjectID.String(), "default_editor", seed.OrgID.String(), "member"),
		orgRoleDefault(seed.ProjectID.String(), "default_viewer", seed.OrgID.String(), "viewer"),
		touch("organization", seed.OrgID.String(), "admin", "user", admin.String()),
		touch("organization", seed.OrgID.String(), "member", "user", member.String()),
	}); err != nil {
		t.Fatal(err)
	}

	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	api := srv.API()
	api.UseMiddleware(func(hctx huma.Context, next func(huma.Context)) {
		if id := hctx.Header("X-Test-User"); id != "" {
			hctx = huma.WithContext(hctx, authn.WithPrincipal(hctx.Context(), authn.Principal{Kind: authn.KindUser, UserID: uuid.MustParse(id)}))
		}
		next(hctx)
	})
	q := db.New(pool)
	verifier := apikeys.NewVerifier(q, apikeys.Options{Size: 100, TTL: time.Minute, NegativeTTL: time.Minute}, logger, nil)
	guard := authz.NewGuard(client, authz.NewPGResolver(pool), authz.GuardOptions{}, logger)
	api.UseMiddleware(query.AuthMiddleware(api, verifier, guard))
	svc := query.NewService(conn, q)
	if audited {
		svc.WithAudit(pool, audit.New(pool))
	} else {
		svc.WithAlerts(pool, nil, nil)
	}
	query.Register(api, svc, guard)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)

	do := func(method, path string, user uuid.UUID, body any, out any) int {
		t.Helper()
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, _ := http.NewRequestWithContext(ctx, method, ts.URL+path, rd)
		if user != uuid.Nil {
			req.Header.Set("X-Test-User", user.String())
		} else {
			req.Header.Set("Authorization", "Bearer "+seed.ReadKey)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		raw, _ := io.ReadAll(resp.Body)
		if out != nil && resp.StatusCode/100 == 2 {
			if err := json.Unmarshal(raw, out); err != nil {
				t.Fatal(err)
			}
		}
		return resp.StatusCode
	}
	expect := func(want, got int, what string) {
		t.Helper()
		if got != want {
			t.Fatalf("%s: status %d, want %d", what, got, want)
		}
	}

	return priceEnv{ctx: ctx, pool: pool, conn: conn, seed: seed, admin: admin, member: member, outsider: outsider, do: do, expect: expect}
}

func TestPriceOverridesAPI(t *testing.T) {
	e := newPriceEnv(t)
	ctx, conn, seed, admin, member, outsider, do, expect := e.ctx, e.conn, e.seed, e.admin, e.member, e.outsider, e.do, e.expect
	pool := e.pool
	_ = pool
	// Calls: two of gpt-4o-mini (list price) and one of a self-hosted model (unpriced).
	now := time.Now().UTC().Truncate(time.Millisecond)
	at := now.Add(-10 * time.Minute)
	rows := []pipeline.LlmCallRow{}
	for i := range 2 {
		rows = append(rows, pipeline.LlmCallRow{ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
			Timestamp: at.Add(time.Duration(i) * time.Second), TraceID: "aaaa0000000000000000000000000001", SpanID: uuid.NewString()[:16],
			Attribution: "request", Method: "POST", Path: "/chat", ConsumerID: "acme", Provider: "openai", RequestModel: "gpt-4o-mini",
			Operation: "chat", InputTokens: 1_000_000, Status: "ok", Attempt: 1, CaptureLayer: "L1"})
	}
	rows = append(rows, pipeline.LlmCallRow{ProjectID: seed.ProjectID, AppID: seed.AppID, Environment: "production",
		Timestamp: at, TraceID: "aaaa0000000000000000000000000002", SpanID: "00000000000000f1", Attribution: "request",
		Method: "POST", Path: "/classify", ConsumerID: "acme", Provider: "selfhosted", RequestModel: "acme-7b",
		Operation: "chat", InputTokens: 2_000_000, OutputTokens: 1_000_000, Status: "ok", Attempt: 1, CaptureLayer: "L1"})
	if err := pipeline.ClickHouseInserters(conn).LlmCalls(ctx, rows); err != nil {
		t.Fatal(err)
	}
	cat, err := llmprice.Default()
	if err != nil {
		t.Fatal(err)
	}
	mini, _, ok := (&llmprice.Pricer{Catalog: cat}).Price(llmprice.Call{Provider: "openai", RequestModel: "gpt-4o-mini", Operation: "chat",
		Usage: llmprice.Usage{Input: 1_000_000}})
	if !ok {
		t.Fatal("gpt-4o-mini has no list price")
	}

	type spend struct {
		Calls         uint64 `json:"calls"`
		CostNUSD      uint64 `json:"cost_nusd"`
		UnpricedCalls uint64 `json:"unpriced_calls"`
	}
	type overview struct {
		Totals   spend `json:"totals"`
		Unpriced []struct {
			Model string `json:"model"`
		} `json:"unpriced"`
		Endpoints []struct {
			Path string `json:"path"`
			spend
		} `json:"endpoints"`
	}
	type callsOut struct {
		Calls []struct {
			ID         string  `json:"id"`
			Provider   string  `json:"provider"`
			CostNUSD   *uint64 `json:"cost_nusd"`
			CostSource string  `json:"cost_source"`
		} `json:"calls"`
	}
	read := func(what string) (overview, callsOut) {
		t.Helper()
		var ov overview
		var cs callsOut
		expect(http.StatusOK, do(http.MethodGet, "/api/v1/ai/overview?range=1h", uuid.Nil, nil, &ov), what+" overview")
		expect(http.StatusOK, do(http.MethodGet, "/api/v1/ai/calls?range=1h", uuid.Nil, nil, &cs), what+" calls")
		return ov, cs
	}
	ov, _ := read("before")
	if ov.Totals.Calls != 3 || ov.Totals.CostNUSD != 2*mini || ov.Totals.UnpricedCalls != 1 || len(ov.Unpriced) != 1 || ov.Unpriced[0].Model != "acme-7b" {
		t.Fatalf("before overrides: %+v", ov)
	}

	const base = "/api/v1/projects/shop/ai/price-overrides"
	price := map[string]any{"provider": "SelfHosted", "model": "Acme-7B", "kind": "price", "rates": map[string]any{"input": 0.5, "output": 1}, "note": "GPU estimate"}
	expect(http.StatusForbidden, do(http.MethodPost, base, member, price, nil), "member creates override")
	expect(http.StatusNotFound, do(http.MethodPost, base, outsider, price, nil), "outsider creates override")
	expect(http.StatusUnauthorized, do(http.MethodPost, base, uuid.Nil, price, nil), "read key creates override")
	for name, bad := range map[string]map[string]any{
		"price without model":    {"provider": "x", "kind": "price", "rates": map[string]any{"input": 1}},
		"price without rates":    {"provider": "x", "model": "m", "kind": "price"},
		"price with no rate":     {"provider": "x", "model": "m", "kind": "price", "rates": map[string]any{}},
		"negative rate":          {"provider": "x", "model": "m", "kind": "price", "rates": map[string]any{"input": -1}},
		"discount over 100":      {"provider": "x", "kind": "discount", "discount_pct": 101},
		"discount of 0":          {"provider": "x", "kind": "discount", "discount_pct": 0},
		"discount with rates":    {"provider": "x", "kind": "discount", "discount_pct": 10, "rates": map[string]any{"input": 1}},
		"bad effective_from":     {"provider": "x", "kind": "discount", "discount_pct": 10, "effective_from": "2026-13-01"},
		"bad unit kind":          {"provider": "x", "model": "m", "kind": "price", "rates": map[string]any{"units": map[string]any{"Bad Kind": 1}}},
		"unknown kind":           {"provider": "x", "kind": "free"},
		"provider of only space": {"provider": " ", "kind": "discount", "discount_pct": 10},
	} {
		if code := do(http.MethodPost, base, admin, bad, nil); code != http.StatusUnprocessableEntity {
			t.Errorf("%s: status %d, want 422", name, code)
		}
	}
	var created query.LLMPriceOverride
	expect(http.StatusCreated, do(http.MethodPost, base, admin, price, &created), "admin creates price")
	if created.Provider != "selfhosted" || created.Model != "acme-7b" || created.Kind != "price" || created.EffectiveFrom != nil ||
		created.Rates == nil || *created.Rates.Input != 0.5 || created.DiscountPct != nil || created.Note != "GPU estimate" {
		t.Fatalf("created = %+v", created)
	}
	expect(http.StatusConflict, do(http.MethodPost, base, admin, price, nil), "same override twice")

	// A discount from tomorrow does not apply yet; one from yesterday does.
	tomorrow := now.Add(24 * time.Hour).Format(time.DateOnly)
	var discount query.LLMPriceOverride
	expect(http.StatusCreated, do(http.MethodPost, base, admin,
		map[string]any{"provider": "openai", "kind": "discount", "discount_pct": 50, "effective_from": tomorrow}, &discount), "admin creates discount")

	var list struct {
		Overrides []query.LLMPriceOverride `json:"overrides"`
	}
	for _, u := range []uuid.UUID{member, uuid.Nil} {
		expect(http.StatusOK, do(http.MethodGet, base, u, nil, &list), "list overrides")
		if len(list.Overrides) != 2 || list.Overrides[0].Provider != "openai" || list.Overrides[1].Provider != "selfhosted" {
			t.Fatalf("list = %+v", list.Overrides)
		}
	}
	expect(http.StatusNotFound, do(http.MethodGet, base, outsider, nil, nil), "outsider lists")

	// 2M in at $0.50 + 1M out at $1 = $2 for the self-hosted call; the discount is not in effect yet.
	ov, cs := read("price override")
	if ov.Totals.CostNUSD != 2*mini+2_000_000_000 || ov.Totals.UnpricedCalls != 0 || len(ov.Unpriced) != 0 {
		t.Fatalf("with price override: %+v", ov)
	}
	sources := map[string]string{}
	for _, c := range cs.Calls {
		sources[c.Provider] = c.CostSource
	}
	if sources["selfhosted"] != "override" || sources["openai"] != "catalog" {
		t.Fatalf("cost sources = %v", sources)
	}

	yesterday := now.Add(-24 * time.Hour).Format(time.DateOnly)
	upd := map[string]any{"provider": "openai", "kind": "discount", "discount_pct": 50, "effective_from": yesterday}
	expect(http.StatusForbidden, do(http.MethodPut, base+"/"+discount.ID, member, upd, nil), "member updates")
	expect(http.StatusOK, do(http.MethodPut, base+"/"+discount.ID, admin, upd, &discount), "admin updates")
	if discount.EffectiveFrom == nil || *discount.EffectiveFrom != yesterday {
		t.Fatalf("updated = %+v", discount)
	}
	expect(http.StatusNotFound, do(http.MethodPut, base+"/"+uuid.NewString(), admin, upd, nil), "update unknown")
	ov, cs = read("discount")
	if want := llmprice.Discount(mini, 50)*2 + 2_000_000_000; ov.Totals.CostNUSD != want {
		t.Fatalf("with discount: cost %d, want %d", ov.Totals.CostNUSD, want)
	}
	for _, c := range cs.Calls {
		if c.CostSource != "override" {
			t.Fatalf("call %s source %s", c.Provider, c.CostSource)
		}
	}
	var one struct {
		Call struct {
			CostSource string `json:"cost_source"`
		} `json:"call"`
	}
	expect(http.StatusOK, do(http.MethodGet, "/api/v1/ai/calls/"+cs.Calls[0].ID, uuid.Nil, nil, &one), "call detail")
	if one.Call.CostSource != "override" {
		t.Fatalf("call detail source = %s", one.Call.CostSource)
	}

	// The catalog search.
	var found struct {
		Matches int `json:"matches"`
		Models  []struct {
			Provider, Model string
		} `json:"models"`
	}
	expect(http.StatusOK, do(http.MethodGet, "/api/v1/projects/shop/ai/price-catalog?q=gpt-4o-mini&provider=openai&limit=3", member, nil, &found), "catalog search")
	if found.Matches == 0 || len(found.Models) == 0 || len(found.Models) > 3 || found.Models[0].Provider != "openai" {
		t.Fatalf("catalog search = %+v", found)
	}

	// Removing both: list prices again, and the self-hosted model unpriced.
	expect(http.StatusForbidden, do(http.MethodDelete, base+"/"+created.ID, member, nil, nil), "member deletes")
	expect(http.StatusNoContent, do(http.MethodDelete, base+"/"+created.ID, admin, nil, nil), "admin deletes price")
	expect(http.StatusNoContent, do(http.MethodDelete, base+"/"+discount.ID, admin, nil, nil), "admin deletes discount")
	expect(http.StatusNotFound, do(http.MethodDelete, base+"/"+discount.ID, admin, nil, nil), "delete twice")
	ov, _ = read("after")
	if ov.Totals.CostNUSD != 2*mini || ov.Totals.UnpricedCalls != 1 {
		t.Fatalf("after removing overrides: %+v", ov)
	}
}
