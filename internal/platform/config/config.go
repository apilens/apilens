// Package config loads and validates the binary's configuration.
//
// Precedence (lowest to highest): built-in defaults, an optional YAML file,
// APILENS_* environment variables, command-line flags. Nested keys use a
// double underscore in env vars: APILENS_POSTGRES__MAX_CONNS -> postgres.max_conns.
package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"net"
	"net/mail"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/knadh/koanf/parsers/yaml"
	"github.com/knadh/koanf/providers/confmap"
	"github.com/knadh/koanf/providers/env/v2"
	"github.com/knadh/koanf/providers/file"
	"github.com/knadh/koanf/v2"
	"golang.org/x/net/publicsuffix"
)

// EnvPrefix is the prefix for environment overrides.
const EnvPrefix = "APILENS_"

// Config is the full runtime configuration.
type Config struct {
	Target     []string         `koanf:"target"`
	Server     ServerConfig     `koanf:"server"`
	Log        LogConfig        `koanf:"log"`
	Postgres   PostgresConfig   `koanf:"postgres"`
	ClickHouse ClickHouseConfig `koanf:"clickhouse"`
	Valkey     ValkeyConfig     `koanf:"valkey"`
	Ingest     IngestConfig     `koanf:"ingest"`
	Sink       SinkConfig       `koanf:"sink"`
	OTel       OTelConfig       `koanf:"otel"`
	Identity   IdentityConfig   `koanf:"identity"`
	Jobs       JobsConfig       `koanf:"jobs"`
	Authz      AuthzConfig      `koanf:"authz"`
	Email      EmailConfig      `koanf:"email"`
	Exports    ExportsConfig    `koanf:"exports"`
	Query      QueryConfig      `koanf:"query"`
	Alerts     AlertsConfig     `koanf:"alerts"`
	Retention  RetentionConfig  `koanf:"retention"`
	Access     AccessConfig     `koanf:"access"`
	Audit      AuditConfig      `koanf:"audit"`
	// Integrations configures links to outside tools.
	Integrations IntegrationsConfig `koanf:"integrations"`
	Project      ProjectConfig      `koanf:"project"`
	// Sections releases console sections that are still being built.
	Sections SectionsConfig `koanf:"sections"`
	// Replay configures session replay (ADR 0020, 0021, 0023).
	Replay ReplayConfig `koanf:"replay"`
}

// SectionsConfig releases the sections of the incidents work
// (docs/specs/incidents.md) one at a time, so each can ship before the
// whole feature is ready. A section that is off shows "Coming soon"; every
// switch is off by default.
type SectionsConfig struct {
	// Incidents shows the Incidents pages and the open-incident badge.
	Incidents bool `koanf:"incidents"`
	// Errors shows the Errors page (Issues).
	Errors bool `koanf:"errors"`
	// NotificationChannels shows the Notification channels settings.
	NotificationChannels bool `koanf:"notification_channels"`
	// Detectors shows the Detector settings and lets the built-in
	// Detectors evaluate and notify.
	Detectors bool `koanf:"detectors"`
	// Rum shows Session replay of the browser app (ADR 0020).
	Rum bool `koanf:"rum"`
	// Logs shows the Logs page (ADR 0025).
	Logs bool `koanf:"logs"`
}

// AccessConfig configures project access management.
type AccessConfig struct {
	// MaxDirectMembersPerProject bounds the people added to one project
	// directly (project_members rows); granting one more answers
	// member_limit_reached. Org owners and admins and people with access
	// through the default access do not count. 0 disables it.
	MaxDirectMembersPerProject int `koanf:"max_direct_members_per_project"`
}

// IntegrationsConfig configures links to outside tools.
type IntegrationsConfig struct {
	// AllowAnyRepositoryHost lets a project's repository link name any
	// https host (self-hosted GitLab, Gitea, ...), not only github.com,
	// gitlab.com and bitbucket.org. Commit and release links are derived
	// for those three hosts only.
	AllowAnyRepositoryHost bool `koanf:"allow_any_repository_host"`
	// GitHubApp is the optional GitHub App behind the per-project GitHub
	// connection (ADR 0026): commits CI did not send, and blame for
	// suspect commits. Off when app_id is unset.
	GitHubApp GitHubAppConfig `koanf:"github_app"`
}

// ServerConfig configures the shared HTTP server.
type ServerConfig struct {
	Addr              string        `koanf:"addr"`
	AdminAddr         string        `koanf:"admin_addr"` // pprof; empty disables
	ReadHeaderTimeout time.Duration `koanf:"read_header_timeout"`
	ReadTimeout       time.Duration `koanf:"read_timeout"`
	WriteTimeout      time.Duration `koanf:"write_timeout"`
	IdleTimeout       time.Duration `koanf:"idle_timeout"`
	ShutdownTimeout   time.Duration `koanf:"shutdown_timeout"`
}

// LogConfig configures slog.
type LogConfig struct {
	Level  string `koanf:"level"`  // debug|info|warn|error
	Format string `koanf:"format"` // json|text
}

// PostgresConfig configures the pgx pool.
type PostgresConfig struct {
	URL      string `koanf:"url"`
	MaxConns int32  `koanf:"max_conns"`
}

// ClickHouseConfig configures the native-protocol ClickHouse client.
type ClickHouseConfig struct {
	Addr         []string      `koanf:"addr"`
	Database     string        `koanf:"database"`
	Username     string        `koanf:"username"`
	Password     string        `koanf:"password"`
	Secure       bool          `koanf:"secure"`
	MaxOpenConns int           `koanf:"max_open_conns"`
	DialTimeout  time.Duration `koanf:"dial_timeout"`
	// Cluster enables ON CLUSTER DDL for replicated deployments. Empty means
	// single node.
	Cluster string `koanf:"cluster"`
}

// ValkeyConfig configures the Valkey client. An empty Addr disables Valkey;
// caches then fall back to TTL-only invalidation.
type ValkeyConfig struct {
	Addr     []string `koanf:"addr"`
	Username string   `koanf:"username"`
	Password string   `koanf:"password"`
}

// Enabled reports whether a Valkey address is configured.
func (v ValkeyConfig) Enabled() bool { return len(v.Addr) > 0 }

// IngestConfig configures the edge role.
type IngestConfig struct {
	MaxBodyBytes int64 `koanf:"max_body_bytes"`
	// MaxPayloadBytesLimit is the largest body cap (max_payload_bytes) an
	// app's capture policy may set; ingest stores at most this much of each
	// request or response body. Between 64 KiB and max_body_bytes.
	MaxPayloadBytesLimit int64         `koanf:"max_payload_bytes_limit"`
	MaxRecordsPerRequest int           `koanf:"max_records_per_request"`
	KeyCacheSize         int           `koanf:"key_cache_size"`
	KeyCacheTTL          time.Duration `koanf:"key_cache_ttl"`
	KeyNegativeTTL       time.Duration `koanf:"key_negative_ttl"`
	AppCacheTTL          time.Duration `koanf:"app_cache_ttl"`
	// MaxAppsPerProject bounds the apps (archived ones included) ingest may
	// grow a project to by creating apps from SDK app names; 0 disables it.
	MaxAppsPerProject int `koanf:"max_apps_per_project"`
	// MaxNewAppsPerHour bounds the apps ingest creates in one project per
	// rolling hour (a guard against app names that change per process); 0
	// disables it.
	MaxNewAppsPerHour int         `koanf:"max_new_apps_per_hour"`
	Quota             QuotaConfig `koanf:"quota"`
	Spike             SpikeConfig `koanf:"spike"`
	// RecordKeyIP stores the client IP of an API key's last ingest request
	// (api_keys.last_used_ip, personal data) for access reviews. When false
	// the IP is not recorded and a recorded one is cleared on next use.
	RecordKeyIP bool `koanf:"record_key_ip"`
	// MaxKeysPerProject bounds the active (not revoked, not expired) API
	// keys of a project; creating one more answers key_limit_reached. 0
	// disables it.
	MaxKeysPerProject int `koanf:"max_keys_per_project"`
	// AuthFailuresPerIP bounds the ingest calls refused for an unknown API
	// key (401) per client IP: a token bucket of Limit refilled over Window,
	// kept in each ingest process. Once it is empty, calls from that IP get
	// 429 before their key is looked up, so a flood of made-up keys does not
	// reach Postgres. The client IP honours
	// identity.rate_limits.trusted_proxies. A zero Limit disables it.
	AuthFailuresPerIP RateLimit `koanf:"auth_failures_per_ip"`
	// MaxJSONObjects bounds the JSON objects in one ingest body, counted on
	// the decompressed bytes before the body is decoded: a small compressed
	// body of millions of empty objects would otherwise decode into far more
	// memory than its size. Over it the call gets 413. 0 disables it.
	MaxJSONObjects int `koanf:"max_json_objects"`
	// MaxConcurrentBodies bounds the ingest calls with a body handled at
	// once by one process; a call over it gets 503 with Retry-After at once.
	// 0 disables it.
	MaxConcurrentBodies int `koanf:"max_concurrent_bodies"`
	// RUM bounds browser data, which is sent with public keys.
	RUM RUMLimitsConfig `koanf:"rum"`
}

// RUMLimitsConfig bounds browser data (POST /v1/rum and /v1/rum/replay): a
// browser key sits in the page source and its Origin check is only as good
// as the client sending it. Both limits are token buckets in Valkey shared
// by every edge replica, charged with the project quota; without Valkey they
// are not enforced, as per-key rate limits are not. Over a limit a call gets
// 429 with Retry-After. Zero disables a limit.
type RUMLimitsConfig struct {
	// EventsPerIPPerMinute bounds the events (and replay segments) one
	// client IP may send per minute, for all projects. The client IP
	// honours identity.rate_limits.trusted_proxies.
	EventsPerIPPerMinute int64 `koanf:"events_per_ip_per_minute"`
	// KeyEventsPerMinute is the rate limit of a browser key that has no
	// rate_limit_per_minute of its own.
	KeyEventsPerMinute int64 `koanf:"key_events_per_minute"`
}

// QuotaConfig caps how much one project may ingest. Each limit is a token
// bucket in Valkey shared by every edge replica; zero disables it. Requests
// over a limit get 429 with Retry-After.
type QuotaConfig struct {
	// RecordsPerMinute bounds records (requests, logs, spans, deploys) per
	// project per minute. It must admit one full batch, so when set it is
	// at least ingest.max_records_per_request.
	RecordsPerMinute int64 `koanf:"records_per_minute"`
	// BytesPerDay bounds decompressed body bytes per project per day. When
	// set it is at least ingest.max_body_bytes.
	BytesPerDay int64 `koanf:"bytes_per_day"`
}

// Enabled reports whether any quota is set.
func (q QuotaConfig) Enabled() bool { return q.RecordsPerMinute > 0 || q.BytesPerDay > 0 }

// ForProject returns the limits of one project: each of its own limits
// (projects.quota_records_per_minute, projects.quota_bytes_per_day) that is
// set replaces the install default in q; nil keeps the default, 0 means
// unlimited for the project.
func (q QuotaConfig) ForProject(recordsPerMinute, bytesPerDay *int64) QuotaConfig {
	if recordsPerMinute != nil {
		q.RecordsPerMinute = max(*recordsPerMinute, 0)
	}
	if bytesPerDay != nil {
		q.BytesPerDay = max(*bytesPerDay, 0)
	}
	return q
}

// SpikeConfig configures spike protection: while a project ingests far more
// request records in a minute than it usually does, the edge stores its
// successful requests as base records only (no headers or bodies) and
// answers X-APILens-Capture: limited. Nothing is refused. It needs Valkey
// (the per-minute and per-day counters); without it spikes are not detected.
type SpikeConfig struct {
	Enabled bool `koanf:"enabled"`
	// Multiplier: a minute is a spike when its accepted records exceed
	// Multiplier times the project's baseline (its average accepted records
	// per minute over the last 7 complete UTC days). At least 1.
	Multiplier float64 `koanf:"multiplier"`
	// FloorPerMinute: a minute below this many accepted records is never a
	// spike, whatever the baseline. At least 1.
	FloorPerMinute int64 `koanf:"floor_per_minute"`
}

// SinkConfig configures how ingested rows reach ClickHouse.
type SinkConfig struct {
	Mode          string        `koanf:"mode"` // direct (kafka arrives in M3)
	Ack           string        `koanf:"ack"`  // flush: reply after the batch is stored; enqueue: reply once buffered
	BatchSize     int           `koanf:"batch_size"`
	FlushInterval time.Duration `koanf:"flush_interval"`
	QueueSize     int           `koanf:"queue_size"`
	InsertTimeout time.Duration `koanf:"insert_timeout"` // bound of one insert attempt
	// RetryWindow is how long a failing insert is retried with exponential
	// backoff before its submitters get 503 (D7: never drop silently).
	RetryWindow time.Duration `koanf:"retry_window"`
	// SpoolDir is where batches that still fail after RetryWindow are kept
	// on local disk and replayed from once ClickHouse is back, instead of
	// being answered 503; empty means apilens-spool under the OS temp
	// directory. Give it a persistent volume so a restart keeps the batches.
	SpoolDir string `koanf:"spool_dir"`
	// SpoolMaxBytes bounds the spool; past it, batches fail with 503 as
	// without a spool. 0 turns the spool off.
	SpoolMaxBytes int64 `koanf:"spool_max_bytes"`
}

// OTelConfig configures APILens's own tracing. An empty Endpoint disables it.
type OTelConfig struct {
	Endpoint    string  `koanf:"endpoint"`
	Insecure    bool    `koanf:"insecure"`
	ServiceName string  `koanf:"service_name"`
	SampleRatio float64 `koanf:"sample_ratio"`
}

// ExportsConfig configures where request log exports (CSV, gzip) are kept
// until they expire. Dir is a local directory, the store of a single-VM
// install; empty means apilens-exports under the OS temp directory. The
// query role both writes and serves the files, so every query process must
// see the same directory.
type ExportsConfig struct {
	Dir string `koanf:"dir"`
	// MaxActivePerUser and MaxActivePerProject cap the exports queued or
	// running at once for one user and for one project; another answers
	// 429 until one finishes.
	MaxActivePerUser    int `koanf:"max_active_per_user"`
	MaxActivePerProject int `koanf:"max_active_per_project"`
	// MaxRowsToRead and MaxBytesToRead bound what one export query may read
	// in ClickHouse (max_rows_to_read, max_bytes_to_read); past them the
	// export fails instead of scanning on.
	MaxRowsToRead  int64 `koanf:"max_rows_to_read"`
	MaxBytesToRead int64 `koanf:"max_bytes_to_read"`
}

// QueryConfig bounds the dashboard reads that have not moved onto the query
// engine yet. MaxRowsToRead and MaxBytesToRead are each read's
// max_rows_to_read and max_bytes_to_read in ClickHouse: past them the read
// fails instead of scanning on. MaxConcurrentPerProject caps the reads of
// one project running at once in each query process; more wait for a slot.
type QueryConfig struct {
	MaxRowsToRead           int64 `koanf:"max_rows_to_read"`
	MaxBytesToRead          int64 `koanf:"max_bytes_to_read"`
	MaxConcurrentPerProject int   `koanf:"max_concurrent_per_project"`
}

// AlertsConfig configures alerting. HealthChecksAllowPrivate lets active
// HTTP health checks reach loopback, private and link-local addresses, and
// WebhooksAllowPrivate lets Slack, Teams and webhook notifications (and their
// test sends) post to them. Both are off by default, since the requests run
// from the APILens server (server-side request forgery); a self-hosted install
// whose services or on-call router sit on its own network, or a local demo
// with a receiver on localhost, turns them on. Channel URLs stay https-only.
type AlertsConfig struct {
	HealthChecksAllowPrivate bool `koanf:"health_checks_allow_private"`
	WebhooksAllowPrivate     bool `koanf:"webhooks_allow_private"`
}

// JobsConfig configures the River background-job client. Roles that run
// workers (identity in M2, worker later) start the worker loop only when
// Enabled; otherwise the client can still enqueue jobs.
type JobsConfig struct {
	Enabled bool `koanf:"enabled"`
	// MaxWorkers bounds concurrently running jobs on the default queue.
	MaxWorkers int `koanf:"max_workers"`
	// MetricsInterval is how often queue depth is sampled for /metrics.
	MetricsInterval time.Duration `koanf:"metrics_interval"`
}

// KeyEncryptionKeySize is the required length of identity.key_encryption_key
// once base64-decoded (AES-256).
const KeyEncryptionKeySize = 32

// IdentityConfig configures the identity role: token issuance, sessions,
// email codes and WebAuthn.
type IdentityConfig struct {
	// Issuer is the `iss` of issued tokens and the base of the JWKS URL.
	Issuer string `koanf:"issuer"`
	// PublicUIURL is the origin users open the dashboard at; used for links
	// in emails and OAuth redirects.
	PublicUIURL string `koanf:"public_ui_url"`
	// CookieDomain scopes session cookies. Empty means host-only.
	CookieDomain    string        `koanf:"cookie_domain"`
	AccessTokenTTL  time.Duration `koanf:"access_token_ttl"`
	RefreshTokenTTL time.Duration `koanf:"refresh_token_ttl"`
	// RefreshTokenTTLShort applies when "remember me" is off.
	RefreshTokenTTLShort time.Duration `koanf:"refresh_token_ttl_short"`
	EmailCodeTTL         time.Duration `koanf:"email_code_ttl"`
	EmailCodeMaxAttempts int           `koanf:"email_code_max_attempts"`
	// DevEmailCode, when set, is the code every sign-in email carries instead
	// of a random one, so dev sign-ins need no inbox. DEV ONLY. Six digits.
	// Refused unless public_ui_url is on localhost or a loopback address:
	// anywhere reachable, a known code lets anyone sign in as anyone. Never
	// set it anywhere real.
	DevEmailCode string `koanf:"dev_email_code"`
	// PreAuthTTL bounds the window between the first factor and MFA.
	PreAuthTTL time.Duration `koanf:"pre_auth_ttl"`
	// RecoveryDelay is the cooling-off period between requesting account
	// recovery (2FA device lost) and being allowed to confirm it.
	RecoveryDelay time.Duration `koanf:"recovery_delay"`
	// SensitiveActionMaxAge is how old a sign-in may be for sensitive API
	// operations (project delete, API key create, ...); older sessions are
	// answered reauth_required.
	SensitiveActionMaxAge time.Duration `koanf:"sensitive_action_max_age"`
	// KeyEncryptionKey is 32 bytes, base64-encoded. It encrypts signing keys
	// and TOTP secrets at rest. Required when the identity role runs.
	KeyEncryptionKey string           `koanf:"key_encryption_key"`
	WebAuthn         WebAuthnConfig   `koanf:"webauthn"`
	RateLimits       RateLimitsConfig `koanf:"rate_limits"`
	// CORSOrigins are browser origins allowed to call /api/v1/auth/*
	// cross-origin. Empty (the default) disables CORS: the UI calls identity
	// server-side, and browsers reach it only through top-level navigations.
	CORSOrigins []string `koanf:"cors_origins"`
	// OIDCProvider configures APILens as an OpenID Connect provider and
	// OAuth 2.0 authorization server for MCP clients, agents and service
	// accounts (ADR 0005).
	OIDCProvider OIDCProviderConfig `koanf:"oidc_provider"`
	// Google is the optional "Continue with Google" sign-in, enabled when
	// its client ID and secret are set.
	Google GoogleConfig `koanf:"google"`
}

// GoogleConfig holds the Google OAuth client's credentials.
type GoogleConfig struct {
	ClientID     string `koanf:"client_id"`
	ClientSecret string `koanf:"client_secret"`
}

// Enabled reports whether Google sign-in is configured.
func (g GoogleConfig) Enabled() bool { return g.ClientID != "" && g.ClientSecret != "" }

// GoogleCallbackPath is where Google redirects back to, under identity.issuer.
const GoogleCallbackPath = "/api/v1/auth/google/callback"

// GoogleRedirectURI is the callback URL to register in the Google OAuth client.
func (i IdentityConfig) GoogleRedirectURI() string {
	return strings.TrimRight(i.Issuer, "/") + GoogleCallbackPath
}

// OIDCProviderConfig configures the built-in OpenID Connect provider.
type OIDCProviderConfig struct {
	// Enabled mounts /.well-known/openid-configuration and /oauth/* on the
	// identity role. Off by default.
	Enabled bool `koanf:"enabled"`
}

// RateLimitsConfig configures the shared (Valkey) rate limits on the auth
// endpoints. Each limit is a sliding window.
type RateLimitsConfig struct {
	// TrustedProxies lists the IPs or CIDRs of reverse proxies whose
	// X-Forwarded-For entries are believed. Empty means the client IP is the
	// TCP peer and X-Forwarded-For is ignored.
	TrustedProxies      []string  `koanf:"trusted_proxies"`
	EmailStartPerEmail  RateLimit `koanf:"email_start_per_email"`
	EmailStartPerIP     RateLimit `koanf:"email_start_per_ip"`
	CodeVerifyPerEmail  RateLimit `koanf:"code_verify_per_email"`
	RefreshPerIP        RateLimit `koanf:"refresh_per_ip"`
	SecondFactorPerUser RateLimit `koanf:"second_factor_per_user"` // passkey and 2FA verify, sign-in 2FA exchange, 2FA settings code checks
	OAuthStartPerIP     RateLimit `koanf:"oauth_start_per_ip"`
	HandoffPerIP        RateLimit `koanf:"handoff_per_ip"` // one-time handoff code redemptions
	SSOLookupPerIP      RateLimit `koanf:"sso_lookup_per_ip"`
	PasskeyLoginPerIP   RateLimit `koanf:"passkey_login_per_ip"` // passkey sign-in options and verify, each
	SlugCheckPerUser    RateLimit `koanf:"slug_check_per_user"`  // slug availability checks
	// EmailChangePerUser limits each of the email change start and confirm
	// requests per user.
	EmailChangePerUser RateLimit `koanf:"email_change_per_user"`
	// RecoveryRequestPerEmail limits account recovery requests per address.
	RecoveryRequestPerEmail RateLimit `koanf:"recovery_request_per_email"`
	// RecoveryPerIP limits each recovery endpoint (request, status,
	// confirm, cancel) per client IP.
	RecoveryPerIP RateLimit `koanf:"recovery_per_ip"`
	// InvitationLookupPerIP limits public invitation link lookups
	// (GET /api/v1/auth/invitations/{token}) per client IP.
	InvitationLookupPerIP RateLimit `koanf:"invitation_lookup_per_ip"`
}

// RateLimit allows Limit requests per sliding Window.
type RateLimit struct {
	Limit  int           `koanf:"limit"`
	Window time.Duration `koanf:"window"`
}

// WebAuthnConfig configures the WebAuthn relying party.
type WebAuthnConfig struct {
	RPID    string   `koanf:"rp_id"`
	RPName  string   `koanf:"rp_name"`
	Origins []string `koanf:"origins"`
}

// Validate checks that rp_id is a valid RP ID for every origin: a domain
// (no scheme, port, path or IP address) that equals each origin's host or is
// a registrable domain suffix of it. Browsers refuse a ceremony otherwise.
// Origins that are not absolute http(s) URLs are reported by the caller.
func (w WebAuthnConfig) Validate() []error {
	rpID := w.RPID
	if rpID == "" || rpID != strings.ToLower(rpID) || strings.ContainsAny(rpID, ":/?#@[] ") ||
		strings.HasPrefix(rpID, ".") || strings.HasSuffix(rpID, ".") || net.ParseIP(rpID) != nil {
		return []error{fmt.Errorf("identity.webauthn.rp_id %q: want a lowercase domain name (no scheme, port or path), e.g. example.com", rpID)}
	}
	var errs []error
	for _, o := range w.Origins {
		u, err := url.Parse(o)
		if err != nil || u.Hostname() == "" {
			continue
		}
		if !rpIDValidForHost(rpID, strings.ToLower(u.Hostname())) {
			errs = append(errs, fmt.Errorf("identity.webauthn.rp_id %q is not a registrable domain suffix of origin %q", rpID, o))
		}
	}
	return errs
}

// rpIDValidForHost reports whether rpID equals host or is a registrable domain
// suffix of it (HTML "is a registrable domain suffix of or is equal to"): host
// is a subdomain of rpID and rpID is not itself a public suffix such as co.uk.
func rpIDValidForHost(rpID, host string) bool {
	if host == rpID {
		return true
	}
	if net.ParseIP(host) != nil || !strings.HasSuffix(host, "."+rpID) {
		return false
	}
	suffix, _ := publicsuffix.PublicSuffix(rpID)
	return suffix != rpID
}

// AuthzConfig configures the SpiceDB client (ADR 0006). An empty Endpoint
// disables authorization: `apilens migrate` then skips the schema.
type AuthzConfig struct {
	// Endpoint is the SpiceDB gRPC address (host:port), e.g. spicedb:50051.
	Endpoint string `koanf:"endpoint"`
	// PresharedKey authenticates APILens to SpiceDB (its
	// --grpc-preshared-key). Required when Endpoint is set.
	PresharedKey string `koanf:"preshared_key"`
	// Insecure dials without TLS. Use it only on a private network (the
	// compose stack, an in-cluster Service).
	Insecure bool `koanf:"insecure"`
	// CacheTTL bounds how long a permission check result may be reused.
	// 0 disables the client-side cache.
	CacheTTL time.Duration `koanf:"cache_ttl"`
}

// Enabled reports whether a SpiceDB endpoint is configured.
func (a AuthzConfig) Enabled() bool { return a.Endpoint != "" }

// KEK returns the decoded key encryption key.
func (i IdentityConfig) KEK() ([]byte, error) {
	if i.KeyEncryptionKey == "" {
		return nil, errors.New("identity.key_encryption_key is not set (generate one with: openssl rand -base64 32)")
	}
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(i.KeyEncryptionKey))
	if err != nil {
		return nil, fmt.Errorf("identity.key_encryption_key is not valid base64 (generate one with: openssl rand -base64 32): %w", err)
	}
	if len(b) != KeyEncryptionKeySize {
		return nil, fmt.Errorf("identity.key_encryption_key decodes to %d bytes, want %d (generate one with: openssl rand -base64 32)", len(b), KeyEncryptionKeySize)
	}
	return b, nil
}

// IdentityEnabled reports whether the identity role runs in this process
// (targets "identity" or "all").
func (c *Config) IdentityEnabled() bool {
	return slices.Contains(c.Target, "identity") || slices.Contains(c.Target, "all")
}

// Email providers.
const (
	// EmailProviderSMTP delivers mail through an SMTP relay.
	EmailProviderSMTP = "smtp"
	// EmailProviderLog writes the rendered message to the logger instead of
	// sending it. It needs no network and is the default.
	EmailProviderLog = "log"
)

// Email transport security modes.
const (
	// EmailTLSStartTLS upgrades a plain connection with STARTTLS (port 587).
	EmailTLSStartTLS = "starttls"
	// EmailTLSImplicit connects over TLS from the start (port 465).
	EmailTLSImplicit = "tls"
	// EmailTLSNone sends in plain text. Only for local relays.
	EmailTLSNone = "none"
)

// EmailConfig configures transactional email (sign-in codes, invitations,
// security alerts).
type EmailConfig struct {
	// Provider is smtp or log. log (the default) prints messages to the
	// logger and delivers nothing.
	Provider string `koanf:"provider"`
	Host     string `koanf:"host"`
	Port     int    `koanf:"port"`
	Username string `koanf:"username"`
	Password string `koanf:"password"`
	// From is the sender address, e.g. `APILens <no-reply@example.com>`.
	// Required for smtp.
	From    string `koanf:"from"`
	ReplyTo string `koanf:"reply_to"`
	// TLS is starttls, tls (implicit) or none.
	TLS     string        `koanf:"tls"`
	Timeout time.Duration `koanf:"timeout"`
	// LogoURL is a hosted PNG of the APILens lockup shown above every
	// email; LogoDarkURL its dark-mode variant. Without LogoURL the
	// wordmark is text (self-hosted installs need no image host).
	LogoURL     string `koanf:"logo_url"`
	LogoDarkURL string `koanf:"logo_dark_url"`
	// SupportEmail is a human address people can write to: the welcome
	// email's Reply-To and the "Get help" link in email footers. Empty: no
	// Reply-To and no help link.
	SupportEmail string `koanf:"support_email"`
	// AlertsFrom is the sender of alert and incident emails, so people
	// can filter them apart from account email. Empty: From.
	AlertsFrom string `koanf:"alerts_from"`
}

// LogOnly reports whether email is written to the log instead of delivered.
func (e EmailConfig) LogOnly() bool { return e.Provider == EmailProviderLog }

// Defaults returns the built-in configuration. These are suitable for the
// docker-compose all-in-one deployment.
func Defaults() map[string]any {
	m := map[string]any{
		"target":                           []string{"all"},
		"server.addr":                      ":8080",
		"server.admin_addr":                "",
		"server.read_header_timeout":       "5s",
		"server.read_timeout":              "30s",
		"server.write_timeout":             "45s", // outlasts sink.retry_window so ack=flush can still answer 503
		"server.idle_timeout":              "120s",
		"server.shutdown_timeout":          "30s",
		"log.level":                        "info",
		"log.format":                       "json",
		"postgres.url":                     "postgres://apilens@localhost:5432/apilens?sslmode=disable",
		"postgres.max_conns":               20,
		"clickhouse.addr":                  []string{"localhost:9000"},
		"clickhouse.database":              "apilens",
		"clickhouse.username":              "apilens",
		"clickhouse.password":              "",
		"clickhouse.secure":                false,
		"clickhouse.max_open_conns":        16,
		"clickhouse.dial_timeout":          "5s",
		"clickhouse.cluster":               "",
		"valkey.addr":                      []string{},
		"ingest.max_body_bytes":            int64(16 << 20),
		"ingest.max_payload_bytes_limit":   int64(1 << 20),
		"ingest.max_records_per_request":   1000,
		"ingest.key_cache_size":            100_000,
		"ingest.key_cache_ttl":             "60s",
		"ingest.key_negative_ttl":          "10s",
		"ingest.app_cache_ttl":             "60s",
		"ingest.max_apps_per_project":      50,
		"ingest.max_new_apps_per_hour":     10,
		"ingest.record_key_ip":             true,
		"ingest.max_keys_per_project":      50,
		"ingest.quota.records_per_minute":  0,
		"ingest.quota.bytes_per_day":       0,
		"ingest.spike.enabled":             true,
		"ingest.spike.multiplier":          3.0,
		"ingest.spike.floor_per_minute":    1000,
		"sink.mode":                        "direct",
		"sink.ack":                         "flush",
		"sink.batch_size":                  10_000,
		"sink.flush_interval":              "250ms",
		"sink.queue_size":                  4096,
		"sink.insert_timeout":              "10s",
		"sink.retry_window":                "30s",
		"sink.spool_dir":                   "",
		"sink.spool_max_bytes":             1 << 30,
		"otel.endpoint":                    "",
		"otel.insecure":                    false,
		"otel.service_name":                "apilens",
		"otel.sample_ratio":                0.05,
		"identity.issuer":                  "http://localhost:8080",
		"identity.public_ui_url":           "http://localhost:3000",
		"identity.cookie_domain":           "",
		"identity.access_token_ttl":        "15m",
		"identity.refresh_token_ttl":       "720h",
		"identity.refresh_token_ttl_short": "24h",
		"identity.email_code_ttl":          "15m",
		"identity.email_code_max_attempts": 5,
		"identity.dev_email_code":          "",
		"identity.pre_auth_ttl":            "5m",
		"identity.recovery_delay":          "24h",
		"identity.key_encryption_key":      "",
		"identity.webauthn.rp_id":          "localhost",
		"identity.google.client_id":        "",
		"identity.google.client_secret":    "",
		"identity.webauthn.rp_name":        "APILens",
		"identity.webauthn.origins":        []string{"http://localhost:3000"},
		"identity.cors_origins":            []string{},
		"identity.oidc_provider.enabled":   false,
		"jobs.enabled":                     true,
		"jobs.max_workers":                 10,
		"jobs.metrics_interval":            "15s",
		"exports.dir":                      "",
		"exports.max_active_per_user":      3,
		"exports.max_active_per_project":   10,
		"exports.max_rows_to_read":         int64(10_000_000_000),
		"exports.max_bytes_to_read":        int64(2_000_000_000_000),

		"query.max_rows_to_read":           int64(2_000_000_000),
		"query.max_bytes_to_read":          int64(200_000_000_000),
		"query.max_concurrent_per_project": 16,

		"replay.storage.backend":              ReplayBackendClickHouse,
		"replay.storage.s3.endpoint":          "",
		"replay.storage.s3.region":            "",
		"replay.storage.s3.bucket":            "",
		"replay.storage.s3.prefix":            "replays",
		"replay.storage.s3.access_key_id":     "",
		"replay.storage.s3.secret_access_key": "",
		"replay.storage.s3.insecure":          false,
		"replay.storage.s3.path_style":        false,
		"replay.scrub.enabled":                true,
		"replay.scrub.patterns":               "",

		"alerts.health_checks_allow_private": false,

		"identity.sensitive_action_max_age": "10m",

		"access.max_direct_members_per_project": 500,

		"ingest.auth_failures_per_ip.limit":   60,
		"ingest.auth_failures_per_ip.window":  "1m",
		"ingest.max_json_objects":             262_144,
		"ingest.max_concurrent_bodies":        256,
		"ingest.rum.events_per_ip_per_minute": 1200,
		"ingest.rum.key_events_per_minute":    60_000,

		"integrations.allow_any_repository_host": false,

		"sections.incidents":             false,
		"sections.errors":                false,
		"sections.notification_channels": false,
		"sections.detectors":             false,
		"sections.rum":                   false,
		"sections.logs":                  false,

		"identity.rate_limits.trusted_proxies":                   []string{},
		"identity.rate_limits.email_start_per_email.limit":       5,
		"identity.rate_limits.email_start_per_email.window":      "15m",
		"identity.rate_limits.email_start_per_ip.limit":          20,
		"identity.rate_limits.email_start_per_ip.window":         "15m",
		"identity.rate_limits.code_verify_per_email.limit":       10,
		"identity.rate_limits.code_verify_per_email.window":      "15m",
		"identity.rate_limits.refresh_per_ip.limit":              60,
		"identity.rate_limits.refresh_per_ip.window":             "1m",
		"identity.rate_limits.second_factor_per_user.limit":      10,
		"identity.rate_limits.second_factor_per_user.window":     "15m",
		"identity.rate_limits.oauth_start_per_ip.limit":          30,
		"identity.rate_limits.oauth_start_per_ip.window":         "15m",
		"identity.rate_limits.handoff_per_ip.limit":              30,
		"identity.rate_limits.handoff_per_ip.window":             "15m",
		"identity.rate_limits.sso_lookup_per_ip.limit":           60,
		"identity.rate_limits.sso_lookup_per_ip.window":          "15m",
		"identity.rate_limits.invitation_lookup_per_ip.limit":    60,
		"identity.rate_limits.invitation_lookup_per_ip.window":   "15m",
		"identity.rate_limits.passkey_login_per_ip.limit":        60,
		"identity.rate_limits.passkey_login_per_ip.window":       "15m",
		"identity.rate_limits.slug_check_per_user.limit":         60,
		"identity.rate_limits.slug_check_per_user.window":        "1m",
		"identity.rate_limits.email_change_per_user.limit":       10,
		"identity.rate_limits.email_change_per_user.window":      "15m",
		"identity.rate_limits.recovery_request_per_email.limit":  3,
		"identity.rate_limits.recovery_request_per_email.window": "1h",
		"identity.rate_limits.recovery_per_ip.limit":             20,
		"identity.rate_limits.recovery_per_ip.window":            "15m",
		"authz.endpoint":      "",
		"authz.preshared_key": "",
		"authz.insecure":      false,
		"authz.cache_ttl":     "5s",
		"email.provider":      EmailProviderLog,
		"email.host":          "",
		"email.port":          587,
		"email.username":      "",
		"email.password":      "",
		"email.from":          "",
		"email.reply_to":      "",
		"email.tls":           EmailTLSStartTLS,
		"email.timeout":       "10s",
		"email.logo_url":      "",
		"email.logo_dark_url": "",
		"email.support_email": "",
		"email.alerts_from":   "",
	}
	retentionDefaults(m)
	auditDefaults(m)
	projectDefaults(m)
	githubDefaults(m)
	return m
}

// Load builds the configuration from defaults, an optional YAML file, the
// environment and explicit flag overrides (already-parsed key/value pairs).
func Load(filePath string, environ []string, overrides map[string]any) (*Config, error) {
	k := koanf.New(".")
	if err := k.Load(confmap.Provider(Defaults(), "."), nil); err != nil {
		return nil, err
	}
	if filePath != "" {
		if err := k.Load(file.Provider(filePath), yaml.Parser()); err != nil {
			return nil, fmt.Errorf("config: read %s: %w", filePath, err)
		}
	}
	envProvider := env.Provider(".", env.Opt{
		Prefix: EnvPrefix,
		TransformFunc: func(key, value string) (string, any) {
			key = strings.ToLower(strings.TrimPrefix(key, EnvPrefix))
			key = strings.ReplaceAll(key, "__", ".")
			// Comma-separated values for list-typed keys.
			if isListKey(key) {
				return key, splitList(value)
			}
			return key, value
		},
		EnvironFunc: func() []string { return environ },
	})
	if err := k.Load(envProvider, nil); err != nil {
		return nil, fmt.Errorf("config: env: %w", err)
	}
	if len(overrides) > 0 {
		if err := k.Load(confmap.Provider(overrides, "."), nil); err != nil {
			return nil, err
		}
	}

	var cfg Config
	if err := k.UnmarshalWithConf("", &cfg, koanf.UnmarshalConf{Tag: "koanf"}); err != nil {
		return nil, fmt.Errorf("config: decode: %w", err)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// identifierRE bounds names that end up in DDL (CREATE DATABASE).
// minPayloadBytesLimit is the smallest ingest.max_payload_bytes_limit: the
// default body cap (64 KiB) must fit under it.
const minPayloadBytesLimit = 64 << 10

var identifierRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

var listKeys = map[string]bool{
	"target": true, "clickhouse.addr": true, "valkey.addr": true, "identity.webauthn.origins": true,
	"identity.cors_origins":                true,
	"identity.rate_limits.trusted_proxies": true,
}

func isListKey(key string) bool { return listKeys[key] }

func splitList(v string) []string {
	var out []string
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// Validate checks invariants that would otherwise fail late at runtime.
func (c *Config) Validate() error {
	var errs []error
	if len(c.Target) == 0 {
		errs = append(errs, errors.New("target must not be empty"))
	}
	switch c.Log.Level {
	case "debug", "info", "warn", "error":
	default:
		errs = append(errs, fmt.Errorf("log.level %q: want debug|info|warn|error", c.Log.Level))
	}
	switch c.Log.Format {
	case "json", "text":
	default:
		errs = append(errs, fmt.Errorf("log.format %q: want json|text", c.Log.Format))
	}
	if c.Server.Addr == "" {
		errs = append(errs, errors.New("server.addr must not be empty"))
	}
	if c.Postgres.URL == "" {
		errs = append(errs, errors.New("postgres.url must not be empty"))
	}
	if c.Postgres.MaxConns <= 0 {
		errs = append(errs, errors.New("postgres.max_conns must be > 0"))
	}
	if len(c.ClickHouse.Addr) == 0 {
		errs = append(errs, errors.New("clickhouse.addr must not be empty"))
	}
	if c.ClickHouse.Cluster != "" {
		errs = append(errs, errors.New("clickhouse.cluster is not supported yet (replicated topology arrives in M3); leave it empty"))
	}
	if !identifierRE.MatchString(c.ClickHouse.Database) {
		errs = append(errs, fmt.Errorf("clickhouse.database %q: want letters, digits and underscores", c.ClickHouse.Database))
	}
	if c.Ingest.MaxBodyBytes <= 0 || c.Ingest.MaxRecordsPerRequest <= 0 {
		errs = append(errs, errors.New("ingest.max_body_bytes and ingest.max_records_per_request must be > 0"))
	}
	if l := c.Ingest.MaxPayloadBytesLimit; l < minPayloadBytesLimit || (c.Ingest.MaxBodyBytes > 0 && l > c.Ingest.MaxBodyBytes) || l > math.MaxInt32 {
		errs = append(errs, fmt.Errorf("ingest.max_payload_bytes_limit must be between %d (64 KiB) and ingest.max_body_bytes (%d)", minPayloadBytesLimit, c.Ingest.MaxBodyBytes))
	}
	if c.Ingest.MaxAppsPerProject < 0 || c.Ingest.MaxNewAppsPerHour < 0 {
		errs = append(errs, errors.New("ingest.max_apps_per_project and ingest.max_new_apps_per_hour must be >= 0 (0 disables)"))
	}
	if c.Ingest.MaxKeysPerProject < 0 {
		errs = append(errs, errors.New("ingest.max_keys_per_project must be >= 0 (0 disables)"))
	}
	if l := c.Ingest.AuthFailuresPerIP; l.Limit < 0 || (l.Limit > 0 && l.Window <= 0) {
		errs = append(errs, errors.New("ingest.auth_failures_per_ip: limit must be >= 0 (0 disables) and window > 0"))
	}
	if c.Ingest.MaxJSONObjects < 0 || c.Ingest.MaxConcurrentBodies < 0 {
		errs = append(errs, errors.New("ingest.max_json_objects and ingest.max_concurrent_bodies must be >= 0 (0 disables)"))
	}
	if c.Ingest.RUM.EventsPerIPPerMinute < 0 || c.Ingest.RUM.KeyEventsPerMinute < 0 {
		errs = append(errs, errors.New("ingest.rum.events_per_ip_per_minute and ingest.rum.key_events_per_minute must be >= 0 (0 disables)"))
	}
	if c.Access.MaxDirectMembersPerProject < 0 {
		errs = append(errs, errors.New("access.max_direct_members_per_project must be >= 0 (0 disables)"))
	}
	if c.Ingest.KeyCacheSize <= 0 {
		errs = append(errs, errors.New("ingest.key_cache_size must be > 0"))
	}
	errs = append(errs, c.validateQuota()...)
	errs = append(errs, c.validateSpike()...)
	switch c.Sink.Mode {
	case "direct":
	case "kafka":
		errs = append(errs, errors.New("sink.mode=kafka is not available yet (planned for M3)"))
	default:
		errs = append(errs, fmt.Errorf("sink.mode %q: want direct", c.Sink.Mode))
	}
	switch c.Sink.Ack {
	case "flush", "enqueue":
	default:
		errs = append(errs, fmt.Errorf("sink.ack %q: want flush|enqueue", c.Sink.Ack))
	}
	if c.Sink.BatchSize <= 0 || c.Sink.QueueSize <= 0 || c.Sink.FlushInterval <= 0 {
		errs = append(errs, errors.New("sink.batch_size, sink.queue_size and sink.flush_interval must be > 0"))
	}
	if c.Sink.RetryWindow < 0 {
		errs = append(errs, errors.New("sink.retry_window must be >= 0"))
	}
	if c.Sink.SpoolMaxBytes < 0 {
		errs = append(errs, errors.New("sink.spool_max_bytes must be >= 0 (0 turns the spool off)"))
	}
	if c.Sink.Ack == "flush" && c.Server.WriteTimeout > 0 && c.Sink.RetryWindow+c.Sink.FlushInterval >= c.Server.WriteTimeout {
		errs = append(errs, errors.New("sink.retry_window + sink.flush_interval must be < server.write_timeout with sink.ack=flush, or a failed insert cannot be answered with 503"))
	}
	if c.OTel.SampleRatio < 0 || c.OTel.SampleRatio > 1 {
		errs = append(errs, errors.New("otel.sample_ratio must be within [0,1]"))
	}
	if c.Jobs.MaxWorkers <= 0 || c.Jobs.MaxWorkers > 10_000 {
		errs = append(errs, errors.New("jobs.max_workers must be within [1,10000]"))
	}
	if c.Jobs.MetricsInterval <= 0 {
		errs = append(errs, errors.New("jobs.metrics_interval must be > 0"))
	}
	if c.Exports.MaxActivePerUser <= 0 || c.Exports.MaxActivePerProject <= 0 || c.Exports.MaxRowsToRead <= 0 || c.Exports.MaxBytesToRead <= 0 {
		errs = append(errs, errors.New("exports.max_active_per_user, max_active_per_project, max_rows_to_read and max_bytes_to_read must be > 0"))
	}
	if c.Query.MaxRowsToRead <= 0 || c.Query.MaxBytesToRead <= 0 || c.Query.MaxConcurrentPerProject <= 0 {
		errs = append(errs, errors.New("query.max_rows_to_read, max_bytes_to_read and max_concurrent_per_project must be > 0"))
	}
	errs = append(errs, c.validateIdentity()...)
	errs = append(errs, c.validateAuthz()...)
	errs = append(errs, c.validateEmail()...)
	errs = append(errs, c.validateRetention()...)
	errs = append(errs, c.validateAudit()...)
	errs = append(errs, c.validateProject()...)
	errs = append(errs, c.validateReplay()...)
	errs = append(errs, c.validateGitHub()...)
	if len(errs) > 0 {
		return fmt.Errorf("config: %w", errors.Join(errs...))
	}
	return nil
}

// devEmailCodeRE is the shape of identity.dev_email_code: a six-digit code.
var devEmailCodeRE = regexp.MustCompile(`^[0-9]{6}$`)

// isLocalURL reports whether raw is an http(s) URL on localhost or a loopback address.
func isLocalURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := u.Hostname()
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// LocalUI reports whether identity.public_ui_url is on localhost: the
// deployment runs on a developer's machine. Unlike NonProduction it cannot be
// switched on for a box that serves a public address.
func (c IdentityConfig) LocalUI() bool {
	return isLocalURL(c.PublicUIURL)
}

// validateIdentity checks the identity section. The key encryption key is
// required only when the identity role runs, but is checked whenever set.
func (c *Config) validateIdentity() []error {
	var errs []error
	id := c.Identity
	if c.IdentityEnabled() || id.KeyEncryptionKey != "" {
		if _, err := id.KEK(); err != nil {
			if c.IdentityEnabled() && id.KeyEncryptionKey == "" {
				err = fmt.Errorf("%w; it is required when target includes identity (set APILENS_IDENTITY__KEY_ENCRYPTION_KEY)", err)
			}
			errs = append(errs, err)
		}
	}
	if !isHTTPURL(id.Issuer) {
		errs = append(errs, fmt.Errorf("identity.issuer %q: want an absolute http(s) URL", id.Issuer))
	}
	if !isHTTPURL(id.PublicUIURL) {
		errs = append(errs, fmt.Errorf("identity.public_ui_url %q: want an absolute http(s) URL", id.PublicUIURL))
	}
	if id.DevEmailCode != "" {
		if !devEmailCodeRE.MatchString(id.DevEmailCode) {
			errs = append(errs, errors.New("identity.dev_email_code: want 6 digits"))
		}
		// No flag overrides this: a shared server declared "non-production"
		// is still reachable, and a fixed code there signs anyone in as
		// anyone.
		if !isLocalURL(id.PublicUIURL) {
			errs = append(errs, fmt.Errorf("identity.dev_email_code is DEV ONLY: it is only allowed when identity.public_ui_url is on localhost or a loopback address (not %q)", id.PublicUIURL))
		}
	}
	for _, o := range id.WebAuthn.Origins {
		if !isHTTPURL(o) {
			errs = append(errs, fmt.Errorf("identity.webauthn.origins %q: want an absolute http(s) URL", o))
		}
	}
	if len(id.WebAuthn.Origins) == 0 {
		errs = append(errs, errors.New("identity.webauthn.origins must not be empty"))
	}
	for _, o := range id.CORSOrigins {
		if !isOrigin(o) {
			errs = append(errs, fmt.Errorf("identity.cors_origins %q: want an http(s) origin (scheme://host[:port], no path)", o))
		}
	}
	if id.WebAuthn.RPID == "" || id.WebAuthn.RPName == "" {
		errs = append(errs, errors.New("identity.webauthn.rp_id and identity.webauthn.rp_name must not be empty"))
	} else {
		errs = append(errs, id.WebAuthn.Validate()...)
	}
	if id.AccessTokenTTL <= 0 || id.RefreshTokenTTL <= 0 || id.RefreshTokenTTLShort <= 0 ||
		id.EmailCodeTTL <= 0 || id.PreAuthTTL <= 0 || id.RecoveryDelay <= 0 || id.SensitiveActionMaxAge <= 0 {
		errs = append(errs, errors.New("identity.access_token_ttl, refresh_token_ttl, refresh_token_ttl_short, email_code_ttl, pre_auth_ttl, recovery_delay and sensitive_action_max_age must be > 0"))
	}
	if id.RefreshTokenTTLShort > id.RefreshTokenTTL {
		errs = append(errs, errors.New("identity.refresh_token_ttl_short must not exceed identity.refresh_token_ttl"))
	}
	if id.EmailCodeMaxAttempts <= 0 {
		errs = append(errs, errors.New("identity.email_code_max_attempts must be > 0"))
	}
	switch g := id.Google; {
	case g.ClientID != "" && g.ClientSecret == "":
		errs = append(errs, errors.New("identity.google.client_secret is required when client_id is set (set APILENS_IDENTITY__GOOGLE__CLIENT_SECRET)"))
	case g.ClientID == "" && g.ClientSecret != "":
		errs = append(errs, errors.New("identity.google.client_id is required when client_secret is set (set APILENS_IDENTITY__GOOGLE__CLIENT_ID)"))
	}
	return append(errs, id.RateLimits.validate()...)
}

func (r RateLimitsConfig) validate() []error {
	var errs []error
	for _, p := range r.TrustedProxies {
		if _, err := netip.ParsePrefix(p); err == nil {
			continue
		}
		if _, err := netip.ParseAddr(p); err != nil {
			errs = append(errs, fmt.Errorf("identity.rate_limits.trusted_proxies %q: want an IP or CIDR", p))
		}
	}
	limits := []struct {
		name string
		l    RateLimit
	}{
		{"email_start_per_email", r.EmailStartPerEmail},
		{"email_start_per_ip", r.EmailStartPerIP},
		{"code_verify_per_email", r.CodeVerifyPerEmail},
		{"refresh_per_ip", r.RefreshPerIP},
		{"second_factor_per_user", r.SecondFactorPerUser},
		{"oauth_start_per_ip", r.OAuthStartPerIP},
		{"handoff_per_ip", r.HandoffPerIP},
		{"sso_lookup_per_ip", r.SSOLookupPerIP},
		{"invitation_lookup_per_ip", r.InvitationLookupPerIP},
		{"passkey_login_per_ip", r.PasskeyLoginPerIP},
		{"slug_check_per_user", r.SlugCheckPerUser},
		{"email_change_per_user", r.EmailChangePerUser},
		{"recovery_request_per_email", r.RecoveryRequestPerEmail},
		{"recovery_per_ip", r.RecoveryPerIP},
	}
	for _, l := range limits {
		if l.l.Limit <= 0 || l.l.Window < time.Second {
			errs = append(errs, fmt.Errorf("identity.rate_limits.%s: want limit > 0 and window >= 1s (got %d per %v)", l.name, l.l.Limit, l.l.Window))
		}
	}
	return errs
}

// validateAuthz checks the authz section when SpiceDB is configured.
func (c *Config) validateAuthz() []error {
	var errs []error
	a := c.Authz
	if a.CacheTTL < 0 {
		errs = append(errs, errors.New("authz.cache_ttl must be >= 0"))
	}
	if !a.Enabled() {
		return errs
	}
	if _, port, err := net.SplitHostPort(a.Endpoint); err != nil || port == "" {
		errs = append(errs, fmt.Errorf("authz.endpoint %q: want host:port", a.Endpoint))
	}
	if a.PresharedKey == "" {
		errs = append(errs, errors.New("authz.preshared_key is required when authz.endpoint is set (set APILENS_AUTHZ__PRESHARED_KEY)"))
	}
	return errs
}

// validateEmail checks the email section. Addresses are checked whenever
// set; host and from are required only for smtp.
func (c *Config) validateEmail() []error {
	var errs []error
	e := c.Email
	switch e.Provider {
	case EmailProviderSMTP, EmailProviderLog:
	default:
		errs = append(errs, fmt.Errorf("email.provider %q: want smtp|log", e.Provider))
	}
	switch e.TLS {
	case EmailTLSStartTLS, EmailTLSImplicit, EmailTLSNone:
	default:
		errs = append(errs, fmt.Errorf("email.tls %q: want starttls|tls|none", e.TLS))
	}
	if e.Timeout <= 0 {
		errs = append(errs, errors.New("email.timeout must be > 0"))
	}
	if e.Port <= 0 || e.Port > 65535 {
		errs = append(errs, fmt.Errorf("email.port %d: want 1-65535", e.Port))
	}
	if e.From != "" {
		if _, err := mail.ParseAddress(e.From); err != nil {
			errs = append(errs, fmt.Errorf("email.from %q: not a valid address: %w", e.From, err))
		}
	}
	if e.ReplyTo != "" {
		if _, err := mail.ParseAddress(e.ReplyTo); err != nil {
			errs = append(errs, fmt.Errorf("email.reply_to %q: not a valid address: %w", e.ReplyTo, err))
		}
	}
	for _, logo := range []struct{ key, v string }{{"email.logo_url", e.LogoURL}, {"email.logo_dark_url", e.LogoDarkURL}} {
		if logo.v != "" && !isHTTPURL(logo.v) {
			errs = append(errs, fmt.Errorf("%s %q: want an absolute http(s) URL", logo.key, logo.v))
		}
	}
	if e.LogoDarkURL != "" && e.LogoURL == "" {
		errs = append(errs, errors.New("email.logo_dark_url is set without email.logo_url"))
	}
	if e.SupportEmail != "" {
		if _, err := mail.ParseAddress(e.SupportEmail); err != nil {
			errs = append(errs, fmt.Errorf("email.support_email %q: not a valid address: %w", e.SupportEmail, err))
		}
	}
	if e.AlertsFrom != "" {
		if _, err := mail.ParseAddress(e.AlertsFrom); err != nil {
			errs = append(errs, fmt.Errorf("email.alerts_from %q: not a valid address: %w", e.AlertsFrom, err))
		}
	}
	if e.Password != "" && e.Username == "" {
		errs = append(errs, errors.New("email.password is set without email.username"))
	}
	if e.Provider == EmailProviderSMTP {
		if e.From == "" {
			errs = append(errs, errors.New("email.from is required when email.provider is smtp (set APILENS_EMAIL__FROM)"))
		}
		if e.Host == "" {
			errs = append(errs, errors.New("email.host is required when email.provider is smtp (set APILENS_EMAIL__HOST)"))
		}
	}
	return errs
}

func isHTTPURL(v string) bool {
	u, err := url.Parse(v)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

// isOrigin reports whether v is a bare http(s) origin, as browsers send it in
// the Origin header: no path, query, fragment or user info.
func isOrigin(v string) bool {
	u, err := url.Parse(v)
	return err == nil && isHTTPURL(v) && u.User == nil && u.Path == "" && u.RawQuery == "" && u.Fragment == "" && !u.ForceQuery
}

// validateQuota checks ingest.quota: limits are non-negative, admit at least
// one maximal request, and need Valkey to share their buckets.
func (c *Config) validateQuota() []error {
	q := c.Ingest.Quota
	var errs []error
	if q.RecordsPerMinute < 0 || q.BytesPerDay < 0 {
		errs = append(errs, errors.New("ingest.quota.records_per_minute and ingest.quota.bytes_per_day must be >= 0 (0 disables)"))
	}
	if q.RecordsPerMinute > 0 && q.RecordsPerMinute < int64(c.Ingest.MaxRecordsPerRequest) {
		errs = append(errs, fmt.Errorf("ingest.quota.records_per_minute must be 0 or >= ingest.max_records_per_request (%d)", c.Ingest.MaxRecordsPerRequest))
	}
	if q.BytesPerDay > 0 && q.BytesPerDay < c.Ingest.MaxBodyBytes {
		errs = append(errs, fmt.Errorf("ingest.quota.bytes_per_day must be 0 or >= ingest.max_body_bytes (%d)", c.Ingest.MaxBodyBytes))
	}
	if q.Enabled() && !c.Valkey.Enabled() {
		errs = append(errs, errors.New("ingest.quota needs valkey.addr: quota buckets are shared through Valkey"))
	}
	return errs
}

// validateSpike checks ingest.spike when it is enabled. Without Valkey it
// is simply inactive, so a default install without Valkey stays valid.
func (c *Config) validateSpike() []error {
	s := c.Ingest.Spike
	if !s.Enabled {
		return nil
	}
	var errs []error
	if math.IsNaN(s.Multiplier) || s.Multiplier < 1 {
		errs = append(errs, errors.New("ingest.spike.multiplier must be >= 1"))
	}
	if s.FloorPerMinute < 1 {
		errs = append(errs, errors.New("ingest.spike.floor_per_minute must be >= 1"))
	}
	return errs
}
