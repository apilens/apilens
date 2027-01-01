package authz_test

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/emailchange"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/authn"
)

// calls counts what reached the identity collaborators.
type calls struct{ n int }

func (c *calls) Start(context.Context, uuid.UUID, string) (emailchange.Pending, error) {
	c.n++
	return emailchange.Pending{Email: "new@example.com", ExpiresAt: time.Now().Add(time.Minute)}, nil
}

func (c *calls) Confirm(context.Context, uuid.UUID, uuid.UUID, string) (db.User, error) {
	return db.User{}, emailchange.ErrNotFound
}

func (c *calls) PendingEmail(context.Context, uuid.UUID) (string, error) { return "", nil }

// TestIdentityRecentAuth: starting an email change needs a recent sign-in,
// as wired in the identity role, so a stolen session cannot move the account
// (#1278 M1).
func TestIdentityRecentAuth(t *testing.T) {
	principals := map[string]authn.Principal{
		"fresh": {Kind: authn.KindUser, UserID: uuid.New(), AuthTime: time.Now().Add(-time.Minute)},
		"stale": {Kind: authn.KindUser, UserID: uuid.New(), AuthTime: time.Now().Add(-11 * time.Minute)},
	}
	_, api := humatest.New(t)
	api.UseMiddleware(func(ctx huma.Context, next func(huma.Context)) {
		if p, ok := principals[ctx.Header(principalHeader)]; ok {
			ctx = huma.WithContext(ctx, authn.WithPrincipal(ctx.Context(), p))
		}
		next(ctx)
	})
	c := &calls{}
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	recent := authz.RequireRecentAuth(api, 10*time.Minute)
	identity.NewEmailChange(c, logger).WithRecentAuth(recent).Register(api)

	for _, r := range []struct {
		path string
		body map[string]any
	}{
		{identity.EmailChangePath, map[string]any{"new_email": "new@example.com"}},
	} {
		before := c.n
		resp := api.Post(r.path, principalHeader+": stale", r.body)
		if resp.Code != http.StatusForbidden || problemCode(t, resp) != "reauth_required" {
			t.Errorf("%s with a stale sign-in: %d %s, want 403 reauth_required", r.path, resp.Code, resp.Body)
		}
		if c.n != before {
			t.Errorf("%s: handler reached with a stale sign-in", r.path)
		}
		resp = api.Post(r.path, principalHeader+": fresh", r.body)
		if resp.Code == http.StatusForbidden || c.n != before+1 {
			t.Errorf("%s with a fresh sign-in: %d %s, want the handler reached", r.path, resp.Code, resp.Body)
		}
	}
}
