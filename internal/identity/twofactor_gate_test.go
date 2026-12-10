package identity

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

func TestSetupAllowed(t *testing.T) {
	for path, want := range map[string]bool{
		AuthPrefix + "/2fa/enable":                true,
		AuthPrefix + "/passkeys/register/options": true,
		AuthPrefix + "/logout":                    true,
		server.APIPrefix + "/users/me":            true,
		server.APIPrefix + "/users/me/context":    true,
		server.APIPrefix + "/users/meta":          false,
		server.APIPrefix + "/orgs/{slug}":         false,
		server.APIPrefix + "/projects/{project}":  false,
		server.APIPrefix + "/authors":             false,
	} {
		if got := SetupAllowed(path); got != want {
			t.Errorf("SetupAllowed(%q) = %v, want %v", path, got, want)
		}
	}
}

func TestTwoFactorSetupGate(t *testing.T) {
	serve := func(p *authn.Principal) humatest.TestAPI {
		_, api := humatest.New(t)
		if p != nil {
			api.UseMiddleware(func(ctx huma.Context, next func(huma.Context)) {
				next(huma.WithContext(ctx, authn.WithPrincipal(ctx.Context(), *p)))
			})
		}
		api.UseMiddleware(TwoFactorSetupGate(api))
		ok := func(context.Context, *struct{}) (*struct{}, error) { return nil, nil }
		for _, path := range []string{server.APIPrefix + "/orgs/{slug}", TwoFactorPrefix + "/status", server.APIPrefix + "/users/me/context"} {
			huma.Register(api, huma.Operation{OperationID: path, Method: http.MethodGet, Path: path, DefaultStatus: http.StatusNoContent}, ok)
		}
		return api
	}
	restricted := &authn.Principal{Kind: authn.KindUser, UserID: uuid.New(), SessionID: uuid.New(), SetupTwoFactor: true}

	api := serve(restricted)
	r := api.Get(server.APIPrefix + "/orgs/acme")
	if r.Code != http.StatusForbidden {
		t.Fatalf("org endpoint: %d %s", r.Code, r.Body)
	}
	var p Problem
	if err := json.Unmarshal(r.Body.Bytes(), &p); err != nil || p.Code != CodeTwoFactorRequired {
		t.Fatalf("problem = %s (%v)", r.Body, err)
	}
	for _, path := range []string{TwoFactorPrefix + "/status", server.APIPrefix + "/users/me/context"} {
		if r := api.Get(path); r.Code != http.StatusNoContent {
			t.Errorf("%s: %d %s", path, r.Code, r.Body)
		}
	}
	// Unrestricted sessions and anonymous calls pass.
	for _, p := range []*authn.Principal{nil, {Kind: authn.KindUser, UserID: uuid.New(), SessionID: uuid.New()}} {
		if r := serve(p).Get(server.APIPrefix + "/orgs/acme"); r.Code != http.StatusNoContent {
			t.Errorf("principal %+v: %d %s", p, r.Code, r.Body)
		}
	}
}
