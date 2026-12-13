package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/orgs"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ratelimit"
)

type fakeInvitationLinks struct {
	err      error
	preview  orgs.InvitationPreview
	accepted orgs.AcceptedInvitation
	user     uuid.UUID
	viewer   uuid.UUID
	token    string
}

func (f *fakeInvitationLinks) Lookup(_ context.Context, token string, viewer uuid.UUID) (orgs.InvitationPreview, error) {
	f.token, f.viewer = token, viewer
	return f.preview, f.err
}

func (f *fakeInvitationLinks) Accept(_ context.Context, user uuid.UUID, token string) (orgs.AcceptedInvitation, error) {
	f.user, f.token = user, token
	return f.accepted, f.err
}

func newInvitationLinksAPI(t *testing.T, svc InvitationLinkService, user uuid.UUID) humatest.TestAPI {
	t.Helper()
	_, api := humatest.New(t)
	authn.AddSecurityScheme(api)
	api.UseMiddleware(func(ctx huma.Context, next func(huma.Context)) {
		if user != uuid.Nil {
			ctx = huma.WithContext(ctx, authn.WithPrincipal(ctx.Context(), authn.Principal{Kind: authn.KindUser, UserID: user}))
		}
		next(ctx)
	})
	NewInvitationLinks(svc, nil, ratelimit.Rate{}, slog.New(slog.NewTextHandler(io.Discard, nil))).Register(api)
	return api
}

func TestInvitationLookupResponse(t *testing.T) {
	expires := time.Date(2026, 11, 11, 10, 0, 0, 0, time.FixedZone("x", 3600))
	svc := &fakeInvitationLinks{preview: orgs.InvitationPreview{
		OrgName: "Acme", OrgSlug: "acme", InviterName: "Ada", EmailMasked: "b***@example.com", Role: "member", ExpiresAt: expires,
	}}
	// Public: no user.
	resp := newInvitationLinksAPI(t, svc, uuid.Nil).Get("/api/v1/auth/invitations/tok-123")
	if resp.Code != http.StatusOK {
		t.Fatalf("lookup: %d %s", resp.Code, resp.Body)
	}
	var got map[string]any
	if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	org, _ := got["org"].(map[string]any)
	if svc.token != "tok-123" || org["name"] != "Acme" || org["slug"] != "acme" || got["inviter_name"] != "Ada" ||
		got["email_masked"] != "b***@example.com" || got["role"] != "member" || got["expires_at"] != "2026-11-11T09:00:00Z" {
		t.Fatalf("lookup = %s", resp.Body)
	}
	if _, ok := got["email"]; ok {
		t.Fatalf("lookup leaks the email: %s", resp.Body)
	}
}

func TestAcceptInvitationResponse(t *testing.T) {
	user := uuid.New()
	org := orgs.Org{ID: uuid.New(), Slug: "acme", Name: "Acme", Role: "viewer", CreatedAt: time.Now()}
	svc := &fakeInvitationLinks{accepted: orgs.AcceptedInvitation{Org: org, Joined: true}}
	resp := newInvitationLinksAPI(t, svc, user).Post("/api/v1/auth/invitations/tok-123/accept", map[string]any{})
	if resp.Code != http.StatusOK {
		t.Fatalf("accept: %d %s", resp.Code, resp.Body)
	}
	var got AcceptedInvitation
	if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if svc.user != user || svc.token != "tok-123" || !got.Joined || got.Org.ID != org.ID.String() || got.Org.Role != "viewer" || got.Org.Slug != "acme" {
		t.Fatalf("accept = %s", resp.Body)
	}
	if got.Projects == nil || got.Skipped == nil {
		t.Fatalf("accept lists must be arrays: %s", resp.Body)
	}
}

func TestAcceptInvitationAlreadyMemberAndSkipped(t *testing.T) {
	since := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	org := orgs.Org{ID: uuid.New(), Slug: "acme", Name: "Acme", Role: "admin", CreatedAt: since}
	svc := &fakeInvitationLinks{accepted: orgs.AcceptedInvitation{
		Org: org, AlreadyMember: true, InvitedRole: "member", MemberSince: since,
		Skipped: []orgs.SkippedProject{{InvitationProject: orgs.InvitationProject{Name: "payments-api", Slug: "payments-api", Role: "editor"}, Reason: orgs.SkipMemberLimit, Limit: 50}},
	}}
	resp := newInvitationLinksAPI(t, svc, uuid.New()).Post("/api/v1/auth/invitations/tok/accept", map[string]any{})
	var got AcceptedInvitation
	if err := json.Unmarshal(resp.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if resp.Code != http.StatusOK || !got.AlreadyMember || got.InvitedRole != "member" || got.Org.Role != "admin" || !got.MemberSince.Equal(since) ||
		len(got.Skipped) != 1 || got.Skipped[0].Name != "payments-api" || got.Skipped[0].Reason != "member_limit" || got.Skipped[0].Limit != 50 {
		t.Fatalf("accept = %d %s", resp.Code, resp.Body)
	}
}

func TestAcceptInvitationRequiresUser(t *testing.T) {
	svc := &fakeInvitationLinks{}
	resp := newInvitationLinksAPI(t, svc, uuid.Nil).Post("/api/v1/auth/invitations/tok/accept", map[string]any{})
	if resp.Code != http.StatusUnauthorized || svc.token != "" {
		t.Fatalf("accept: %d %s", resp.Code, resp.Body)
	}
}

func TestInvitationLinkErrors(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{orgs.ErrInvitationTokenInvalid, http.StatusUnauthorized, "invalid_token"},
		{orgs.ErrInvitationMalformed, http.StatusBadRequest, "invite_malformed"},
		{&orgs.InvitationGoneError{Reason: orgs.GoneAccepted}, http.StatusGone, "invite_accepted"},
		{&orgs.InvitationGoneError{Reason: orgs.GoneRevoked}, http.StatusGone, "invite_revoked"},
		{&orgs.InvitationGoneError{Reason: orgs.GoneReplaced}, http.StatusGone, "invite_replaced"},
		{&orgs.InvitationGoneError{Reason: orgs.GoneOrgDeleted}, http.StatusGone, "org_deleted"},
		{&orgs.InvitationGoneError{Reason: orgs.GoneExpired}, http.StatusGone, "invite_expired"},
		{orgs.ErrInvitationExpired, http.StatusGone, "invite_expired"},
		{orgs.ErrInviteEmailMismatch, http.StatusForbidden, "invite_email_mismatch"},
		{orgs.ErrInviteEmailUnverified, http.StatusForbidden, "invite_email_unverified"},
		{orgs.ErrUserGone, http.StatusUnauthorized, "session_expired"},
		{errors.New("boom"), http.StatusInternalServerError, "internal_error"},
	} {
		api := newInvitationLinksAPI(t, &fakeInvitationLinks{err: tc.err}, uuid.New())
		for name, resp := range map[string]*httptest.ResponseRecorder{
			"lookup": api.Get("/api/v1/auth/invitations/tok"),
			"accept": api.Post("/api/v1/auth/invitations/tok/accept", map[string]any{}),
		} {
			var p struct {
				Code string `json:"code"`
			}
			_ = json.Unmarshal(resp.Body.Bytes(), &p)
			if resp.Code != tc.status || p.Code != tc.code {
				t.Errorf("%s %v: %d %s", name, tc.err, resp.Code, resp.Body)
			}
		}
	}
}

func TestInvitationLinkTokenTooLong(t *testing.T) {
	// A long token reaches the service, which calls it malformed.
	svc := &fakeInvitationLinks{err: orgs.ErrInvitationMalformed}
	resp := newInvitationLinksAPI(t, svc, uuid.Nil).Get("/api/v1/auth/invitations/" + strings.Repeat("a", orgs.MaxInvitationTokenLen+1))
	if resp.Code != http.StatusBadRequest || svc.token == "" {
		t.Fatalf("long token: %d %s", resp.Code, resp.Body)
	}
	// One beyond any link is refused before it.
	svc = &fakeInvitationLinks{}
	resp = newInvitationLinksAPI(t, svc, uuid.Nil).Get("/api/v1/auth/invitations/" + strings.Repeat("a", maxInvitationLinkLen+1))
	if resp.Code != http.StatusUnprocessableEntity || svc.token != "" {
		t.Fatalf("huge token: %d %s", resp.Code, resp.Body)
	}
}

func TestInvitationLookupGone(t *testing.T) {
	user := uuid.New()
	at := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	svc := &fakeInvitationLinks{err: &orgs.InvitationGoneError{
		Reason: orgs.GoneAccepted, OrgName: "Acme", OrgSlug: "acme", InviterName: "Ada", EmailMasked: "n***@acme.dev",
		At: at, AcceptedByYou: true, Role: "member", Projects: []orgs.InvitationProject{{Name: "payments-api", Role: "editor"}},
	}}
	resp := newInvitationLinksAPI(t, svc, user).Get("/api/v1/auth/invitations/tok")
	var p struct {
		Code       string `json:"code"`
		Invitation struct {
			OrgName       string `json:"org_name"`
			At            string `json:"at"`
			AcceptedByYou bool   `json:"accepted_by_you"`
			Role          string `json:"role"`
			Projects      []struct {
				Name string `json:"name"`
				Role string `json:"role"`
			} `json:"projects"`
		} `json:"invitation"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	if resp.Code != http.StatusGone || p.Code != "invite_accepted" || p.Invitation.OrgName != "Acme" || p.Invitation.At != "2026-12-01T09:00:00Z" ||
		!p.Invitation.AcceptedByYou || p.Invitation.Role != "member" || len(p.Invitation.Projects) != 1 || p.Invitation.Projects[0].Name != "payments-api" {
		t.Fatalf("gone = %d %s", resp.Code, resp.Body)
	}
	// The session, when there is one, is passed on to recognise who accepted.
	if svc.viewer != user {
		t.Fatalf("viewer = %v, want %v", svc.viewer, user)
	}
}
