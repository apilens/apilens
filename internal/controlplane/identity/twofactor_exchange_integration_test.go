//go:build integration

package identity

import (
	"encoding/json"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/valkey-io/valkey-go"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/emailauth"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/testutil"
)

// exchangeFixture is the 2FA fixture plus email sign-in and the exchange
// endpoint, with pre-auth tokens in a real Valkey.
type exchangeFixture struct {
	*twoFactorFixture
	codes *emailauth.Service
	vk    valkey.Client
}

// totpCode is the current code of secret (code is shadowed below).
func totpCode(t *testing.T, secret string) string {
	t.Helper()
	return code(t, secret)
}

func setupExchange(t *testing.T) *exchangeFixture {
	t.Helper()
	return setupExchangeLimited(t, config.RateLimit{})
}

// setupExchangeLimited is setupExchange with the exchange limited to perUser
// per user (identity.rate_limits.second_factor_per_user); zero: no limit.
func setupExchangeLimited(t *testing.T, perUser config.RateLimit) *exchangeFixture {
	t.Helper()
	f := setupTwoFactor(t)
	vk, err := cache.Connect(f.ctx, testutil.Valkey(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(vk.Close)
	logger := testutil.Logger(t)
	limiter, err := ratelimit.New(vk, logger, nil)
	if err != nil {
		t.Fatal(err)
	}
	codes := emailauth.New(emailauth.NewStore(f.pool), emailauth.Options{})
	cfg := config.IdentityConfig{PreAuthTTL: 5 * time.Minute, PublicUIURL: "http://localhost:3000"}
	cfg.RateLimits.CodeVerifyPerEmail = config.RateLimit{Limit: 100, Window: time.Minute}
	store := NewValkeyPreAuthStore(vk)
	NewEmailVerify(cfg, EmailVerifyDeps{
		Codes:    codes,
		Users:    NewPGSignInUsers(f.pool),
		Sessions: f.sessions,
		PreAuth:  store,
		Audit:    audit.New(f.pool),
	}, limiter, logger).Register(f.api)
	x := NewTwoFactorExchange(TwoFactorExchangeDeps{
		PreAuth:   store,
		TwoFactor: f.svc,
		Users:     NewPGSignInUsers(f.pool),
		Sessions:  f.sessions,
		Audit:     audit.New(f.pool),
		Trust:     f.svc,
	}, logger)
	if perUser.Limit > 0 {
		x.WithRateLimit(limiter, ratelimit.Rate(perUser))
	}
	x.Register(f.api)
	return &exchangeFixture{twoFactorFixture: f, codes: codes, vk: vk}
}

// emailSignIn signs addr in with an emailed code and returns the
// 2fa_required answer.
func (f *exchangeFixture) emailSignIn(t *testing.T, addr string) SignInResponse {
	t.Helper()
	next := "/acme"
	iss, err := f.codes.Issue(f.ctx, addr, emailauth.IntentSignIn, emailauth.IssueOptions{NextPath: &next})
	if err != nil {
		t.Fatal(err)
	}
	resp := f.api.Post(AuthPrefix+"/email/verify", map[string]any{"email": addr, "code": iss.Code, "remember": true})
	if resp.Code != http.StatusOK {
		t.Fatalf("email verify: %d %s", resp.Code, resp.Body)
	}
	var out SignInResponse
	if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.Status != TwoFactorRequiredStatus || out.PreAuthToken == "" || out.AccessToken != "" || out.Next != "/acme" {
		t.Fatalf("email verify body = %+v, want 2fa_required", out)
	}
	return out
}

// pending checks a pre-auth token at POST /api/v1/auth/2fa/pending.
func (f *exchangeFixture) pending(t *testing.T, raw string) TwoFactorPendingResponse {
	t.Helper()
	resp := f.api.Post(TwoFactorPrefix+"/pending", map[string]any{"pre_auth_token": raw})
	if resp.Code != http.StatusOK {
		t.Fatalf("pending: %d %s", resp.Code, resp.Body)
	}
	var out TwoFactorPendingResponse
	if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func (f *exchangeFixture) exchange(t *testing.T, body map[string]any) (int, SignInResponse, ErrCode) {
	t.Helper()
	resp := f.api.Post(TwoFactorPrefix+"/exchange", body)
	if resp.Code != http.StatusOK {
		return resp.Code, SignInResponse{}, problemCode(t, resp.Body.Bytes())
	}
	var out SignInResponse
	if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return resp.Code, out, ""
}

// TestTwoFactorExchangePerUserLimit: fresh pre-auth tokens do not reset the
// per-user limit, so the 6-digit code cannot be brute-forced by signing in
// again and again.
func TestTwoFactorExchangePerUserLimit(t *testing.T) {
	f := setupExchangeLimited(t, config.RateLimit{Limit: 3, Window: time.Minute})
	const addr = "limited@example.com"
	_, auth := f.signIn(t, addr)
	secret, _ := f.confirm(t, auth)
	for i := range 3 {
		pre := f.emailSignIn(t, addr)
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": "000000"}); code != CodeInvalidCode {
			t.Fatalf("guess %d: %d %s", i, status, code)
		}
	}
	pre := f.emailSignIn(t, addr)
	status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": totpCode(t, secret)})
	if status != http.StatusTooManyRequests || code != CodeRateLimited {
		t.Fatalf("past the limit with a fresh token: %d %s, want 429 rate_limited", status, code)
	}
}

func TestTwoFactorExchangeEmailFlow(t *testing.T) {
	f := setupExchange(t)
	const addr = "exchange@example.com"
	u, auth := f.signIn(t, addr)
	secret, backups := f.confirm(t, auth)

	t.Run("totp", func(t *testing.T) {
		pre := f.emailSignIn(t, addr)

		// The pre-auth token is not a JWT: no other endpoint takes it.
		bearer := "Authorization: Bearer " + pre.PreAuthToken
		for _, path := range []string{MePath, TwoFactorPrefix + "/status"} {
			if resp := f.api.Get(path, bearer); resp.Code != http.StatusUnauthorized {
				t.Fatalf("GET %s with the pre-auth token: %d %s", path, resp.Code, resp.Body)
			}
		}

		status, out, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": "000000"})
		if status != http.StatusBadRequest || code != CodeInvalidCode {
			t.Fatalf("wrong code: %d %s", status, code)
		}
		status, out, code = f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": totpCode(t, secret)})
		if status != http.StatusOK || out.AccessToken == "" || out.RefreshToken == "" || out.User == nil ||
			out.User.ID != u.ID.String() || out.Next != "/acme" || out.Status != "" {
			t.Fatalf("exchange: %d %+v %s", status, out, code)
		}
		resp := f.api.Get(MePath, "Authorization: Bearer "+out.AccessToken)
		if resp.Code != http.StatusOK {
			t.Fatalf("me: %d %s", resp.Code, resp.Body)
		}
		if m := decodeMe(t, resp.Body.Bytes()); !slices.Equal(m.AMR, []string{token.AMREmail, token.AMRTOTP}) {
			t.Fatalf("amr = %v", m.AMR)
		}
		var remember bool
		if err := f.pool.QueryRow(f.ctx, `SELECT remember FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, u.ID).Scan(&remember); err != nil || !remember {
			t.Fatalf("remember = %v (%v)", remember, err)
		}
		// The token is single use.
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": totpCode(t, secret)}); status != http.StatusUnauthorized || code != CodeInvalidToken {
			t.Fatalf("reuse: %d %s", status, code)
		}
		ok := f.events(t, u.ID, audit.LoginSucceeded)
		var meta map[string]any
		if err := json.Unmarshal(ok[0].Metadata, &meta); err != nil {
			t.Fatal(err)
		}
		if meta["method"] != "email" || meta["second_factor"] != "totp" {
			t.Fatalf("login.succeeded metadata = %v", meta)
		}
	})

	t.Run("backup code", func(t *testing.T) {
		pre := f.emailSignIn(t, addr)
		status, out, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "backup_code": backups[0]})
		if status != http.StatusOK || out.AccessToken == "" {
			t.Fatalf("exchange: %d %s", status, code)
		}
		resp := f.api.Get(MePath, "Authorization: Bearer "+out.AccessToken)
		if resp.Code != http.StatusOK {
			t.Fatalf("me: %d %s", resp.Code, resp.Body)
		}
		if m := decodeMe(t, resp.Body.Bytes()); !slices.Equal(m.AMR, []string{token.AMREmail, token.AMRBackupCode}) {
			t.Fatalf("amr = %v", m.AMR)
		}
		var used *time.Time
		if err := f.pool.QueryRow(f.ctx, `SELECT used_at FROM backup_codes WHERE user_id = $1 AND used_at IS NOT NULL`, u.ID).Scan(&used); err != nil || used == nil {
			t.Fatalf("used_at = %v (%v)", used, err)
		}
		if out.BackupCodesRemaining == nil || *out.BackupCodesRemaining != len(backups)-1 {
			t.Fatalf("backup_codes_remaining = %v", out.BackupCodesRemaining)
		}
		// A spent backup code does not work twice, and says so.
		pre = f.emailSignIn(t, addr)
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "backup_code": backups[0]}); status != http.StatusBadRequest || code != CodeBackupCodeUsed {
			t.Fatalf("spent backup code: %d %s", status, code)
		}
		// One that was never issued is just wrong.
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "backup_code": "zzzz-zzzz"}); status != http.StatusBadRequest || code != CodeInvalidCode {
			t.Fatalf("unknown backup code: %d %s", status, code)
		}
	})

	t.Run("a code signs in once", func(t *testing.T) {
		if _, err := f.pool.Exec(f.ctx, `UPDATE user_totp SET last_used_step = NULL WHERE user_id = $1`, u.ID); err != nil {
			t.Fatal(err)
		}
		c := totpCode(t, secret)
		pre := f.emailSignIn(t, addr)
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": c}); status != http.StatusOK {
			t.Fatalf("first use: %d %s", status, code)
		}
		var step *int64
		if err := f.pool.QueryRow(f.ctx, `SELECT last_used_step FROM user_totp WHERE user_id = $1`, u.ID).Scan(&step); err != nil || step == nil {
			t.Fatalf("last_used_step = %v (%v)", step, err)
		}
		// The same code on a new sign-in is a replay, even if its step has
		// rolled over since: its step is not after the recorded one.
		pre = f.emailSignIn(t, addr)
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": c}); status != http.StatusBadRequest || code != CodeCodeUsed {
			t.Fatalf("replay: %d %s", status, code)
		}
		// The refusal counted as an attempt.
		if left := f.pending(t, pre.PreAuthToken); left.Status != PendingActive || left.AttemptsLeft != PreAuthMaxAttempts-1 {
			t.Fatalf("pending after replay = %+v", left)
		}
	})

	t.Run("pending", func(t *testing.T) {
		pre := f.emailSignIn(t, addr)
		got := f.pending(t, pre.PreAuthToken)
		if got.Status != PendingActive || got.AttemptsLeft != PreAuthMaxAttempts || got.ExpiresIn < 1 || got.ExpiresIn > 300 {
			t.Fatalf("pending = %+v", got)
		}
		// An expired (here: deleted, as Valkey does at the TTL) sign-in.
		if err := f.vk.Do(f.ctx, f.vk.B().Del().Key(PreAuthKey(pre.PreAuthToken)).Build()).Error(); err != nil {
			t.Fatal(err)
		}
		if got := f.pending(t, pre.PreAuthToken); got.Status != PendingExpired || got.AttemptsLeft != 0 {
			t.Fatalf("expired = %+v", got)
		}
		if got := f.pending(t, "never-issued"); got.Status != PendingExpired {
			t.Fatalf("unknown = %+v", got)
		}
	})

	t.Run("five attempts", func(t *testing.T) {
		pre := f.emailSignIn(t, addr)
		for i := 1; i < PreAuthMaxAttempts; i++ {
			if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": "000000"}); status != http.StatusBadRequest || code != CodeInvalidCode {
				t.Fatalf("attempt %d: %d %s", i, status, code)
			}
		}
		// The attempts are counted in Valkey; the TTL is kept.
		ttl, err := f.vk.Do(f.ctx, f.vk.B().Ttl().Key(PreAuthKey(pre.PreAuthToken)).Build()).AsInt64()
		if err != nil || ttl <= 0 || ttl > 300 {
			t.Fatalf("ttl = %d (%v)", ttl, err)
		}
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": "000000"}); status != http.StatusTooManyRequests || code != CodeTooManyAttempts {
			t.Fatalf("fifth attempt: %d %s", status, code)
		}
		if n, err := f.vk.Do(f.ctx, f.vk.B().Exists().Key(PreAuthKey(pre.PreAuthToken)).Build()).AsInt64(); err != nil || n != 0 {
			t.Fatalf("token kept after exhaustion: %d (%v)", n, err)
		}
		if status, _, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": totpCode(t, secret)}); status != http.StatusUnauthorized || code != CodeInvalidToken {
			t.Fatalf("after exhaustion: %d %s", status, code)
		}
	})

	t.Run("concurrent guesses are capped", func(t *testing.T) {
		pre := f.emailSignIn(t, addr)
		var (
			wg      sync.WaitGroup
			mu      sync.Mutex
			counted int
		)
		for range 20 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				resp := f.api.Post(TwoFactorPrefix+"/exchange", map[string]any{"pre_auth_token": pre.PreAuthToken, "code": "000000"})
				if resp.Code != http.StatusUnauthorized {
					mu.Lock()
					counted++
					mu.Unlock()
				}
			}()
		}
		wg.Wait()
		if counted != PreAuthMaxAttempts {
			t.Fatalf("checked guesses = %d, want %d", counted, PreAuthMaxAttempts)
		}
	})
}

// trusted finishes pre on the trusted-browser endpoint.
func (f *exchangeFixture) trusted(t *testing.T, pre, browser string) (int, SignInResponse, ErrCode) {
	t.Helper()
	resp := f.api.Post(TwoFactorPrefix+"/trusted", map[string]any{"pre_auth_token": pre, "trusted_browser_token": browser})
	if resp.Code != http.StatusOK {
		return resp.Code, SignInResponse{}, problemCode(t, resp.Body.Bytes())
	}
	var out SignInResponse
	if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return resp.Code, out, ""
}

func TestTwoFactorTrustedBrowserFlow(t *testing.T) {
	f := setupExchange(t)
	const addr = "trusted@example.com"
	u, auth := f.signIn(t, addr)
	secret, _ := f.confirm(t, auth)

	// trust signs in with a code, asking to trust this browser.
	trust := func(t *testing.T) string {
		t.Helper()
		if _, err := f.pool.Exec(f.ctx, `UPDATE user_totp SET last_used_step = NULL WHERE user_id = $1`, u.ID); err != nil {
			t.Fatal(err)
		}
		pre := f.emailSignIn(t, addr)
		status, out, code := f.exchange(t, map[string]any{"pre_auth_token": pre.PreAuthToken, "code": totpCode(t, secret), "trust_browser": true})
		if status != http.StatusOK || out.TrustedBrowserToken == "" || out.TrustedBrowserExpiresAt == nil {
			t.Fatalf("exchange with trust: %d %+v %s", status, out, code)
		}
		if d := time.Until(*out.TrustedBrowserExpiresAt); d < 29*24*time.Hour || d > 31*24*time.Hour {
			t.Fatalf("trusted for %v, want 30 days", d)
		}
		return out.TrustedBrowserToken
	}

	browser := trust(t)
	var stored string
	if err := f.pool.QueryRow(f.ctx, `SELECT token_hash FROM trusted_browsers WHERE user_id = $1`, u.ID).Scan(&stored); err != nil || stored == browser || stored == "" {
		t.Fatalf("stored token hash = %q (%v)", stored, err)
	}

	t.Run("skips the second factor", func(t *testing.T) {
		pre := f.emailSignIn(t, addr)
		status, out, code := f.trusted(t, pre.PreAuthToken, browser)
		if status != http.StatusOK || out.AccessToken == "" || out.Next != "/acme" {
			t.Fatalf("trusted: %d %+v %s", status, out, code)
		}
		if m := decodeMe(t, f.api.Get(MePath, "Authorization: Bearer "+out.AccessToken).Body.Bytes()); !slices.Equal(m.AMR, []string{token.AMREmail}) {
			t.Fatalf("amr = %v", m.AMR)
		}
		// Another account's pending sign-in is not skipped with it.
		other := "other-trusted@example.com"
		_, otherAuth := f.signIn(t, other)
		f.confirm(t, otherAuth)
		pre = f.emailSignIn(t, other)
		if status, _, code := f.trusted(t, pre.PreAuthToken, browser); status != http.StatusBadRequest || code != CodeInvalidCode {
			t.Fatalf("other account: %d %s", status, code)
		}
	})

	t.Run("sign out everywhere forgets it", func(t *testing.T) {
		if _, err := f.sessions.LogoutAll(f.ctx, u.ID); err != nil {
			t.Fatal(err)
		}
		pre := f.emailSignIn(t, addr)
		if status, _, code := f.trusted(t, pre.PreAuthToken, browser); status != http.StatusBadRequest || code != CodeInvalidCode {
			t.Fatalf("after sign out everywhere: %d %s", status, code)
		}
	})

	// A live session of u, from the latest sign-in.
	liveSession := func(t *testing.T) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := f.pool.QueryRow(f.ctx, `SELECT id FROM sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, u.ID).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	trustedLeft := func(t *testing.T) int {
		t.Helper()
		var n int
		if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM trusted_browsers WHERE user_id = $1`, u.ID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	t.Run("signing out other sessions forgets it", func(t *testing.T) {
		browser := trust(t)
		if _, err := f.sessions.RevokeOthers(f.ctx, u.ID, liveSession(t)); err != nil {
			t.Fatal(err)
		}
		if n := trustedLeft(t); n != 0 {
			t.Fatalf("trusted browsers left = %d", n)
		}
		if _, ok, err := f.svc.BrowserTrusted(f.ctx, u.ID, browser); err != nil || ok {
			t.Fatalf("trusted after signing out others = %v (%v)", ok, err)
		}
	})

	t.Run("ending one session from the list forgets it", func(t *testing.T) {
		trust(t)
		if err := f.sessions.Revoke(f.ctx, u.ID, liveSession(t)); err != nil {
			t.Fatal(err)
		}
		if n := trustedLeft(t); n != 0 {
			t.Fatalf("trusted browsers left = %d", n)
		}
	})

	t.Run("turning 2FA off forgets it", func(t *testing.T) {
		browser := trust(t)
		// Disable and recovery both delete the enrollment; trust cascades.
		if _, err := f.pool.Exec(f.ctx, `DELETE FROM user_totp WHERE user_id = $1`, u.ID); err != nil {
			t.Fatal(err)
		}
		var n int
		if err := f.pool.QueryRow(f.ctx, `SELECT count(*) FROM trusted_browsers WHERE user_id = $1`, u.ID).Scan(&n); err != nil || n != 0 {
			t.Fatalf("trusted browsers left = %d (%v)", n, err)
		}
		if _, ok, err := f.svc.BrowserTrusted(f.ctx, u.ID, browser); err != nil || ok {
			t.Fatalf("trusted after 2FA off = %v (%v)", ok, err)
		}
	})
}
