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
	"github.com/go-webauthn/webauthn/protocol"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/emailchange"
	"github.com/apilens/apilens/internal/controlplane/identity/passkey"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/authn"
)

// calls counts what reached the identity collaborators.
type calls struct{ n int }

func (c *calls) Options(context.Context, db.User) (string, *protocol.CredentialCreation, error) {
	c.n++
	return "ch", &protocol.CredentialCreation{}, nil
}

func (c *calls) Verify(context.Context, db.User, passkey.VerifyInput) (db.PasskeyCredential, error) {
	c.n++
	return db.PasskeyCredential{}, passkey.ErrVerification
}

func (c *calls) GetUserByID(_ context.Context, id uuid.UUID) (db.User, error) {
	return db.User{ID: id, Email: "ada@example.com"}, nil
}

func (c *calls) Start(context.Context, uuid.UUID, string) (emailchange.Pending, error) {
	c.n++
	return emailchange.Pending{Email: "new@example.com", ExpiresAt: time.Now().Add(time.Minute)}, nil
}

func (c *calls) Confirm(context.Context, uuid.UUID, uuid.UUID, string) (db.User, error) {
	return db.User{}, emailchange.ErrNotFound
}

func (c *calls) PendingEmail(context.Context, uuid.UUID) (string, error) { return "", nil }

// TestIdentityRecentAuth: adding a passkey and starting an email change need
// a recent sign-in, as wired in the identity role, so a stolen session cannot
// add a second factor or move the account (#1278 H2, M1).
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
	identity.NewPasskeys(identity.PasskeysDeps{Registrar: c, Users: c}, logger).WithRecentAuth(recent).Register(api)
	identity.NewEmailChange(c, logger).WithRecentAuth(recent).Register(api)

	for _, r := range []struct {
		path string
		body map[string]any
	}{
		{identity.PasskeyRegisterPrefix + "/options", map[string]any{}},
		{identity.PasskeyRegisterPrefix + "/verify", map[string]any{"challenge_id": "ch", "response": map[string]any{"id": "x"}}},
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
