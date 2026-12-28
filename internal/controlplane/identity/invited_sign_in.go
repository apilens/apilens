package identity

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/account"
	"github.com/apilens/apilens/internal/controlplane/identity/emailauth"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
)

// InvitedFreshFor is how long after an invitation was emailed opening its link
// proves the inbox by itself, as long as an emailed code would.
const InvitedFreshFor = emailauth.TTL

// What a signed-out invitee has to do to sign in (InvitedStep.Kind).
const (
	// InvitedJoin: only give their name (new address, fresh link).
	InvitedJoin = "join"
	// InvitedCode: give their name and enter a code (new address, older link).
	InvitedCode = "code"
	// InvitedExisting: enter a code; the address has an account.
	InvitedExisting = "existing"
	// InvitedRestore: enter a code, which also restores their account that is
	// scheduled for deletion.
	InvitedRestore = "restore"
	// InvitedSSO: go through their organization's single sign-on.
	InvitedSSO = "sso"
)

// Invited is the address a pending invitation is for, and when its link was
// last emailed there.
type Invited struct {
	Email  string
	SentAt time.Time
}

// InvitedStep is how an invitee signs in. SSOStartURL is set for InvitedSSO.
type InvitedStep struct {
	Kind        string
	SSOStartURL string
}

// DeletedAccounts finds and restores accounts scheduled for deletion;
// *account.Service satisfies it.
type DeletedAccounts interface {
	AccountRestorer
	PendingDeletion(ctx context.Context, email string) (db.User, error)
}

// InvitedJoinBody is the request body of joining from an invitation.
type InvitedJoinBody struct {
	FirstName string `json:"first_name,omitempty" maxLength:"200" doc:"The first name, trimmed, at most 100 characters. Only used when an account is created."`
	LastName  string `json:"last_name,omitempty" maxLength:"200" doc:"The last name, trimmed, at most 100 characters. Only used when an account is created."`
	Remember  bool   `json:"remember,omitempty" doc:"Keep the session for identity.refresh_token_ttl (30 days) instead of identity.refresh_token_ttl_short (24 hours)."`
}

// InvitedJoinResponse is a session, or the wait before another code when one
// was emailed instead.
type InvitedJoinResponse struct {
	Session    *SignInResponse `json:"session,omitempty" doc:"The session of the account just created. Absent when a code was emailed."`
	RetryAfter int             `json:"retry_after,omitempty" doc:"A code was emailed: seconds before another can be requested."`
}

// InvitedSignIn signs invitees in from their invitation link. The link is a
// credential for creating an account and nothing else: an account that already
// exists is only ever opened with a code, so a forwarded or leaked link cannot
// take one over, and neither can an account somebody else made beforehand with
// the invitee's address.
type InvitedSignIn struct {
	start    *EmailStart
	verify   *EmailVerify
	accounts DeletedAccounts
}

// NewInvitedSignIn returns the sign-in from invitations over the email code
// endpoints.
func NewInvitedSignIn(start *EmailStart, verify *EmailVerify, accounts DeletedAccounts) *InvitedSignIn {
	return &InvitedSignIn{start: start, verify: verify, accounts: accounts}
}

// Step returns what inv's invitee has to do.
func (s *InvitedSignIn) Step(ctx context.Context, inv Invited) (InvitedStep, error) {
	addr, ok := NormalizeEmail(inv.Email)
	if !ok {
		return InvitedStep{}, Err(CodeInvalidRequest)
	}
	fail := func(op string, err error) (InvitedStep, error) {
		s.start.logger.ErrorContext(ctx, "invited sign-in: "+op, "error", err)
		return InvitedStep{}, Err(CodeInternal)
	}
	startURL, required, err := s.start.deps.SSO.Required(ctx, addr)
	if err != nil {
		return fail("sso enforcement", err)
	}
	if required {
		return InvitedStep{Kind: InvitedSSO, SSOStartURL: startURL}, nil
	}
	if _, err := s.start.deps.Users.GetUserByEmail(ctx, addr); err == nil {
		return InvitedStep{Kind: InvitedExisting}, nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return fail("look up user", err)
	}
	if _, err := s.accounts.PendingDeletion(ctx, addr); err == nil {
		return InvitedStep{Kind: InvitedRestore}, nil
	} else if !errors.Is(err, account.ErrNotFound) {
		return fail("look up deleted account", err)
	}
	if s.start.now().Sub(inv.SentAt) <= InvitedFreshFor {
		return InvitedStep{Kind: InvitedJoin}, nil
	}
	return InvitedStep{Kind: InvitedCode}, nil
}

// Join creates the invitee's account and signs them in when their step is
// InvitedJoin, and emails them a code otherwise.
func (s *InvitedSignIn) Join(ctx context.Context, inv Invited, in InvitedJoinBody) (InvitedJoinResponse, error) {
	step, err := s.Step(ctx, inv)
	if err != nil {
		return InvitedJoinResponse{}, err
	}
	addr, _ := NormalizeEmail(inv.Email)
	if step.Kind == InvitedJoin {
		first, last, ok := signUpNames(emailauth.IntentSignUp, in.FirstName, in.LastName)
		if !ok {
			return InvitedJoinResponse{}, Err(CodeInvalidRequest)
		}
		user, created, err := s.verify.deps.Users.FindOrCreateVerified(ctx, addr)
		if err != nil {
			s.start.logger.ErrorContext(ctx, "invited sign-in: create user", "error", err)
			return InvitedJoinResponse{}, Err(CodeInternal)
		}
		if created {
			out, err := s.verify.finish(ctx, user, true, db.AuthEmailToken{FirstName: first, LastName: last}, in.Remember, "invitation", "invited sign-in")
			if err != nil {
				return InvitedJoinResponse{}, err
			}
			return InvitedJoinResponse{Session: &out.Body}, nil
		}
		// Another request made the account since Step looked: it needs a code.
		step.Kind = InvitedExisting
	}
	body := EmailStartBody{Email: addr, Intent: string(emailauth.IntentSignUp), FirstName: in.FirstName, LastName: in.LastName}
	if step.Kind == InvitedExisting {
		body.Intent = string(emailauth.IntentSignIn)
	}
	// Answers sso_required for InvitedSSO.
	sent, err := s.start.start(ctx, &EmailStartInput{Body: body})
	if err != nil {
		return InvitedJoinResponse{}, err
	}
	return InvitedJoinResponse{RetryAfter: sent.Body.RetryAfter}, nil
}

// Verify signs the invitee in with the code Join emailed, restoring their
// account first when it is scheduled for deletion.
func (s *InvitedSignIn) Verify(ctx context.Context, inv Invited, code string, remember bool) (*SignInOutput, error) {
	step, err := s.Step(ctx, inv)
	if err != nil {
		return nil, err
	}
	if step.Kind == InvitedSSO {
		return nil, ErrSSORequired(step.SSOStartURL)
	}
	addr, _ := NormalizeEmail(inv.Email)
	row, err := s.verify.checkCode(ctx, addr, code)
	if err != nil {
		return nil, err
	}
	if step.Kind == InvitedRestore {
		if _, err := s.accounts.Restore(ctx, addr); err != nil && !errors.Is(err, account.ErrNotFound) {
			s.start.logger.ErrorContext(ctx, "invited sign-in: restore account", "error", err)
			return nil, Err(CodeInternal)
		}
	}
	return s.verify.signIn(ctx, addr, row, remember, "invited sign-in")
}
