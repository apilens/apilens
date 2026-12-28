//go:build integration

package api

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/account"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/emailauth"
	idkeys "github.com/apilens/apilens/internal/controlplane/identity/keys"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	identitydb "github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/controlplane/orgs"
	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/testutil"
)

type joinKeys []idkeys.Key

func (s joinKeys) Active() (idkeys.Key, bool) { return idkeys.Active(s) }
func (s joinKeys) All() []idkeys.Key          { return s }

// enforcedSSO enforces single sign-on for one domain.
type enforcedSSO string

func (d enforcedSSO) LookupOrgSSOForDomain(_ context.Context, domain string) (identitydb.LookupOrgSSOForDomainRow, error) {
	if domain != string(d) {
		return identitydb.LookupOrgSSOForDomainRow{}, pgx.ErrNoRows
	}
	return identitydb.LookupOrgSSOForDomainRow{Slug: "acme", Enforce: true}, nil
}

type joinBody struct {
	Session    *identity.SignInResponse `json:"session"`
	RetryAfter int                      `json:"retry_after"`
}

// setupInvitationJoin serves the invitation links with signing in from them,
// over real Postgres and Valkey, and an organization "acme" to invite to.
func setupInvitationJoin(t *testing.T) (*orgsFixture, uuid.UUID) {
	t.Helper()
	f := setupInvitations(t)
	logger := testutil.Logger(t)
	vk, err := cache.Connect(f.ctx, testutil.Valkey(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(vk.Close)
	limiter, err := ratelimit.New(vk, logger, nil)
	if err != nil {
		t.Fatal(err)
	}
	priv, err := rsa.GenerateKey(rand.Reader, idkeys.MinRSABits)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	k, err := idkeys.Unstored(priv, &now, nil)
	if err != nil {
		t.Fatal(err)
	}
	issuer, err := token.New(joinKeys{k}, token.Options{Issuer: "https://id.example.com", TTL: 15 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	sessions, err := session.New(f.pool, issuer, session.Options{RefreshTTL: 720 * time.Hour, RefreshTTLShort: 24 * time.Hour}, logger)
	if err != nil {
		t.Fatal(err)
	}
	codes := emailauth.New(emailauth.NewStore(f.pool), emailauth.Options{})
	jobs := f.emailJobs(t)
	start := identity.NewEmailStart(config.IdentityConfig{}, identity.EmailStartDeps{
		Tokens: codes, Users: identitydb.New(f.pool), Jobs: jobs, Audit: audit.New(f.pool),
		SSO: identity.NewSSOEnforcement(enforcedSSO("sso.example.com"), "https://id.example.com"),
	}, limiter, logger)
	verify := identity.NewEmailVerify(config.IdentityConfig{}, identity.EmailVerifyDeps{
		Codes: codes, Users: identity.NewPGSignInUsers(f.pool), Sessions: sessions,
		PreAuth: identity.NewValkeyPreAuthStore(vk), Audit: audit.New(f.pool),
	}, limiter, logger)
	NewInvitationLinks(orgs.NewInvitations(f.pool, audit.New(f.pool), jobs), limiter, ratelimit.Rate{}, logger).
		WithSignIn(identity.NewInvitedSignIn(start, verify, account.New(f.pool, orgs.NewOwnership(f.pool))), ratelimit.Rate{}).
		Register(f.api)
	owner := f.namedUser(t, "ij-owner@example.com", "Ada Lovelace")
	f.mustCreate(t, owner, "Acme", "acme")
	return f, owner
}

func (f *orgsFixture) step(t *testing.T, token string) string {
	t.Helper()
	resp := f.api.Get(invitationLinkPath(token))
	if resp.Code != http.StatusOK {
		t.Fatalf("lookup: %d %s", resp.Code, resp.Body)
	}
	return decode[InvitationPreview](t, resp).SignIn
}

func (f *orgsFixture) joinInvited(token string) *httptest.ResponseRecorder {
	return f.api.Post(invitationLinkPath(token)+"/join", map[string]any{"first_name": " Neel ", "last_name": "Bhatt", "remember": true})
}

// mustSendCode joins token, requires that a code was sent instead of a
// session, and returns the code.
func (f *orgsFixture) mustSendCode(t *testing.T, token string) string {
	t.Helper()
	before := len(f.emails(t, email.TemplateAuthCode))
	resp := f.joinInvited(token)
	if got := decode[joinBody](t, resp); resp.Code != http.StatusOK || got.Session != nil || got.RetryAfter <= 0 {
		t.Fatalf("join: %d %s, want a code sent", resp.Code, resp.Body)
	}
	mails := f.emails(t, email.TemplateAuthCode)
	if len(mails) != before+1 {
		t.Fatalf("codes emailed = %d, want %d", len(mails), before+1)
	}
	code, _ := mails[len(mails)-1].Data["code"].(string)
	return code
}

func (f *orgsFixture) verifyInvited(token, code string) *httptest.ResponseRecorder {
	return f.api.Post(invitationLinkPath(token)+"/verify", map[string]any{"code": code, "remember": true})
}

func (f *orgsFixture) agedInvite(t *testing.T, addr string, age time.Duration) {
	t.Helper()
	f.exec(t, `UPDATE invitations SET created_at = now() - make_interval(secs => $2) WHERE email = $1`, addr, age.Seconds())
}

func TestJoinFreshInvitationNeedsNoCode(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	tok := f.inviteToken(t, owner, "acme", "New.Person@example.com", "member")
	if got := f.step(t, tok); got != "join" {
		t.Fatalf("sign_in = %q, want join", got)
	}
	resp := f.joinInvited(tok)
	got := decode[joinBody](t, resp)
	if resp.Code != http.StatusOK || got.Session == nil || got.Session.AccessToken == "" {
		t.Fatalf("join: %d %s", resp.Code, resp.Body)
	}
	u := got.Session.User
	if u.Email != "new.person@example.com" || !u.EmailVerified || u.Name != "Neel Bhatt" {
		t.Fatalf("user = %+v", u)
	}
	if n := len(f.emails(t, email.TemplateAuthCode)); n != 0 {
		t.Fatalf("%d codes emailed, want none", n)
	}
	id, err := uuid.Parse(u.ID)
	if err != nil {
		t.Fatal(err)
	}
	if resp := f.api.Post(invitationLinkPath(tok)+acceptSuffix, as(id), map[string]any{}); resp.Code != http.StatusOK || f.role(t, "acme", id) != "member" {
		t.Fatalf("accept: %d %s", resp.Code, resp.Body)
	}
}

// The link signs in at most once: from then on the address has an account.
func TestJoinTwiceAsksForACode(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	tok := f.inviteToken(t, owner, "acme", "twice@example.com", "member")
	if got := decode[joinBody](t, f.joinInvited(tok)); got.Session == nil {
		t.Fatal("first join: no session")
	}
	f.mustSendCode(t, tok)
}

func TestJoinOlderInvitationSendsACode(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	tok := f.inviteToken(t, owner, "acme", "older@example.com", "member")
	f.agedInvite(t, "older@example.com", 16*time.Minute)
	if got := f.step(t, tok); got != "code" {
		t.Fatalf("sign_in = %q, want code", got)
	}
	code := f.mustSendCode(t, tok)
	if n := f.count(t, `SELECT count(*) FROM users WHERE email = 'older@example.com'`); n != 0 {
		t.Fatal("account created before the code was entered")
	}
	expectProblem(t, "wrong code", f.verifyInvited(tok, "000000x"), http.StatusBadRequest, "invalid_code")
	resp := f.verifyInvited(tok, code)
	got := decode[identity.SignInResponse](t, resp)
	if resp.Code != http.StatusOK || got.AccessToken == "" || got.User.Name != "Neel Bhatt" {
		t.Fatalf("verify: %d %s", resp.Code, resp.Body)
	}
}

// A resend proves the inbox afresh.
func TestJoinResentInvitationIsFresh(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	tok := f.inviteToken(t, owner, "acme", "resent@example.com", "member")
	f.agedInvite(t, "resent@example.com", 48*time.Hour)
	f.exec(t, `UPDATE invitations SET resent_at = now() WHERE email = 'resent@example.com'`)
	if got := f.step(t, tok); got != "join" {
		t.Fatalf("sign_in = %q, want join", got)
	}
}

// An account that exists always proves itself, however fresh the link, and an
// unverified one stays unverified until it has.
func TestJoinExistingAccountNeedsACode(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	for _, addr := range []string{"known@example.com", "unverified@example.com"} {
		id := f.namedUser(t, addr, "Grace Hopper")
		if addr == "unverified@example.com" {
			f.exec(t, `UPDATE users SET email_verified_at = NULL WHERE id = $1`, id)
		}
		tok := f.inviteToken(t, owner, "acme", addr, "member")
		if got := f.step(t, tok); got != "existing" {
			t.Fatalf("%s: sign_in = %q, want existing", addr, got)
		}
		code := f.mustSendCode(t, tok)
		if n := f.count(t, `SELECT count(*) FROM users WHERE id = $1 AND email_verified_at IS NULL`, id); (n == 1) != (addr == "unverified@example.com") {
			t.Fatalf("%s: verified by the link alone", addr)
		}
		got := decode[identity.SignInResponse](t, f.verifyInvited(tok, code))
		if got.User == nil || got.User.ID != id.String() || got.User.Name != "Grace Hopper" {
			t.Fatalf("%s: signed in as %+v", addr, got.User)
		}
	}
}

func TestJoinEnforcedSSO(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	tok := f.inviteToken(t, owner, "acme", "neel@sso.example.com", "member")
	p := decode[InvitationPreview](t, f.api.Get(invitationLinkPath(tok)))
	if p.SignIn != "sso" || p.SSOStartURL == "" {
		t.Fatalf("preview = %+v, want sso with a start URL", p)
	}
	expectProblem(t, "join", f.joinInvited(tok), http.StatusForbidden, "sso_required")
	expectProblem(t, "verify", f.verifyInvited(tok, "123456"), http.StatusForbidden, "sso_required")
	if n := f.count(t, `SELECT count(*) FROM users WHERE email = 'neel@sso.example.com'`); n != 0 {
		t.Fatal("account created past single sign-on")
	}
}

// An account waiting to be deleted is restored by the code, not replaced by a
// second one.
func TestJoinRestoresDeletedAccount(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	id := f.namedUser(t, "back@example.com", "Neel Bhatt")
	f.exec(t, `UPDATE users SET deleted_at = now(), delete_after = now() + interval '10 days' WHERE id = $1`, id)
	tok := f.inviteToken(t, owner, "acme", "back@example.com", "member")
	if got := f.step(t, tok); got != "restore" {
		t.Fatalf("sign_in = %q, want restore", got)
	}
	code := f.mustSendCode(t, tok)
	expectProblem(t, "wrong code", f.verifyInvited(tok, "000000x"), http.StatusBadRequest, "invalid_code")
	if n := f.count(t, `SELECT count(*) FROM users WHERE id = $1 AND deleted_at IS NOT NULL`, id); n != 1 {
		t.Fatal("restored without the code")
	}
	got := decode[identity.SignInResponse](t, f.verifyInvited(tok, code))
	if got.User == nil || got.User.ID != id.String() {
		t.Fatalf("signed in as %+v, want the restored account", got.User)
	}
}

func TestJoinUnusableInvitation(t *testing.T) {
	f, owner := setupInvitationJoin(t)
	tok := f.inviteToken(t, owner, "acme", "revoked@example.com", "member")
	f.exec(t, `UPDATE invitations SET revoked_at = now() WHERE email = 'revoked@example.com'`)
	expectProblem(t, "revoked", f.joinInvited(tok), http.StatusGone, "invite_revoked")
	expectProblem(t, "revoked verify", f.verifyInvited(tok, "123456"), http.StatusGone, "invite_revoked")
	expectProblem(t, "unknown", f.joinInvited(unknownToken), http.StatusUnauthorized, "invalid_token")
	if n := f.count(t, `SELECT count(*) FROM users WHERE email = 'revoked@example.com'`); n != 0 {
		t.Fatal("account created from a revoked invitation")
	}
}
