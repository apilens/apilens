package identity

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/emailauth"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// EmailResendCooldown is how long after one sign-in email another one for the
// same address and intent is not sent. Requests inside it answer 429
// resend_cooldown with the remaining wait as retry_after.
const EmailResendCooldown = 30 * time.Second

// maxEmailLen is the longest address accepted (RFC 5321 path limit).
const maxEmailLen = 254

// maxEmailNextLen matches the auth_email_tokens.next_path check.
const maxEmailNextLen = 512

// EmailTokens issues sign-in emails; *emailauth.Service satisfies it.
type EmailTokens interface {
	Issue(ctx context.Context, email string, intent emailauth.Intent, opts emailauth.IssueOptions) (emailauth.Issued, error)
	Latest(ctx context.Context, email string) (db.AuthEmailToken, bool, error)
}

// UserLookup finds an active user by email (case-insensitive); *db.Queries
// satisfies it.
type UserLookup interface {
	GetUserByEmail(ctx context.Context, email string) (db.User, error)
}

// JobEnqueuer enqueues background jobs; *jobs.Client satisfies it.
type JobEnqueuer interface {
	Insert(ctx context.Context, args river.JobArgs, opts *river.InsertOpts) (*rivertype.JobInsertResult, error)
}

// AuditRecorder records audit events; *audit.Recorder satisfies it.
type AuditRecorder interface {
	Record(ctx context.Context, e audit.Event) error
}

// EmailStartDeps are the collaborators of the email-start endpoint.
type EmailStartDeps struct {
	Tokens EmailTokens
	Users  UserLookup
	Jobs   JobEnqueuer
	Audit  AuditRecorder
	// SSO refuses addresses whose organization enforces single sign-on
	// (sso_required). Nil checks nothing.
	SSO *SSOEnforcement
}

// EmailStartBody is the request body of POST /api/v1/auth/email/start.
type EmailStartBody struct {
	Email    string `json:"email" format:"email" minLength:"3" maxLength:"254" doc:"Address to email the sign-in code to."`
	Intent   string `json:"intent" enum:"signin,signup" doc:"signin for an existing account, signup to create one. Sign up for an address that already has an account answers 409 account_exists."`
	Next     string `json:"next,omitempty" maxLength:"512" doc:"Relative path (starting with a single /) to open after sign-in."`
	Remember bool   `json:"remember,omitempty" doc:"Accepted for symmetry with the UI form; the session lifetime is chosen when the code is verified."`
	// The names are only kept for intent=signup and only applied if the code
	// creates the account; an existing account's name is never changed.
	FirstName string `json:"first_name,omitempty" maxLength:"200" doc:"Sign up only: the first name, trimmed, at most 100 characters. Set on the user when the code creates the account."`
	LastName  string `json:"last_name,omitempty" maxLength:"200" doc:"Sign up only: the last name, trimmed, at most 100 characters. Set on the user when the code creates the account."`
}

// EmailStartInput is the request of POST /api/v1/auth/email/start.
type EmailStartInput struct {
	Body EmailStartBody
}

// EmailStartResponse is the body of every successful email-start answer
// (sign in answers it whether or not the address has an account).
type EmailStartResponse struct {
	Sent       bool `json:"sent" doc:"Always true; a sign-in answer never reveals whether an account exists."`
	RetryAfter int  `json:"retry_after" minimum:"1" doc:"Seconds before another email can be requested."`
}

// EmailStartOutput is the response of POST /api/v1/auth/email/start.
type EmailStartOutput struct {
	Body EmailStartResponse
}

// EmailStart serves POST /api/v1/auth/email/start.
type EmailStart struct {
	deps     EmailStartDeps
	limiter  *ratelimit.Limiter
	perIP    ratelimit.Rate
	perEmail ratelimit.Rate
	logger   *slog.Logger
	now      func() time.Time
}

// NewEmailStart returns the email-start endpoint. limiter enforces
// identity.rate_limits.email_start_per_ip and email_start_per_email.
func NewEmailStart(cfg config.IdentityConfig, deps EmailStartDeps, limiter *ratelimit.Limiter, logger *slog.Logger) *EmailStart {
	return &EmailStart{
		deps:     deps,
		limiter:  limiter,
		perIP:    ratelimit.Rate(cfg.RateLimits.EmailStartPerIP),
		perEmail: ratelimit.Rate(cfg.RateLimits.EmailStartPerEmail),
		logger:   logger,
		now:      time.Now,
	}
}

// Register mounts POST /api/v1/auth/email/start.
func (e *EmailStart) Register(api huma.API) {
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "start-email-sign-in",
		Method:      http.MethodPost,
		Path:        AuthPrefix + "/email/start",
		Summary:     "Email a sign-in code",
		Description: "Public. Emails a 6-digit code (15 minutes, single use) to the address. " +
			"Answers 200 `{sent: true, retry_after}` for `intent=signin` whether or not the address has an account " +
			"(with no account the email offers sign-up instead). " +
			"For `intent=signup` an address that already has an account gets 409 `account_exists` and no email, so the UI can offer sign in instead; " +
			"this reveals that the account exists, and is behind the same per-IP and per-email rate limits. " +
			"Within 30 seconds of the previous email for the same address and intent no new email is sent and the answer is 429 `resend_cooldown` with the remaining wait as `retry_after` (the earlier email still works). " +
			"Every address gets a row, so the cooldown says nothing about whether an account exists. " +
			"An address at a domain whose organization enforces single sign-on gets 403 `sso_required` with the organization's `start_url` and no email (decided by the domain alone, so it reveals nothing about the account). " +
			"Rate-limited per client IP and per email address (429 `rate_limited` with Retry-After).",
		Tags:        []string{server.TagAuth},
		Middlewares: huma.Middlewares{e.limiter.Limit(api, "email_start", e.perIP, ratelimit.Key{})},
	}, CodeInvalidRequest, CodeSSORequired, CodeAccountExists, CodeResendCooldown, CodeRateLimited, CodeInternal), e.start)
}

func (e *EmailStart) start(ctx context.Context, in *EmailStartInput) (*EmailStartOutput, error) {
	addr, ok := NormalizeEmail(in.Body.Email)
	if !ok {
		return nil, Err(CodeInvalidRequest)
	}
	intent := emailauth.Intent(in.Body.Intent)
	if intent != emailauth.IntentSignIn && intent != emailauth.IntentSignUp {
		return nil, Err(CodeInvalidRequest)
	}
	var next *string
	if in.Body.Next != "" {
		n, ok := SafeNext(in.Body.Next)
		if !ok || len(n) > maxEmailNextLen {
			return nil, Err(CodeInvalidRequest)
		}
		next = &n
	}
	first, last, ok := signUpNames(intent, in.Body.FirstName, in.Body.LastName)
	if !ok {
		return nil, Err(CodeInvalidRequest)
	}

	startURL, required, err := e.deps.SSO.Required(ctx, addr)
	if err != nil {
		e.logger.ErrorContext(ctx, "email start: sso enforcement", "error", err)
		return nil, Err(CodeInternal)
	}
	if required {
		return nil, ErrSSORequired(startURL)
	}

	res, err := e.limiter.Allow(ctx, "email_start:email", addr, e.perEmail)
	if err != nil {
		e.logger.ErrorContext(ctx, "email start: rate limiter unavailable; refusing", "error", err)
		return nil, huma.Error503ServiceUnavailable("rate limiter unavailable, retry later")
	}
	if !res.Allowed {
		return nil, ErrRetryAfter(CodeRateLimited, res.RetryAfter)
	}

	user, err := e.deps.Users.GetUserByEmail(ctx, addr)
	var userID *uuid.UUID
	switch {
	case err == nil:
		userID = &user.ID
	case errors.Is(err, pgx.ErrNoRows):
	default:
		e.logger.ErrorContext(ctx, "email start: look up user", "error", err)
		return nil, Err(CodeInternal)
	}

	// Sign up for an address that already has an account says so (D1) rather
	// than quietly signing it in: the UI offers sign in with the address kept.
	// The rate limits above apply first, so it cannot be used to sweep
	// addresses faster than codes can be requested.
	if userID != nil && intent == emailauth.IntentSignUp {
		e.record(ctx, userID, addr, intent, false)
		return nil, Err(CodeAccountExists)
	}

	// Resend cooldown: no second email, and say so rather than claim one was
	// sent. Unknown addresses get rows too, so this reveals no account.
	latest, found, err := e.deps.Tokens.Latest(ctx, addr)
	if err != nil {
		e.logger.ErrorContext(ctx, "email start: latest email", "error", err)
		return nil, Err(CodeInternal)
	}
	if found && latest.Intent == string(intent) {
		// Issue sets expires_at from this process's clock (created_at is the
		// database's), so the issue time is derived from it to compare like
		// with like.
		issuedAt := latest.ExpiresAt.Add(-emailauth.TTL)
		if wait := min(issuedAt.Add(EmailResendCooldown).Sub(e.now()), EmailResendCooldown); wait > 0 {
			e.record(ctx, userID, addr, intent, false)
			return nil, ErrRetryAfter(CodeResendCooldown, wait)
		}
	}

	req := audit.RequestFrom(ctx)
	opts := emailauth.IssueOptions{UserID: userID, NextPath: next, UserAgent: req.UserAgent, FirstName: first, LastName: last}
	if req.IP.IsValid() {
		ip := req.IP
		opts.IP = &ip
	}
	// A row is issued for an unknown address too, so the cooldown and the
	// work done (and so the latency) do not depend on whether it has an
	// account. Nobody receives that row's code or link.
	issued, err := e.deps.Tokens.Issue(ctx, addr, intent, opts)
	if err != nil {
		e.logger.ErrorContext(ctx, "email start: issue", "error", err)
		return nil, Err(CodeInternal)
	}

	// Where the request came from, so someone who did not ask for the
	// code can tell.
	job := email.SendArgs{To: addr, Template: email.TemplateAuthCode, Data: map[string]any{
		"code":       issued.Code,
		"expires_in": fmt.Sprintf("%d minutes", int(emailauth.TTL/time.Minute)),
		"email":      addr,
		"device":     session.DeviceLabel(req.UserAgent),
		"time":       e.now().UTC().Format(time.RFC3339),
	}}
	if userID == nil && intent == emailauth.IntentSignIn {
		job = email.SendArgs{To: addr, Template: email.TemplateAuthNoAccount, Data: map[string]any{"email": addr}}
	}
	if _, err := e.deps.Jobs.Insert(ctx, job, nil); err != nil {
		e.logger.ErrorContext(ctx, "email start: enqueue email", "error", err)
		return nil, Err(CodeInternal)
	}
	e.record(ctx, userID, addr, intent, true)
	return startOutput(EmailResendCooldown), nil
}

// maxSignUpNameLen is the longest first or last name kept, in characters.
const maxSignUpNameLen = 100

// signUpNames returns the trimmed names to keep with a sign-up email (nil when
// blank), and false when one is over maxSignUpNameLen characters. Other
// intents keep none: sign in never asks for a name.
func signUpNames(intent emailauth.Intent, first, last string) (*string, *string, bool) {
	if intent != emailauth.IntentSignUp {
		return nil, nil, true
	}
	keep := func(s string) (*string, bool) {
		s = strings.TrimSpace(s)
		if s == "" {
			return nil, true
		}
		if utf8.RuneCountInString(s) > maxSignUpNameLen {
			return nil, false
		}
		return &s, true
	}
	f, okF := keep(first)
	l, okL := keep(last)
	return f, l, okF && okL
}

// record audits login.requested. A failure is logged, not returned: the
// email is already on its way.
func (e *EmailStart) record(ctx context.Context, userID *uuid.UUID, addr string, intent emailauth.Intent, sent bool) {
	err := e.deps.Audit.Record(ctx, audit.Event{
		User: userID,
		Kind: audit.LoginRequested,
		Meta: map[string]any{"method": "email", "intent": string(intent), "email": addr, "email_sent": sent},
	})
	if err != nil {
		e.logger.ErrorContext(ctx, "email start: audit", "error", err)
	}
}

func startOutput(wait time.Duration) *EmailStartOutput {
	return &EmailStartOutput{Body: EmailStartResponse{
		Sent:       true,
		RetryAfter: max(1, int(math.Ceil(wait.Seconds()))),
	}}
}

// NormalizeEmail checks that s is a bare email address (no display name,
// comments or quoting) with a dotted domain, and returns it trimmed and
// lower-cased so one address maps to one bucket, row and account.
func NormalizeEmail(s string) (string, bool) {
	s = strings.TrimSpace(s)
	if s == "" || len(s) > maxEmailLen {
		return "", false
	}
	a, err := mail.ParseAddress(s)
	if err != nil || a.Name != "" || a.Address != s {
		return "", false
	}
	at := strings.LastIndexByte(s, '@')
	domain := s[at+1:]
	if at < 1 || !strings.Contains(domain, ".") || strings.HasPrefix(domain, ".") || strings.HasSuffix(domain, ".") {
		return "", false
	}
	return strings.ToLower(s), true
}
