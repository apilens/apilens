package twofactor

// Trusted browsers (Figma T12, decision D4): after a correct second factor
// someone may ask to skip that step on this browser for TrustedBrowserTTL.
// The browser keeps a random token in an httpOnly cookie; only its SHA-256
// is stored. Trust belongs to the two-factor enrollment: turning 2FA off and
// account recovery delete the user_totp row, which drops every trusted
// browser with it, and "sign out everywhere" deletes them explicitly
// (session.Service.LogoutAll).

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
)

// TrustedBrowserTTL is how long a trusted browser skips the second factor.
const TrustedBrowserTTL = 30 * 24 * time.Hour

// trustedTokenBytes is the entropy of a trusted-browser token (256 bits).
const trustedTokenBytes = 32

// maxTrustedTokenLen bounds the raw token accepted for hashing; a valid one
// is 43 characters.
const maxTrustedTokenLen = 128

// TrustedBrowser is a freshly trusted browser: the raw token for its cookie,
// shown this once, and when the trust ends.
type TrustedBrowser struct {
	Token     string
	ExpiresAt time.Time
}

// TrustAllowed reports whether user may skip the second factor on a trusted
// browser at all. It is the one place the policy that requires the second
// factor on every sign-in plugs in: a member of an organization that
// requires two-factor authentication is asked for it every time, so trusting
// is neither offered nor honoured for them.
func (s *Service) TrustAllowed(ctx context.Context, user uuid.UUID) (bool, error) {
	required, err := PolicyOn(s.q).RequiredByOrg(ctx, user)
	if err != nil {
		return false, fmt.Errorf("twofactor: trust policy: %w", err)
	}
	return !required, nil
}

// TrustBrowser trusts the browser of the current request (audit.RequestFrom)
// to skip user's second factor for TrustedBrowserTTL and returns its token.
// It answers ErrNotEnabled when user's 2FA is not on.
func (s *Service) TrustBrowser(ctx context.Context, user uuid.UUID) (TrustedBrowser, error) {
	buf := make([]byte, trustedTokenBytes)
	if _, err := rand.Read(buf); err != nil {
		return TrustedBrowser{}, fmt.Errorf("twofactor: trusted browser token: %w", err)
	}
	raw := base64.RawURLEncoding.EncodeToString(buf)
	now := s.now()
	req := audit.RequestFrom(ctx)
	params := db.CreateTrustedBrowserParams{
		ID:        uuid.New(),
		UserID:    user,
		TokenHash: HashTrustedBrowser(raw),
		CreatedAt: now,
		ExpiresAt: now.Add(TrustedBrowserTTL),
		UserAgent: req.UserAgent,
	}
	if req.IP.IsValid() {
		ip := req.IP
		params.Ip = &ip
	}
	if _, err := s.q.DeleteExpiredTrustedBrowsersForUser(ctx, db.DeleteExpiredTrustedBrowsersForUserParams{UserID: user, Now: now}); err != nil {
		return TrustedBrowser{}, fmt.Errorf("twofactor: drop expired trusted browsers: %w", err)
	}
	// The row hangs off user_totp: when 2FA is off there is nothing to
	// trust, and the insert fails on the foreign key.
	if row, err := s.q.GetTOTPForUser(ctx, user); errors.Is(err, pgx.ErrNoRows) || err == nil && row.ConfirmedAt == nil {
		return TrustedBrowser{}, ErrNotEnabled
	} else if err != nil {
		return TrustedBrowser{}, fmt.Errorf("twofactor: get secret: %w", err)
	}
	row, err := s.q.CreateTrustedBrowser(ctx, params)
	if err != nil {
		return TrustedBrowser{}, fmt.Errorf("twofactor: trust browser: %w", err)
	}
	return TrustedBrowser{Token: raw, ExpiresAt: row.ExpiresAt}, nil
}

// BrowserTrusted reports whether raw is an unexpired trusted-browser token
// of user, recording its use, and returns the user to sign in. Another
// user's token, an expired one and any token once user's 2FA was turned off
// answer false. A deleted user answers ErrUserNotFound.
func (s *Service) BrowserTrusted(ctx context.Context, user uuid.UUID, raw string) (db.User, bool, error) {
	u, err := s.user(ctx, user)
	if err != nil {
		return db.User{}, false, err
	}
	if raw == "" || len(raw) > maxTrustedTokenLen {
		return u, false, nil
	}
	_, err = s.q.UseTrustedBrowser(ctx, db.UseTrustedBrowserParams{UserID: user, TokenHash: HashTrustedBrowser(raw), Now: s.now()})
	if errors.Is(err, pgx.ErrNoRows) {
		return u, false, nil
	}
	if err != nil {
		return db.User{}, false, fmt.Errorf("twofactor: check trusted browser: %w", err)
	}
	return u, true, nil
}

// HashTrustedBrowser is the stored form of a trusted-browser token: hex
// SHA-256.
func HashTrustedBrowser(raw string) string {
	sum := sha256.Sum256([]byte("trusted_browser:" + raw))
	return hex.EncodeToString(sum[:])
}
