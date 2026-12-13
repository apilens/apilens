package identity

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/danielgtaylor/huma/v2/humatest"

	"github.com/apilens/apilens/internal/platform/config"
)

func TestProvidersEndpoint(t *testing.T) {
	_, api := humatest.New(t)
	RegisterProviders(api, config.IdentityConfig{}, nil)
	resp := api.Get(AuthPrefix + "/providers")
	if resp.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", resp.Code, resp.Body)
	}
	var got map[string]any
	if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	for k, want := range map[string]bool{"email": true, "passkeys": true, "sso": false, "google": false} {
		if got[k] != want {
			t.Errorf("%s = %v, want %v (body %s)", k, got[k], want, resp.Body)
		}
	}
	// GitHub is gone: the response must not carry a key a UI could switch a
	// button on with.
	for _, gone := range []string{"github"} {
		if _, ok := got[gone]; ok {
			t.Errorf("response still reports %q: %s", gone, resp.Body)
		}
	}
	if secret, ok := got["client_secret"]; ok {
		t.Errorf("response leaks client_secret: %v", secret)
	}
}

func TestProvidersOperationIsPublic(t *testing.T) {
	_, api := humatest.New(t)
	RegisterProviders(api, config.IdentityConfig{}, nil)
	op := api.OpenAPI().Paths[AuthPrefix+"/providers"].Get
	if op == nil {
		t.Fatal("GET /auth/providers not registered")
	}
	if len(op.Security) != 0 {
		t.Fatalf("security = %v, want none (public)", op.Security)
	}
}

type fakeSSOAvailability struct {
	any bool
	err error
}

func (f fakeSSOAvailability) AnySSOConnection(context.Context) (bool, error) { return f.any, f.err }

func TestProvidersSSOFollowsConnections(t *testing.T) {
	for _, tc := range []struct {
		name string
		sso  SSOAvailability
		want bool
	}{
		{"a connection exists", fakeSSOAvailability{any: true}, true},
		{"no connection", fakeSSOAvailability{}, false},
		{"lookup fails", fakeSSOAvailability{err: errors.New("db down")}, false},
		{"not wired", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, api := humatest.New(t)
			RegisterProviders(api, config.IdentityConfig{}, tc.sso)
			resp := api.Get(AuthPrefix + "/providers")
			if resp.Code != http.StatusOK {
				t.Fatalf("status = %d: %s", resp.Code, resp.Body)
			}
			var got AuthProviders
			if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if got.SSO != tc.want {
				t.Fatalf("sso = %v, want %v", got.SSO, tc.want)
			}
		})
	}
}

func TestProvidersGoogleFollowsConfig(t *testing.T) {
	for _, tc := range []struct {
		cfg  config.GoogleConfig
		want bool
	}{
		{config.GoogleConfig{}, false},
		{config.GoogleConfig{ClientID: "id", ClientSecret: "secret"}, true},
	} {
		_, api := humatest.New(t)
		RegisterProviders(api, config.IdentityConfig{Google: tc.cfg}, nil)
		var got map[string]any
		if err := json.Unmarshal(api.Get(AuthPrefix+"/providers").Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if got["google"] != tc.want {
			t.Errorf("%+v: google = %v, want %v", tc.cfg, got["google"], tc.want)
		}
	}
}
