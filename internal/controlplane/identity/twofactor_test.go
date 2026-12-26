package identity

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/twofactor"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ratelimit"
)

// fakeTwoFactor is a TwoFactorService that counts the calls that got
// through.
type fakeTwoFactor struct{ calls int }

func (f *fakeTwoFactor) Enable(context.Context, uuid.UUID, uuid.UUID) (twofactor.Enrollment, error) {
	f.calls++
	return twofactor.Enrollment{Secret: "S", URI: "otpauth://totp/x"}, nil
}

func (f *fakeTwoFactor) Verify(context.Context, uuid.UUID, uuid.UUID, string, string) ([]string, error) {
	f.calls++
	return []string{"abcd-efgh"}, nil
}

func (f *fakeTwoFactor) Status(context.Context, uuid.UUID, uuid.UUID) (twofactor.Status, error) {
	f.calls++
	return twofactor.Status{}, nil
}

func (f *fakeTwoFactor) Disable(context.Context, uuid.UUID, uuid.UUID, twofactor.Proof) error {
	f.calls++
	return nil
}

func (f *fakeTwoFactor) StartReplace(context.Context, uuid.UUID, uuid.UUID) (twofactor.Enrollment, error) {
	f.calls++
	return twofactor.Enrollment{Secret: "S", URI: "otpauth://totp/x"}, nil
}

func (f *fakeTwoFactor) ConfirmReplace(context.Context, uuid.UUID, uuid.UUID, string, string) error {
	f.calls++
	return nil
}

func (f *fakeTwoFactor) RegenerateBackupCodes(context.Context, uuid.UUID, uuid.UUID, twofactor.Proof) ([]string, error) {
	f.calls++
	return []string{"abcd-efgh"}, nil
}

// newTwoFactorAPI serves tf as a signed-in user; with limited, the code
// checks are rate limited by a limiter without Valkey (so they fail closed).
func newTwoFactorAPI(t *testing.T, svc TwoFactorService, limited bool) humatest.TestAPI {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	tf := NewTwoFactor(svc, logger)
	if limited {
		limiter, err := ratelimit.New(nil, logger, nil)
		if err != nil {
			t.Fatal(err)
		}
		tf.WithRateLimit(limiter, ratelimit.Rate{Limit: 10, Window: time.Minute})
	}
	_, api := humatest.New(t)
	p := authn.Principal{Kind: authn.KindUser, UserID: uuid.New(), SessionID: uuid.New()}
	api.UseMiddleware(func(ctx huma.Context, next func(huma.Context)) {
		next(huma.WithContext(ctx, authn.WithPrincipal(ctx.Context(), p)))
	})
	tf.Register(api)
	return api
}

func TestTwoFactorSettingsRateLimit(t *testing.T) {
	checks := []struct{ path, field, value string }{
		{"/verify", "code", "123456"},
		{"/disable", "code", "123456"},
		{"/backup-codes/regenerate", "code", "123456"},
		{"/replace/verify", "code", "123456"},
	}
	t.Run("unlimited without a limiter", func(t *testing.T) {
		svc := &fakeTwoFactor{}
		api := newTwoFactorAPI(t, svc, false)
		for _, c := range checks {
			if r := api.Post(TwoFactorPrefix+c.path, map[string]any{c.field: c.value}); r.Code >= 300 {
				t.Fatalf("%s: %d %s", c.path, r.Code, r.Body)
			}
		}
		if svc.calls != len(checks) {
			t.Fatalf("calls = %d", svc.calls)
		}
	})
	t.Run("code checks fail closed when the limiter is down", func(t *testing.T) {
		svc := &fakeTwoFactor{}
		api := newTwoFactorAPI(t, svc, true)
		for _, c := range checks {
			if r := api.Post(TwoFactorPrefix+c.path, map[string]any{c.field: c.value}); r.Code != http.StatusServiceUnavailable {
				t.Fatalf("%s: %d %s", c.path, r.Code, r.Body)
			}
		}
		if svc.calls != 0 {
			t.Fatalf("service reached %d times", svc.calls)
		}
		// Starting setup and reading the status check no code: not limited.
		if r := api.Post(TwoFactorPrefix + "/enable"); r.Code != http.StatusOK {
			t.Fatalf("enable: %d %s", r.Code, r.Body)
		}
		if r := api.Get(TwoFactorPrefix + "/status"); r.Code != http.StatusOK {
			t.Fatalf("status: %d %s", r.Code, r.Body)
		}
	})
}
