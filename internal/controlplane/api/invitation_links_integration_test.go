//go:build integration

package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	identitydb "github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/orgs"
	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/testutil"
)

const acceptSuffix = "/accept"

func invitationLinkPath(token string) string {
	return strings.Replace(InvitationLinkPath, "{token}", token, 1)
}

// setupInvitationLinks serves the organization, invitation and invitation
// link endpoints over real Postgres; lookups are limited to perIP.
func setupInvitationLinks(t *testing.T, perIP ratelimit.Rate) (*orgsFixture, *orgs.InvitationService) {
	t.Helper()
	f := setupInvitations(t)
	client, err := cache.Connect(context.Background(), testutil.Valkey(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	limiter, err := ratelimit.New(client, testutil.Logger(t), nil)
	if err != nil {
		t.Fatal(err)
	}
	// Accepting emails the inviter (invitation_accepted).
	svc := orgs.NewInvitations(f.pool, audit.New(f.pool), f.emailJobs(t))
	NewInvitationLinks(svc, limiter, perIP, testutil.Logger(t)).Register(f.api)
	return f, svc
}

// inviteToken invites addr to slug as inviter and returns the emailed token.
func (f *orgsFixture) inviteToken(t *testing.T, inviter uuid.UUID, slug, addr, role string) string {
	t.Helper()
	resp := f.api.Post(orgPath(InvitationsPath, slug), as(inviter), invite(addr, role))
	if resp.Code != http.StatusOK {
		t.Fatalf("invite %s: %d %s", addr, resp.Code, resp.Body)
	}
	mails := f.invitationEmails(t)
	token, _ := mails[len(mails)-1].Data["token"].(string)
	if token == "" {
		t.Fatalf("no token emailed: %+v", mails)
	}
	return token
}

func (f *orgsFixture) problemCode(t *testing.T, path string, user uuid.UUID, post bool, status int, code string) {
	t.Helper()
	var args []any
	if user != uuid.Nil {
		args = append(args, as(user))
	}
	var resp *httptest.ResponseRecorder
	if post {
		resp = f.api.Post(path, append(args, map[string]any{})...)
	} else {
		resp = f.api.Get(path, args...)
	}
	if p := decode[problem](t, resp); resp.Code != status || p.Code != code {
		t.Fatalf("%s: %d %s, want %d %s", path, resp.Code, resp.Body, status, code)
	}
}

func TestLookupInvitation(t *testing.T) {
	f, _ := setupInvitationLinks(t, ratelimit.Rate{})
	owner := f.namedUser(t, "li-owner@example.com", "Ada Lovelace")
	f.mustCreate(t, owner, "Acme", "acme")
	token := f.inviteToken(t, owner, "acme", "Bob.Smith@example.com", "admin")

	// Public: no session needed.
	resp := f.api.Get(invitationLinkPath(token))
	if resp.Code != http.StatusOK {
		t.Fatalf("lookup: %d %s", resp.Code, resp.Body)
	}
	got := decode[InvitationPreview](t, resp)
	if got.Org.Name != "Acme" || got.Org.Slug != "acme" || got.InviterName != "Ada Lovelace" || got.EmailMasked != "B***@example.com" ||
		got.Role != "admin" || time.Until(got.ExpiresAt) < orgs.InvitationTTL-time.Minute || got.Viewer != "" {
		t.Fatalf("preview = %+v", got)
	}
	// With a session, the page learns whether it is for that user.
	bob := f.user(t, "bob.smith@example.com")
	other := f.user(t, "li-other@example.com")
	for user, want := range map[uuid.UUID]string{bob: "invitee", other: "other"} {
		if got := decode[InvitationPreview](t, f.api.Get(invitationLinkPath(token), as(user))); got.Viewer != want {
			t.Fatalf("viewer = %q, want %q", got.Viewer, want)
		}
	}
	f.exec(t, `UPDATE users SET email_verified_at = NULL WHERE id = $1`, bob)
	if got := decode[InvitationPreview](t, f.api.Get(invitationLinkPath(token), as(bob))); got.Viewer != "unverified" {
		t.Fatalf("viewer = %q, want unverified", got.Viewer)
	}

	// A cut-short link is malformed; a well-formed but unknown one invalid.
	f.problemCode(t, invitationLinkPath(token[:20]), uuid.Nil, false, http.StatusBadRequest, "invite_malformed")
	f.problemCode(t, invitationLinkPath(unknownToken), uuid.Nil, false, http.StatusUnauthorized, "invalid_token")

	// Expired.
	f.exec(t, `UPDATE invitations SET created_at = now() - interval '9 days', expires_at = now() - interval '1 day' WHERE email = 'Bob.Smith@example.com'`)
	if p := f.gone(t, invitationLinkPath(token), uuid.Nil, "invite_expired"); p.Invitation.InviterEmail != "li-owner@example.com" {
		t.Fatalf("expired = %+v", p.Invitation)
	}

	// Revoked.
	revoked := f.inviteToken(t, owner, "acme", "carol@example.com", "member")
	f.exec(t, `UPDATE invitations SET revoked_at = now() WHERE email = 'carol@example.com'`)
	if p := f.gone(t, invitationLinkPath(revoked), uuid.Nil, "invite_revoked"); p.Invitation.OrgName != "Acme" || p.Invitation.InviterName != "Ada Lovelace" {
		t.Fatalf("revoked = %+v", p.Invitation)
	}

	// Replaced by inviting the address again.
	first := f.inviteToken(t, owner, "acme", "erin@example.com", "member")
	f.inviteToken(t, owner, "acme", "erin@example.com", "admin")
	if p := f.gone(t, invitationLinkPath(first), uuid.Nil, "invite_replaced"); p.Invitation.ExpiresAt == nil || p.Invitation.EmailMasked != "e***@example.com" {
		t.Fatalf("replaced = %+v", p.Invitation)
	}

	// Replaced by a resend, which rotated the link.
	old := f.inviteToken(t, owner, "acme", "fay@example.com", "member")
	f.exec(t, `UPDATE invitations SET created_at = now() - interval '1 hour' WHERE email = 'fay@example.com'`)
	var id string
	if err := f.pool.QueryRow(f.ctx, `SELECT id::text FROM invitations WHERE email = 'fay@example.com'`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if resp := f.api.Post(invitationPath("acme", id, "/resend"), as(owner), map[string]any{}); resp.Code != http.StatusOK {
		t.Fatalf("resend: %d %s", resp.Code, resp.Body)
	}
	f.gone(t, invitationLinkPath(old), uuid.Nil, "invite_replaced")

	// A deleted organization's invitation says so.
	gone := f.inviteToken(t, owner, "acme", "dan@example.com", "member")
	f.exec(t, `UPDATE organizations SET deleted_at = now() WHERE slug = 'acme'`)
	if p := f.gone(t, invitationLinkPath(gone), uuid.Nil, "org_deleted"); p.Invitation.OrgName != "Acme" {
		t.Fatalf("org deleted = %+v", p.Invitation)
	}
}

// unknownToken is well formed but was never issued.
var unknownToken = strings.Repeat("A", 43)

// goneBody is the problem of an invitation link that no longer works.
type goneBody struct {
	Code       string `json:"code"`
	Invitation struct {
		OrgName       string     `json:"org_name"`
		InviterName   string     `json:"inviter_name"`
		EmailMasked   string     `json:"email_masked"`
		At            time.Time  `json:"at"`
		AcceptedByYou bool       `json:"accepted_by_you"`
		Role          string     `json:"role"`
		ExpiresAt     *time.Time `json:"expires_at"`
		InviterEmail  string     `json:"inviter_email"`
		Projects      []struct {
			Name string `json:"name"`
			Role string `json:"role"`
		} `json:"projects"`
	} `json:"invitation"`
}

// gone looks path up as user (uuid.Nil: signed out) and wants a 410 with code.
func (f *orgsFixture) gone(t *testing.T, path string, user uuid.UUID, code string) goneBody {
	t.Helper()
	var args []any
	if user != uuid.Nil {
		args = append(args, as(user))
	}
	resp := f.api.Get(path, args...)
	p := decode[goneBody](t, resp)
	if resp.Code != http.StatusGone || p.Code != code {
		t.Fatalf("%s: %d %s, want 410 %s", path, resp.Code, resp.Body, code)
	}
	return p
}

func TestLookupAcceptedInvitation(t *testing.T) {
	f, _ := setupInvitationLinks(t, ratelimit.Rate{})
	owner := f.namedUser(t, "la-owner@example.com", "Ada Lovelace")
	f.mustCreate(t, owner, "Acme", "acme")
	invitee := f.user(t, "la-bob@example.com")
	other := f.user(t, "la-other@example.com")
	token := f.inviteToken(t, owner, "acme", "la-bob@example.com", "member")
	if resp := f.api.Post(invitationLinkPath(token)+acceptSuffix, as(invitee), map[string]any{}); resp.Code != http.StatusOK {
		t.Fatalf("accept: %d %s", resp.Code, resp.Body)
	}

	// Back on the used link, the invitee is recognised with their role.
	p := f.gone(t, invitationLinkPath(token), invitee, "invite_accepted")
	if !p.Invitation.AcceptedByYou || p.Invitation.Role != "member" || time.Since(p.Invitation.At) > time.Minute {
		t.Fatalf("accepted by you = %+v", p.Invitation)
	}
	// Anyone else, or nobody, just learns it was used.
	for _, viewer := range []uuid.UUID{uuid.Nil, other} {
		if p := f.gone(t, invitationLinkPath(token), viewer, "invite_accepted"); p.Invitation.AcceptedByYou || p.Invitation.Role != "" {
			t.Fatalf("accepted, viewer %v = %+v", viewer, p.Invitation)
		}
	}
	// Once they left, it is no longer theirs to open.
	f.exec(t, `DELETE FROM memberships WHERE user_id = $1`, invitee)
	if p := f.gone(t, invitationLinkPath(token), invitee, "invite_accepted"); p.Invitation.AcceptedByYou {
		t.Fatalf("accepted after leaving = %+v", p.Invitation)
	}
}

func TestLookupInvitationRateLimited(t *testing.T) {
	f, _ := setupInvitationLinks(t, ratelimit.Rate{Limit: 2, Window: time.Minute})
	for i := range 2 {
		if resp := f.api.Get(invitationLinkPath(unknownToken)); resp.Code != http.StatusUnauthorized {
			t.Fatalf("lookup %d: %d %s", i, resp.Code, resp.Body)
		}
	}
	resp := f.api.Get(invitationLinkPath(unknownToken))
	if resp.Code != http.StatusTooManyRequests || resp.Header().Get("Retry-After") == "" {
		t.Fatalf("over limit: %d %v %s", resp.Code, resp.Header(), resp.Body)
	}
}

func TestAcceptInvitation(t *testing.T) {
	f, _ := setupInvitationLinks(t, ratelimit.Rate{})
	owner := f.user(t, "ai-owner@example.com")
	invitee := f.user(t, "ai-bob@example.com")
	other := f.user(t, "ai-carol@example.com")
	org := f.mustCreate(t, owner, "Acme", "acme")
	token := f.inviteToken(t, owner, "acme", "AI-Bob@Example.com", "viewer")
	accept := invitationLinkPath(token) + acceptSuffix

	f.problemCode(t, accept, uuid.Nil, true, http.StatusUnauthorized, "unauthenticated")
	f.problemCode(t, invitationLinkPath(unknownToken)+acceptSuffix, invitee, true, http.StatusUnauthorized, "invalid_token")
	f.problemCode(t, invitationLinkPath("nope")+acceptSuffix, invitee, true, http.StatusBadRequest, "invite_malformed")
	// Someone else cannot use the link.
	f.problemCode(t, accept, other, true, http.StatusForbidden, "invite_email_mismatch")
	if f.role(t, "acme", other) != "" {
		t.Fatal("mismatched user joined")
	}
	// Before accepting, the invitee cannot see the organization.
	if resp := f.api.Get(orgPath(OrgPath, "acme"), as(invitee)); resp.Code == http.StatusOK {
		t.Fatalf("org before accept: %d", resp.Code)
	}

	resp := f.api.Post(accept, as(invitee), map[string]any{})
	if resp.Code != http.StatusOK {
		t.Fatalf("accept: %d %s", resp.Code, resp.Body)
	}
	got := decode[AcceptedInvitation](t, resp)
	if !got.Joined || got.AlreadyMember || got.Org.ID != org.ID || got.Org.Slug != "acme" || got.Org.Name != "Acme" || got.Org.Role != "viewer" {
		t.Fatalf("accepted = %+v", got)
	}
	if r := f.role(t, "acme", invitee); r != "viewer" {
		t.Fatalf("role = %q", r)
	}
	if n := f.count(t, `SELECT count(*) FROM memberships WHERE user_id = $1 AND invited_by = $2`, invitee, owner); n != 1 {
		t.Fatal("membership does not record the inviter")
	}
	if n := f.count(t, `SELECT count(*) FROM invitations WHERE email = 'ai-bob@example.com' AND accepted_at IS NOT NULL`); n != 1 {
		t.Fatal("invitation not marked accepted")
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'membership.upserted' AND payload->>'user_id' = $1 AND payload->>'role' = 'viewer' AND aggregate_id = $2`, invitee.String(), org.ID); n != 1 {
		t.Fatalf("outbox rows = %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'invitation.accepted' AND user_id = $1 AND actor_user_id = $1 AND metadata->>'org_id' = $2 AND metadata->>'role' = 'viewer'`, invitee, org.ID); n != 1 {
		t.Fatalf("audit events = %d", n)
	}
	// The membership reached authorization through the outbox.
	if resp := f.api.Get(orgPath(OrgPath, "acme"), as(invitee)); resp.Code != http.StatusOK {
		t.Fatalf("org after accept: %d %s", resp.Code, resp.Body)
	}

	// Accepting twice is idempotent: same answer, nothing written again.
	resp = f.api.Post(accept, as(invitee), map[string]any{})
	if resp.Code != http.StatusOK {
		t.Fatalf("accept again: %d %s", resp.Code, resp.Body)
	}
	if again := decode[AcceptedInvitation](t, resp); again.Joined || again.AlreadyMember || again.Org.ID != org.ID || again.Org.Role != "viewer" {
		t.Fatalf("accepted again = %+v", again)
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'membership.upserted' AND payload->>'user_id' = $1`, invitee.String()); n != 1 {
		t.Fatalf("outbox rows after second accept = %d", n)
	}
	if n := f.count(t, `SELECT count(*) FROM audit_events WHERE event = 'invitation.accepted'`); n != 1 {
		t.Fatalf("audit events after second accept = %d", n)
	}
	// The inviter heard once that Bob joined.
	joined := f.emails(t, email.TemplateInvitationAccepted)
	if len(joined) != 1 || joined[0].To != "ai-owner@example.com" || joined[0].Data["email"] != "ai-bob@example.com" ||
		joined[0].Data["org"] != "Acme" || joined[0].Data["org_slug"] != "acme" || joined[0].Data["role"] != "viewer" {
		t.Fatalf("invitation accepted emails = %+v", joined)
	}
	// Others still cannot replay it, and the public page shows it as used.
	f.problemCode(t, accept, other, true, http.StatusForbidden, "invite_email_mismatch")
	f.problemCode(t, invitationLinkPath(token), uuid.Nil, false, http.StatusGone, "invite_accepted")

	// Once the member is removed, the used link does not let them back in.
	f.exec(t, `DELETE FROM memberships WHERE user_id = $1`, invitee)
	f.problemCode(t, accept, invitee, true, http.StatusGone, "invite_accepted")
}

func TestAcceptInvitationStates(t *testing.T) {
	f, _ := setupInvitationLinks(t, ratelimit.Rate{})
	owner := f.user(t, "as-owner@example.com")
	f.mustCreate(t, owner, "Acme", "acme")

	// Expired and revoked invitations cannot be accepted.
	expiredUser := f.user(t, "as-expired@example.com")
	expired := f.inviteToken(t, owner, "acme", "as-expired@example.com", "member")
	f.exec(t, `UPDATE invitations SET created_at = now() - interval '9 days', expires_at = now() - interval '1 day' WHERE email = 'as-expired@example.com'`)
	f.problemCode(t, invitationLinkPath(expired)+acceptSuffix, expiredUser, true, http.StatusGone, "invite_expired")

	revokedUser := f.user(t, "as-revoked@example.com")
	revoked := f.inviteToken(t, owner, "acme", "as-revoked@example.com", "member")
	f.exec(t, `UPDATE invitations SET revoked_at = now() WHERE email = 'as-revoked@example.com'`)
	f.problemCode(t, invitationLinkPath(revoked)+acceptSuffix, revokedUser, true, http.StatusGone, "invite_revoked")

	// An unverified email is told apart from another address.
	unverified, err := identitydb.New(f.pool).CreateUser(f.ctx, identitydb.CreateUserParams{ID: uuid.New(), Email: "as-unverified@example.com", Name: "Una"})
	if err != nil {
		t.Fatal(err)
	}
	pending := f.inviteToken(t, owner, "acme", "as-unverified@example.com", "member")
	f.problemCode(t, invitationLinkPath(pending)+acceptSuffix, unverified.ID, true, http.StatusForbidden, "invite_email_unverified")

	// A user who joined meanwhile keeps their role; the invitation is used.
	member := f.user(t, "as-member@example.com")
	token := f.inviteToken(t, owner, "acme", "as-member@example.com", "admin")
	f.join(t, "acme", member, "viewer")
	resp := f.api.Post(invitationLinkPath(token)+acceptSuffix, as(member), map[string]any{})
	if resp.Code != http.StatusOK {
		t.Fatalf("accept as member: %d %s", resp.Code, resp.Body)
	}
	if got := decode[AcceptedInvitation](t, resp); got.Joined || !got.AlreadyMember || got.Org.Role != "viewer" || got.InvitedRole != "admin" || got.MemberSince.IsZero() {
		t.Fatalf("accepted as member = %+v", got)
	}
	if f.role(t, "acme", member) != "viewer" {
		t.Fatal("role changed")
	}
	if n := f.count(t, `SELECT count(*) FROM invitations WHERE email = 'as-member@example.com' AND accepted_at IS NOT NULL`); n != 1 {
		t.Fatal("invitation not marked accepted")
	}
	if n := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'membership.upserted' AND payload->>'user_id' = $1 AND payload->>'role' = 'admin'`, member.String()); n != 0 {
		t.Fatal("membership upserted with the invited role")
	}
}

func TestAcceptInvitationConcurrently(t *testing.T) {
	f, svc := setupInvitationLinks(t, ratelimit.Rate{})
	owner := f.user(t, "ac-owner@example.com")
	invitee := f.user(t, "ac-bob@example.com")
	f.mustCreate(t, owner, "Acme", "acme")
	token := f.inviteToken(t, owner, "acme", "ac-bob@example.com", "member")

	const n = 5
	var wg sync.WaitGroup
	results := make([]orgs.AcceptedInvitation, n)
	errs := make([]error, n)
	for i := range n {
		wg.Go(func() { results[i], errs[i] = svc.Accept(f.ctx, invitee, token) })
	}
	wg.Wait()
	joined := 0
	for i := range n {
		if errs[i] != nil {
			t.Fatalf("accept %d: %v", i, errs[i])
		}
		if results[i].Org.Role != "member" {
			t.Fatalf("accept %d = %+v", i, results[i])
		}
		if results[i].Joined {
			joined++
		}
	}
	if joined != 1 {
		t.Fatalf("joined %d times", joined)
	}
	if c := f.count(t, `SELECT count(*) FROM outbox WHERE topic = 'membership.upserted' AND payload->>'user_id' = $1`, invitee.String()); c != 1 {
		t.Fatalf("outbox rows = %d", c)
	}
}

// An inviter who turned off team emails hears nothing when someone joins.
func TestAcceptInvitationTeamEmailsOff(t *testing.T) {
	f, _ := setupInvitationLinks(t, ratelimit.Rate{})
	owner := f.user(t, "te-owner@example.com")
	invitee := f.user(t, "te-dan@example.com")
	f.mustCreate(t, owner, "Acme", "acme-te")
	f.exec(t, `UPDATE users SET preferences = '{"team_emails": false}' WHERE id = $1`, owner)
	token := f.inviteToken(t, owner, "acme-te", "te-dan@example.com", "member")
	if resp := f.api.Post(invitationLinkPath(token)+acceptSuffix, as(invitee), map[string]any{}); resp.Code != http.StatusOK {
		t.Fatalf("accept: %d %s", resp.Code, resp.Body)
	}
	if joined := f.emails(t, email.TemplateInvitationAccepted); len(joined) != 0 {
		t.Fatalf("invitation accepted emails = %+v", joined)
	}
}
