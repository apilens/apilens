//go:build integration

package identity

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/controlplane/identity/twofactor"
)

// setupClaim reports whether the access token raw carries setup_2fa.
func setupClaim(t *testing.T, raw string) bool {
	t.Helper()
	parts := strings.Split(raw, ".")
	if len(parts) != 3 {
		t.Fatalf("not a JWT: %q", raw)
	}
	b, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var c struct {
		Setup bool `json:"setup_2fa"`
	}
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	return c.Setup
}

// requiringOrg adds user to a new organization and returns a function that
// turns its two-factor requirement on or off.
func (f *meFixture) requiringOrg(t *testing.T, user uuid.UUID, slug string) func(bool) {
	t.Helper()
	org := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO organizations (id, slug, name, require_two_factor) VALUES ($1, $2, 'Acme', true)`, org, slug); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`, org, user); err != nil {
		t.Fatal(err)
	}
	return func(on bool) {
		t.Helper()
		if _, err := f.pool.Exec(f.ctx, `UPDATE organizations SET require_two_factor = $2 WHERE id = $1`, org, on); err != nil {
			t.Fatal(err)
		}
	}
}

func (f *meFixture) newSession(t *testing.T, u db.User) session.Tokens {
	t.Helper()
	tok, err := f.sessions.Create(f.ctx, u, true, session.Meta{AMR: []string{token.AMREmail}})
	if err != nil {
		t.Fatal(err)
	}
	return tok
}

func TestOrgTwoFactorEnforcementIntegration(t *testing.T) {
	f := setupReauth(t, generousLimit, nil)
	u, _ := f.signIn(t, "ada@acme.dev")

	if tok := f.newSession(t, u); setupClaim(t, tok.AccessToken) {
		t.Fatal("no organization requires 2FA: the session must not be restricted")
	}
	policy := twofactor.NewPolicy(f.pool)
	if req, err := policy.RequiredByOrg(f.ctx, u.ID); err != nil || req {
		t.Fatalf("RequiredByOrg before joining = %v, %v", req, err)
	}
	require := f.requiringOrg(t, u.ID, "acme-2fa")
	if req, err := policy.RequiredByOrg(f.ctx, u.ID); err != nil || !req {
		t.Fatalf("RequiredByOrg in a requiring org = %v, %v", req, err)
	}

	// Without a second factor every token is restricted, refreshed ones too.
	tok := f.newSession(t, u)
	if !setupClaim(t, tok.AccessToken) {
		t.Fatal("sign-in without 2FA in a requiring org must be restricted")
	}
	refreshed, err := f.sessions.Refresh(f.ctx, tok.RefreshToken)
	if err != nil || !setupClaim(t, refreshed.AccessToken) {
		t.Fatalf("refresh before setup: restricted = %v, %v", setupClaim(t, refreshed.AccessToken), err)
	}

	// The restricted session can set up the authenticator app.
	auth := "Authorization: Bearer " + refreshed.AccessToken
	resp := f.api.Post(TwoFactorPrefix+"/enable", auth)
	if resp.Code != http.StatusOK {
		t.Fatalf("enable while restricted: %d %s", resp.Code, resp.Body)
	}
	var enrolled struct {
		Secret string `json:"secret"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &enrolled); err != nil {
		t.Fatal(err)
	}
	if resp := f.api.Post(TwoFactorPrefix+"/verify", auth, map[string]any{"code": code(t, enrolled.Secret)}); resp.Code != http.StatusOK {
		t.Fatalf("verify while restricted: %d %s", resp.Code, resp.Body)
	}
	// The next token lifts the restriction.
	after, err := f.sessions.Refresh(f.ctx, refreshed.RefreshToken)
	if err != nil || setupClaim(t, after.AccessToken) {
		t.Fatalf("refresh after setup: restricted = %v, %v", setupClaim(t, after.AccessToken), err)
	}
	auth = "Authorization: Bearer " + after.AccessToken

	// The app is the only factor: turning it off is refused, and stays on.
	resp = f.api.Post(TwoFactorPrefix+"/disable", auth, map[string]any{"code": code(t, enrolled.Secret)})
	expectProblem(t, "disable last factor", resp, http.StatusForbidden, CodeTwoFactorRequired)
	if row, err := f.q.GetTOTPForUser(f.ctx, u.ID); err != nil || row.ConfirmedAt == nil {
		t.Fatalf("2FA must stay on: %+v %v", row, err)
	}

	// With a passkey as well, the app can go; then the passkey is the last
	// factor and cannot.
	pk := f.register(t, auth, uuid.New(), "MacBook")
	if resp := f.api.Post(TwoFactorPrefix+"/disable", auth, map[string]any{"code": code(t, enrolled.Secret)}); resp.Code != http.StatusNoContent {
		t.Fatalf("disable with a passkey left: %d %s", resp.Code, resp.Body)
	}
	resp = f.api.Delete(MyPasskeysPath+"/"+pk.ID, auth)
	expectProblem(t, "remove last passkey", resp, http.StatusForbidden, CodeTwoFactorRequired)
	if got := f.listPasskeys(t, auth); len(got) != 1 {
		t.Fatalf("passkeys = %v", got)
	}

	// Once the organization stops requiring it, the last factor can go and
	// sessions are no longer restricted.
	require(false)
	if resp := f.api.Delete(MyPasskeysPath+"/"+pk.ID, auth); resp.Code != http.StatusNoContent {
		t.Fatalf("remove after the requirement is off: %d %s", resp.Code, resp.Body)
	}
	if tok := f.newSession(t, u); setupClaim(t, tok.AccessToken) {
		t.Fatal("requirement off: the session must not be restricted")
	}
}
