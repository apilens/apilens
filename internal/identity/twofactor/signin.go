package twofactor

// The second step of a sign-in: a user whose first factor (email, social,
// SSO) succeeded with TOTP confirmed proves the second factor. It backs
// POST /api/v1/auth/2fa/exchange.

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/pquerna/otp/totp"

	"github.com/apilens/apilens/internal/identity/store/db"
)

// ErrCodeUsed means the authenticator code is right but a code of the same
// 30-second step (or a later one) already signed the user in: a replay. It
// wraps ErrInvalidCode, so callers that do not tell the two apart treat it
// as a wrong code.
var ErrCodeUsed = fmt.Errorf("%w: code already used", ErrInvalidCode)

// SignIn checks the second factor of user's sign-in: exactly one of a code
// from the authenticator app and an unused backup code, which it marks used.
// It returns the user and the factor's `amr` value ("totp" or
// "backup_code"). It answers ErrProofRequired when p carries neither or
// both, ErrUserNotFound for a deleted user, ErrNotEnabled when 2FA was
// turned off meanwhile and ErrInvalidCode for a wrong code or a wrong or
// spent backup code.
//
// An authenticator code signs in once: its time step is recorded, and a
// code of that step or an earlier one answers ErrCodeUsed (which is also an
// ErrInvalidCode).
func (s *Service) SignIn(ctx context.Context, user uuid.UUID, p Proof) (db.User, string, error) {
	if (p.Code == "") == (p.BackupCode == "") {
		return db.User{}, "", ErrProofRequired
	}
	u, err := s.user(ctx, user)
	if err != nil {
		return db.User{}, "", err
	}
	row, err := s.q.GetTOTPForUser(ctx, user)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && row.ConfirmedAt == nil {
		return db.User{}, "", ErrNotEnabled
	}
	if err != nil {
		return db.User{}, "", fmt.Errorf("twofactor: get secret: %w", err)
	}
	if p.Code != "" {
		step, err := s.codeStep(user, row, p.Code, s.now())
		if err != nil {
			return db.User{}, "", err
		}
		// Of two concurrent sign-ins with one code only one gets the row.
		if _, err := s.q.UseTOTPStep(ctx, db.UseTOTPStepParams{UserID: user, Step: step}); errors.Is(err, pgx.ErrNoRows) {
			return db.User{}, "", ErrCodeUsed
		} else if err != nil {
			return db.User{}, "", fmt.Errorf("twofactor: record code step: %w", err)
		}
		return u, p.method(), nil
	}
	// Of two concurrent uses of one backup code only one succeeds.
	_, err = s.q.UseBackupCode(ctx, db.UseBackupCodeParams{UserID: user, CodeHash: HashBackupCode(user, p.BackupCode)})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.User{}, "", ErrInvalidCode
	}
	if err != nil {
		return db.User{}, "", fmt.Errorf("twofactor: use backup code: %w", err)
	}
	return u, p.method(), nil
}

// codeStep validates an authenticator code against row's secret like
// checkCode and returns the time step (unix seconds / period) it belongs to,
// so the caller can refuse a replay.
func (s *Service) codeStep(user uuid.UUID, row db.UserTotp, code string, now time.Time) (int64, error) {
	secret, err := s.OpenSecret(user, row.SecretEnc)
	if err != nil {
		return 0, err
	}
	code = strings.TrimSpace(code)
	period := int64(totpOpts.Period)
	at := now.Unix() / period
	// Newest first: when two steps could match (they never should), the
	// later one is recorded and the earlier one is refused next time anyway.
	for skew := int64(Skew); skew >= -int64(Skew); skew-- {
		step := at + skew
		want, err := totp.GenerateCodeCustom(secret, time.Unix(step*period, 0).UTC(), totpOpts)
		if err != nil {
			return 0, ErrInvalidCode
		}
		if subtle.ConstantTimeCompare([]byte(want), []byte(code)) == 1 {
			return step, nil
		}
	}
	return 0, ErrInvalidCode
}
