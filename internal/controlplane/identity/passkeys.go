package identity

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-webauthn/webauthn/protocol"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/passkey"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/twofactor"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/server"
)

// PasskeyRegisterPrefix is the path prefix of the passkey registration
// ceremony.
const PasskeyRegisterPrefix = AuthPrefix + "/passkeys/register"

// MyPasskeysPath is the passkey list of the signed-in user.
const MyPasskeysPath = server.APIPrefix + "/users/me/passkeys"

// maxPasskeyResponse bounds the JSON-encoded registration response. A real
// attestation (certificate chain included) is a few KB.
const maxPasskeyResponse = 64 << 10

// PasskeyRegistrar runs the registration ceremony; *passkey.Registration
// satisfies it.
type PasskeyRegistrar interface {
	Options(ctx context.Context, u db.User) (string, *protocol.CredentialCreation, error)
	Verify(ctx context.Context, u db.User, in passkey.VerifyInput) (db.PasskeyCredential, error)
}

// PasskeyManager lists, renames and removes a user's passkeys;
// *passkey.Manager satisfies it.
type PasskeyManager interface {
	List(ctx context.Context, user uuid.UUID) ([]db.PasskeyCredential, error)
	Rename(ctx context.Context, user, id uuid.UUID, name string) (db.PasskeyCredential, error)
	Delete(ctx context.Context, user, id uuid.UUID) (db.PasskeyCredential, error)
}

// UserGetter reads an active user by id; *db.Queries satisfies it.
type UserGetter interface {
	GetUserByID(ctx context.Context, id uuid.UUID) (db.User, error)
}

// PasskeysDeps are the collaborators of the passkey endpoints.
type PasskeysDeps struct {
	Registrar PasskeyRegistrar
	Manager   PasskeyManager
	Users     UserGetter
	Jobs      JobEnqueuer
}

// PasskeyOptionsResponse is the body of POST …/passkeys/register/options.
type PasskeyOptionsResponse struct {
	ChallengeID string          `json:"challenge_id" doc:"Send back with the verify request. Valid for 5 minutes, once."`
	Options     json.RawMessage `json:"options" doc:"CredentialCreationOptions ({publicKey: ...}) for navigator.credentials.create()."`
}

// PasskeyOptionsOutput is the response of POST …/passkeys/register/options.
type PasskeyOptionsOutput struct {
	Body PasskeyOptionsResponse
}

// PasskeyVerifyBody is the request body of POST …/passkeys/register/verify.
type PasskeyVerifyBody struct {
	ChallengeID string          `json:"challenge_id" minLength:"1" maxLength:"128" doc:"The challenge_id from the options response."`
	Response    json.RawMessage `json:"response" doc:"The PublicKeyCredential from navigator.credentials.create(), JSON-encoded (PublicKeyCredential.toJSON())."`
	Name        string          `json:"name,omitempty" maxLength:"64" doc:"Label shown in Security settings. Defaults to the authenticator's name (for example \"iCloud Keychain\") or the browser and OS."`
}

// PasskeyVerifyInput is the request of POST …/passkeys/register/verify.
type PasskeyVerifyInput struct {
	Body PasskeyVerifyBody
}

// Passkey is a registered passkey as listed in Security settings.
type Passkey struct {
	ID             string     `json:"id" format:"uuid"`
	Name           string     `json:"name"`
	AAGUID         string     `json:"aaguid" format:"uuid" doc:"Authenticator model; all zeros when the authenticator did not say."`
	Authenticator  string     `json:"authenticator" doc:"Vendor or product of the authenticator model (for example \"iCloud Keychain\" or \"YubiKey 5\"), or empty when the AAGUID is unknown."`
	Transports     []string   `json:"transports" doc:"Transport hints the browser reported (usb, nfc, ble, internal, hybrid)."`
	BackupEligible bool       `json:"backup_eligible" doc:"Whether the passkey can be synced across devices."`
	BackupState    bool       `json:"backup_state" doc:"Whether the passkey is currently synced."`
	CreatedAt      time.Time  `json:"created_at"`
	LastUsedAt     *time.Time `json:"last_used_at" nullable:"true" doc:"Last sign-in with this passkey, or null."`
}

// NewPasskey renders c.
func NewPasskey(c db.PasskeyCredential) Passkey {
	p := Passkey{
		ID:             c.ID.String(),
		Name:           c.Name,
		AAGUID:         c.Aaguid.String(),
		Authenticator:  passkey.AuthenticatorName(c.Aaguid),
		Transports:     c.Transports,
		BackupEligible: c.BackupEligible,
		BackupState:    c.BackupState,
		CreatedAt:      c.CreatedAt.UTC(),
	}
	if p.Transports == nil {
		p.Transports = []string{}
	}
	if c.LastUsedAt != nil {
		t := c.LastUsedAt.UTC()
		p.LastUsedAt = &t
	}
	return p
}

// PasskeyVerifyOutput is the response of POST …/passkeys/register/verify.
type PasskeyVerifyOutput struct {
	Body Passkey
}

// ListMyPasskeysOutput is the response of GET /api/v1/users/me/passkeys.
type ListMyPasskeysOutput struct {
	Body struct {
		Passkeys []Passkey `json:"passkeys" doc:"The user's passkeys, oldest first."`
	}
}

// PasskeyIDInput names one passkey of the signed-in user.
type PasskeyIDInput struct {
	ID string `path:"id" format:"uuid" doc:"Passkey id."`
}

// PasskeyRenameBody is the request body of PATCH /api/v1/users/me/passkeys/{id}.
type PasskeyRenameBody struct {
	Name string `json:"name" minLength:"1" maxLength:"64" doc:"New label shown in Security settings; surrounding spaces are trimmed."`
}

// PasskeyRenameInput is the request of PATCH /api/v1/users/me/passkeys/{id}.
type PasskeyRenameInput struct {
	ID   string `path:"id" format:"uuid" doc:"Passkey id."`
	Body PasskeyRenameBody
}

// PasskeyOutput is the response of PATCH /api/v1/users/me/passkeys/{id}.
type PasskeyOutput struct {
	Body Passkey
}

// Passkeys serves the passkey registration and management endpoints.
type Passkeys struct {
	deps   PasskeysDeps
	logger *slog.Logger
	now    func() time.Time
	// recentAuth guards registration (authz.RequireRecentAuth); nil checks
	// nothing.
	recentAuth func(huma.Context, func(huma.Context))
}

// NewPasskeys returns the passkey registration and management endpoints.
func NewPasskeys(deps PasskeysDeps, logger *slog.Logger) *Passkeys {
	return &Passkeys{deps: deps, logger: logger, now: time.Now}
}

// WithRecentAuth runs mw, authz.RequireRecentAuth with
// identity.sensitive_action_max_age, before registration options and
// verify. A passkey is a second factor that skips TOTP at sign-in and
// outlives "sign out everywhere", so a stolen session must not be able to
// add one: an older sign-in answers reauth_required, as enabling TOTP does.
// authz imports this package, hence the middleware is passed in.
func (p *Passkeys) WithRecentAuth(mw func(huma.Context, func(huma.Context))) *Passkeys {
	p.recentAuth = mw
	return p
}

// Register mounts POST …/passkeys/register/options and …/register/verify,
// and GET, PATCH and DELETE under /api/v1/users/me/passkeys. They declare the
// session scheme, so authn.Middleware must be installed on api before.
func (p *Passkeys) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	var recent huma.Middlewares
	if p.recentAuth != nil {
		recent = huma.Middlewares{p.recentAuth}
	}
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "passkey-register-options",
		Method:      http.MethodPost,
		Path:        PasskeyRegisterPrefix + "/options",
		Summary:     "Start registering a passkey",
		Description: "Starts adding a passkey to the signed-in user. Returns a `challenge_id` (valid 5 minutes, once) and the " +
			"`options` for `navigator.credentials.create()`. The user handle is the user id; the user's existing passkeys are excluded. " +
			"Needs a recent sign-in (`identity.sensitive_action_max_age`, 403 `reauth_required` otherwise; see `/auth/reauth`).",
		Tags:        []string{server.TagAuth},
		Security:    security,
		Middlewares: recent,
	}, CodeUnauthenticated, CodeSessionExpired, CodeReauthRequired, CodeInternal), p.options)

	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "passkey-register-verify",
		Method:      http.MethodPost,
		Path:        PasskeyRegisterPrefix + "/verify",
		Summary:     "Finish registering a passkey",
		Description: "Verifies the authenticator's response to the options of `challenge_id` and stores the passkey. " +
			"Without `name` it is named after the authenticator (or the browser and OS). " +
			"Answers 401 `passkey_failed` when the challenge is unknown, expired or used, or the response does not verify, " +
			"and 409 `passkey_already_registered` for a credential that is already registered. " +
			"Audited as `passkey.added`; the user is emailed a security alert. " +
			"Needs a recent sign-in, like the options request (403 `reauth_required` otherwise).",
		Tags:          []string{server.TagAuth},
		Security:      security,
		DefaultStatus: http.StatusCreated,
		Middlewares:   recent,
	}, CodeInvalidRequest, CodeUnauthenticated, CodeSessionExpired, CodeReauthRequired, CodePasskeyFailed, CodePasskeyExists, CodeInternal), p.verify)

	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "list-my-passkeys",
		Method:      http.MethodGet,
		Path:        MyPasskeysPath,
		Summary:     "List my passkeys",
		Description: "Lists the signed-in user's passkeys, oldest first, with name, authenticator vendor, backup state and when each was added and last used.",
		Tags:        []string{server.TagUsers},
		Security:    security,
	}, CodeUnauthenticated, CodeSessionExpired, CodeInternal), p.list)

	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "rename-my-passkey",
		Method:      http.MethodPatch,
		Path:        MyPasskeysPath + "/{id}",
		Summary:     "Rename a passkey",
		Description: "Renames one of the signed-in user's passkeys. Answers 400 `invalid_request` for a blank name and 410 " +
			"`passkey_gone` for an id that is not one of the user's passkeys. Audited as `passkey.renamed`.",
		Tags:     []string{server.TagUsers},
		Security: security,
	}, CodeInvalidRequest, CodeUnauthenticated, CodeSessionExpired, CodePasskeyGone, CodeInternal), p.rename)

	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "delete-my-passkey",
		Method:      http.MethodDelete,
		Path:        MyPasskeysPath + "/{id}",
		Summary:     "Remove a passkey",
		Description: "Removes one of the signed-in user's passkeys; it can no longer be used to sign in. Answers 410 " +
			"`passkey_gone` for an id that is not one of the user's passkeys, and 403 `two_factor_required` when it is their last second factor (no authenticator app, no other passkey) and an organization of theirs requires two-factor authentication. Audited as `passkey.removed`; " +
			"the user is emailed a security alert.",
		Tags:          []string{server.TagUsers},
		Security:      security,
		DefaultStatus: http.StatusNoContent,
	}, CodeUnauthenticated, CodeSessionExpired, CodePasskeyGone, CodeTwoFactorRequired, CodeInternal), p.remove)
}

func (p *Passkeys) options(ctx context.Context, _ *struct{}) (*PasskeyOptionsOutput, error) {
	u, err := p.user(ctx)
	if err != nil {
		return nil, err
	}
	id, creation, err := p.deps.Registrar.Options(ctx, u)
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey register options", "error", err)
		return nil, Err(CodeInternal)
	}
	b, err := json.Marshal(creation)
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey register options: encode", "error", err)
		return nil, Err(CodeInternal)
	}
	return &PasskeyOptionsOutput{Body: PasskeyOptionsResponse{ChallengeID: id, Options: b}}, nil
}

func (p *Passkeys) verify(ctx context.Context, in *PasskeyVerifyInput) (*PasskeyVerifyOutput, error) {
	if len(in.Body.Response) == 0 || len(in.Body.Response) > maxPasskeyResponse {
		return nil, Err(CodeInvalidRequest)
	}
	u, err := p.user(ctx)
	if err != nil {
		return nil, err
	}
	req := audit.RequestFrom(ctx)
	cred, err := p.deps.Registrar.Verify(ctx, u, passkey.VerifyInput{
		ChallengeID: in.Body.ChallengeID,
		Response:    in.Body.Response,
		Name:        in.Body.Name,
		UserAgent:   req.UserAgent,
	})
	switch {
	case err == nil:
	case errors.Is(err, passkey.ErrChallengeNotFound), errors.Is(err, passkey.ErrVerification):
		p.logger.InfoContext(ctx, "passkey register verify rejected", "error", err)
		return nil, Err(CodePasskeyFailed)
	case errors.Is(err, passkey.ErrCredentialExists):
		return nil, Err(CodePasskeyExists)
	default:
		p.logger.ErrorContext(ctx, "passkey register verify", "error", err)
		return nil, Err(CodeInternal)
	}

	// The passkey is stored; a failed alert is logged, not returned.
	p.alert(ctx, u, email.SecurityChangePasskeyAdded, cred.Name)
	return &PasskeyVerifyOutput{Body: NewPasskey(cred)}, nil
}

func (p *Passkeys) list(ctx context.Context, _ *struct{}) (*ListMyPasskeysOutput, error) {
	u, err := p.user(ctx)
	if err != nil {
		return nil, err
	}
	creds, err := p.deps.Manager.List(ctx, u.ID)
	if err != nil {
		p.logger.ErrorContext(ctx, "list passkeys", "error", err)
		return nil, Err(CodeInternal)
	}
	out := &ListMyPasskeysOutput{}
	out.Body.Passkeys = make([]Passkey, len(creds))
	for i, c := range creds {
		out.Body.Passkeys[i] = NewPasskey(c)
	}
	return out, nil
}

func (p *Passkeys) rename(ctx context.Context, in *PasskeyRenameInput) (*PasskeyOutput, error) {
	name := passkey.ClampName(in.Body.Name)
	if name == "" {
		return nil, Err(CodeInvalidRequest)
	}
	u, err := p.user(ctx)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.ID)
	if err != nil {
		return nil, Err(CodePasskeyGone)
	}
	cred, err := p.deps.Manager.Rename(ctx, u.ID, id, name)
	switch {
	case err == nil:
		return &PasskeyOutput{Body: NewPasskey(cred)}, nil
	case errors.Is(err, passkey.ErrNotFound):
		return nil, Err(CodePasskeyGone)
	default:
		p.logger.ErrorContext(ctx, "rename passkey", "error", err)
		return nil, Err(CodeInternal)
	}
}

func (p *Passkeys) remove(ctx context.Context, in *PasskeyIDInput) (*struct{}, error) {
	u, err := p.user(ctx)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.ID)
	if err != nil {
		return nil, Err(CodePasskeyGone)
	}
	removed, err := p.deps.Manager.Delete(ctx, u.ID, id)
	switch {
	case err == nil:
	case errors.Is(err, passkey.ErrNotFound):
		return nil, Err(CodePasskeyGone)
	case errors.Is(err, twofactor.ErrRequiredByOrg):
		return nil, ErrOrgRequiresTwoFactor()
	default:
		p.logger.ErrorContext(ctx, "delete passkey", "error", err)
		return nil, Err(CodeInternal)
	}
	// The passkey is removed; a failed alert is logged, not returned.
	p.alert(ctx, u, email.SecurityChangePasskeyRemoved, removed.Name)
	return nil, nil
}

// alert enqueues a security_change email of change to u, naming the
// passkey. A failure is logged: the change it reports is already committed.
func (p *Passkeys) alert(ctx context.Context, u db.User, change, name string) {
	req := audit.RequestFrom(ctx)
	ip := "unknown"
	if req.IP.IsValid() {
		ip = req.IP.String()
	}
	job := email.SendArgs{To: u.Email, Template: email.TemplateSecurityChange, Data: map[string]any{
		"change": change,
		"detail": name,
		"device": session.DeviceLabel(req.UserAgent),
		"ip":     ip,
		"time":   p.now().UTC(),
	}}
	if _, err := p.deps.Jobs.Insert(ctx, job, nil); err != nil {
		p.logger.ErrorContext(ctx, "passkey: enqueue security alert", "change", change, "error", err)
	}
}

// user loads the signed-in user. A user deleted while their access token is
// still valid answers session_expired.
func (p *Passkeys) user(ctx context.Context) (db.User, error) {
	pr, ok := authn.FromContext(ctx)
	if !ok || pr.Kind != authn.KindUser {
		return db.User{}, Err(CodeUnauthenticated)
	}
	u, err := p.deps.Users.GetUserByID(ctx, pr.UserID)
	if errors.Is(err, pgx.ErrNoRows) {
		return db.User{}, Err(CodeSessionExpired)
	}
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey: load user", "error", err)
		return db.User{}, Err(CodeInternal)
	}
	return u, nil
}
