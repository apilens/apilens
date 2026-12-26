//go:build integration

package identity

import (
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/twofactor"
	"github.com/apilens/apilens/internal/platform/email"
)

func (f *twoFactorFixture) startReplace(t *testing.T, auth string) (secret, pendingID string) {
	t.Helper()
	resp := f.api.Post(TwoFactorPrefix+"/replace", auth)
	if resp.Code != http.StatusOK {
		t.Fatalf("replace: %d %s", resp.Code, resp.Body)
	}
	var out struct {
		Secret    string `json:"secret"`
		PendingID string `json:"pending_id"`
	}
	if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out.Secret, out.PendingID
}

func TestTwoFactorReplace(t *testing.T) {
	f := setupTwoFactor(t)
	u, auth := f.signIn(t, "replace@example.com")
	verify := TwoFactorPrefix + "/replace/verify"

	resp := f.api.Post(TwoFactorPrefix+"/replace", auth)
	expectProblem(t, "not enabled", resp, http.StatusConflict, CodeNotEnabled)

	old, codes := f.confirm(t, auth)
	resp = f.api.Post(verify, auth, map[string]any{"code": code(t, old)})
	expectProblem(t, "nothing pending", resp, http.StatusBadRequest, CodeInvalidRequest)

	first, firstID := f.startReplace(t, auth)
	next, nextID := f.startReplace(t, auth)
	if first == next || first == old || firstID == nextID {
		t.Fatal("each replace must make a new secret")
	}
	// Until confirmed, sign-in still takes the old app's codes.
	if _, _, err := f.svc.SignIn(f.ctx, u.ID, twofactor.Proof{Code: code(t, old)}); err != nil {
		t.Fatalf("old app before confirm: %v", err)
	}
	mails := len(f.jobs.emails())

	resp = f.api.Post(verify, auth, map[string]any{"code": code(t, first), "pending_id": firstID})
	expectProblem(t, "replaced replacement", resp, http.StatusConflict, CodePendingReplaced)
	resp = f.api.Post(verify, auth, map[string]any{"code": wrongCode(code(t, next)), "pending_id": nextID})
	expectProblem(t, "wrong code", resp, http.StatusUnauthorized, CodeInvalidTOTP)
	if len(f.events(t, u.ID, audit.TOTPReplaced)) != 0 || len(f.jobs.emails()) != mails {
		t.Fatal("no audit or email before the swap")
	}

	if resp := f.api.Post(verify, auth, map[string]any{"code": code(t, next), "pending_id": nextID}); resp.Code != http.StatusNoContent {
		t.Fatalf("confirm replace: %d %s", resp.Code, resp.Body)
	}
	// The old app stops working at once; the new one and the backup codes work.
	if c1, c2 := code(t, old), code(t, next); c1 != c2 {
		if _, _, err := f.svc.SignIn(f.ctx, u.ID, twofactor.Proof{Code: c1}); !errors.Is(err, twofactor.ErrInvalidCode) {
			t.Fatalf("old app after replace: %v", err)
		}
	}
	if _, _, err := f.svc.SignIn(f.ctx, u.ID, twofactor.Proof{Code: code(t, next)}); err != nil {
		t.Fatalf("new app: %v", err)
	}
	if st := f.status(t, auth); !st.Enabled || st.BackupCodesRemaining != len(codes) {
		t.Fatalf("after replace: %+v", st)
	}
	if _, _, err := f.svc.SignIn(f.ctx, u.ID, twofactor.Proof{BackupCode: codes[0]}); err != nil {
		t.Fatalf("backup codes are kept: %v", err)
	}
	row, err := f.q.GetTOTPForUser(f.ctx, u.ID)
	if err != nil || row.PendingSecretEnc != nil || row.PendingCreatedAt != nil {
		t.Fatalf("pending replacement must be cleared: %+v %v", row, err)
	}
	if len(f.events(t, u.ID, audit.TOTPReplaced)) != 1 {
		t.Fatal("want one totp.replaced event")
	}
	all := f.jobs.emails()
	if len(all) != mails+1 {
		t.Fatalf("emails = %d, want %d", len(all), mails+1)
	}
	if m := all[len(all)-1]; m.To != "replace@example.com" || m.Template != email.TemplateSecurityChange || m.Data["change"] != email.SecurityChangeTOTPReplaced {
		t.Fatalf("email = %+v", m)
	}
	// Nothing left to confirm.
	resp = f.api.Post(verify, auth, map[string]any{"code": code(t, next)})
	expectProblem(t, "confirmed twice", resp, http.StatusBadRequest, CodeInvalidRequest)
}
