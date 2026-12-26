package twofactor

// Replacing the authenticator app (a new phone) without turning 2FA off.
// They back POST /api/v1/auth/2fa/replace and /2fa/replace/verify.
//
//  1. StartReplace needs a recent sign-in like Enable, generates a new
//     secret and stores it beside the confirmed one
//     (user_totp.pending_secret_enc). Sign-in keeps using the old secret.
//     Starting again replaces the pending one.
//  2. ConfirmReplace checks a code from the new app against the pending
//     secret and swaps it in, in one transaction that locks the row: the old
//     app stops working at once. Backup codes are kept. It audits
//     totp.replaced and enqueues the security_change email
//     (totp_replaced).

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/pquerna/otp/totp"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/email"
)

// StartReplace generates a new secret for user, signed in with session sid,
// and stores it pending beside the confirmed one. It answers
// ErrReauthRequired when that sign-in is older than RecentSignIn and
// ErrNotEnabled when 2FA is not on.
func (s *Service) StartReplace(ctx context.Context, user, sid uuid.UUID) (Enrollment, error) {
	if err := s.recentSignIn(ctx, user, sid); err != nil {
		return Enrollment{}, err
	}
	u, err := s.user(ctx, user)
	if err != nil {
		return Enrollment{}, err
	}
	key, err := totp.Generate(totp.GenerateOpts{
		Issuer:      Issuer,
		AccountName: u.Email,
		Period:      totpOpts.Period,
		Digits:      totpOpts.Digits,
		Algorithm:   totpOpts.Algorithm,
	})
	if err != nil {
		return Enrollment{}, fmt.Errorf("twofactor: generate secret: %w", err)
	}
	sealed, err := s.SealSecret(user, key.Secret())
	if err != nil {
		return Enrollment{}, err
	}
	_, err = s.q.SetReplacementTOTP(ctx, db.SetReplacementTOTPParams{UserID: user, PendingSecretEnc: sealed})
	if errors.Is(err, pgx.ErrNoRows) {
		return Enrollment{}, ErrNotEnabled
	}
	if err != nil {
		return Enrollment{}, fmt.Errorf("twofactor: store replacement: %w", err)
	}
	return Enrollment{Secret: key.Secret(), URI: key.URL(), PendingID: PendingID(user, key.Secret())}, nil
}

// ConfirmReplace swaps user's pending replacement in, given a code from the
// new app, signed in with session sid. pendingID, when not empty, is the
// Enrollment.PendingID the caller scanned. It answers ErrNotEnabled when 2FA
// is not on, ErrNotPending when no replacement was started,
// ErrPendingReplaced when another replacement was started since and
// ErrInvalidCode for a wrong code.
func (s *Service) ConfirmReplace(ctx context.Context, user, sid uuid.UUID, code, pendingID string) error {
	sess, err := s.currentSession(ctx, user, sid)
	if err != nil {
		return err
	}
	u, err := s.user(ctx, user)
	if err != nil {
		return err
	}
	now := s.now()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("twofactor: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := s.q.WithTx(tx)
	row, err := q.LockConfirmedTOTP(ctx, user)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotEnabled
	}
	if err != nil {
		return fmt.Errorf("twofactor: lock secret: %w", err)
	}
	if len(row.PendingSecretEnc) == 0 {
		return ErrNotPending
	}
	secret, err := s.OpenSecret(user, row.PendingSecretEnc)
	if err != nil {
		return err
	}
	if pendingID != "" && pendingID != PendingID(user, secret) {
		return ErrPendingReplaced
	}
	if ok, err := totp.ValidateCustom(strings.TrimSpace(code), secret, now, totpOpts); err != nil || !ok {
		return ErrInvalidCode
	}
	if _, err := q.SwapReplacementTOTP(ctx, user); err != nil {
		return fmt.Errorf("twofactor: swap secret: %w", err)
	}
	// Browsers trusted to skip the old app are not trusted for the new one.
	// The swap updates the row in place, so the user_totp cascade does not
	// clear them.
	if _, err := q.DeleteTrustedBrowsersForUser(ctx, user); err != nil {
		return fmt.Errorf("twofactor: clear trusted browsers: %w", err)
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User:  &user,
		Actor: &user,
		Kind:  audit.TOTPReplaced,
	}); err != nil {
		return err
	}
	if err := s.alert(ctx, tx, u.Email, email.SecurityChangeTOTPReplaced, sess, now); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("twofactor: commit: %w", err)
	}
	return nil
}

// recentSignIn answers ErrReauthRequired unless user's session sid is
// current and signed in (or re-authenticated) within RecentSignIn.
func (s *Service) recentSignIn(ctx context.Context, user, sid uuid.UUID) error {
	sess, err := s.q.GetSessionForUser(ctx, db.GetSessionForUserParams{ID: sid, UserID: user})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrReauthRequired
	}
	if err != nil {
		return fmt.Errorf("twofactor: get session: %w", err)
	}
	now := s.now()
	if sess.RevokedAt != nil || !now.Before(sess.ExpiresAt) || now.Sub(sess.CreatedAt) > RecentSignIn {
		return ErrReauthRequired
	}
	return nil
}
