package config

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// testKEK is a valid base64 32-byte key encryption key for tests only.
var testKEK = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, KeyEncryptionKeySize))

var kekEnv = "APILENS_IDENTITY__KEY_ENCRYPTION_KEY=" + testKEK

func TestIngestQuota(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Ingest.Quota.Enabled() {
		t.Fatalf("quota should be disabled by default: %+v", cfg.Ingest.Quota)
	}

	cfg, err = Load("", []string{
		kekEnv,
		"APILENS_VALKEY__ADDR=localhost:6379",
		"APILENS_INGEST__QUOTA__RECORDS_PER_MINUTE=60000",
		"APILENS_INGEST__QUOTA__BYTES_PER_DAY=10737418240",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if q := cfg.Ingest.Quota; q != (QuotaConfig{RecordsPerMinute: 60000, BytesPerDay: 10 << 30}) || !q.Enabled() {
		t.Fatalf("quota = %+v", q)
	}
}

func TestIngestAuthFailuresPerIP(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Ingest.AuthFailuresPerIP; got != (RateLimit{Limit: 60, Window: time.Minute}) {
		t.Fatalf("default = %+v", got)
	}
	cfg, err = Load("", []string{kekEnv, "APILENS_INGEST__AUTH_FAILURES_PER_IP__LIMIT=0"}, nil)
	if err != nil || cfg.Ingest.AuthFailuresPerIP.Limit != 0 {
		t.Fatalf("0 must disable the limit: %+v %v", cfg.Ingest.AuthFailuresPerIP, err)
	}
	for _, env := range []string{"APILENS_INGEST__AUTH_FAILURES_PER_IP__LIMIT=-1", "APILENS_INGEST__AUTH_FAILURES_PER_IP__WINDOW=0s"} {
		if _, err := Load("", []string{kekEnv, env}, nil); err == nil || !strings.Contains(err.Error(), "ingest.auth_failures_per_ip") {
			t.Errorf("%s: err = %v", env, err)
		}
	}
}

func TestIngestBodyLimits(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Ingest.RUM; got != (RUMLimitsConfig{EventsPerIPPerMinute: 1200, KeyEventsPerMinute: 60_000}) {
		t.Fatalf("rum defaults = %+v", got)
	}
	if _, err := Load("", []string{kekEnv, "APILENS_INGEST__RUM__KEY_EVENTS_PER_MINUTE=-1"}, nil); err == nil || !strings.Contains(err.Error(), "ingest.rum") {
		t.Errorf("negative rum limit: err = %v", err)
	}
	if cfg.Ingest.MaxJSONObjects != 262_144 || cfg.Ingest.MaxConcurrentBodies != 256 {
		t.Fatalf("defaults: max_json_objects=%d max_concurrent_bodies=%d", cfg.Ingest.MaxJSONObjects, cfg.Ingest.MaxConcurrentBodies)
	}
	for _, env := range []string{"APILENS_INGEST__MAX_JSON_OBJECTS=-1", "APILENS_INGEST__MAX_CONCURRENT_BODIES=-1"} {
		if _, err := Load("", []string{kekEnv, env}, nil); err == nil || !strings.Contains(err.Error(), "must be >= 0") {
			t.Errorf("%s: err = %v", env, err)
		}
	}
}

func TestIngestQuotaValidation(t *testing.T) {
	const valkey = "APILENS_VALKEY__ADDR=localhost:6379"
	tests := []struct {
		env     []string
		wantErr string
	}{
		{[]string{valkey, "APILENS_INGEST__QUOTA__RECORDS_PER_MINUTE=-1"}, "must be >= 0"},
		{[]string{valkey, "APILENS_INGEST__QUOTA__RECORDS_PER_MINUTE=10"}, "ingest.quota.records_per_minute must be 0 or >= ingest.max_records_per_request"},
		{[]string{valkey, "APILENS_INGEST__QUOTA__BYTES_PER_DAY=1024"}, "ingest.quota.bytes_per_day must be 0 or >= ingest.max_body_bytes"},
		{[]string{"APILENS_INGEST__QUOTA__RECORDS_PER_MINUTE=5000"}, "ingest.quota needs valkey.addr"},
	}
	for _, tt := range tests {
		_, err := Load("", append([]string{kekEnv}, tt.env...), nil)
		if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
			t.Errorf("%v: err = %v, want %q", tt.env, err, tt.wantErr)
		}
	}
}

func TestDefaultsAreValid(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(cfg.Target, []string{"all"}) {
		t.Fatalf("target = %v", cfg.Target)
	}
	if cfg.Sink.FlushInterval != 250*time.Millisecond {
		t.Fatalf("flush interval = %v", cfg.Sink.FlushInterval)
	}
	if cfg.Valkey.Enabled() {
		t.Fatal("valkey should be disabled by default")
	}
	// #922: a deeper queue and a 30 s insert retry window the ingest
	// server's write timeout outlasts.
	if cfg.Sink.QueueSize != 4096 || cfg.Sink.RetryWindow != 30*time.Second {
		t.Fatalf("sink = %+v, want queue_size 4096 and retry_window 30s", cfg.Sink)
	}
	if cfg.Server.WriteTimeout <= cfg.Sink.RetryWindow+cfg.Sink.FlushInterval {
		t.Fatalf("server.write_timeout %v does not outlast the sink retry window", cfg.Server.WriteTimeout)
	}
}

func TestSinkRetryWindowValidation(t *testing.T) {
	tests := []struct {
		env     []string
		wantErr string
	}{
		{[]string{"APILENS_SINK__RETRY_WINDOW=-1s"}, "sink.retry_window must be >= 0"},
		{[]string{"APILENS_SINK__RETRY_WINDOW=60s"}, "must be < server.write_timeout"},
	}
	for _, tt := range tests {
		_, err := Load("", append([]string{kekEnv}, tt.env...), nil)
		if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
			t.Errorf("%v: err = %v, want %q", tt.env, err, tt.wantErr)
		}
	}
	// With ack=enqueue nobody waits for the insert, so the window may be longer.
	if _, err := Load("", []string{kekEnv, "APILENS_SINK__ACK=enqueue", "APILENS_SINK__RETRY_WINDOW=60s"}, nil); err != nil {
		t.Fatalf("enqueue with a long window: %v", err)
	}
}

func TestPrecedenceFileEnvFlags(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	yaml := "server:\n  addr: \":9000\"\npostgres:\n  max_conns: 5\nlog:\n  level: debug\n"
	if err := os.WriteFile(path, []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	env := []string{
		"APILENS_POSTGRES__MAX_CONNS=7",
		"APILENS_CLICKHOUSE__ADDR=ch1:9000, ch2:9000",
		"APILENS_VALKEY__ADDR=valkey:6379",
		"APILENS_SINK__FLUSH_INTERVAL=1s",
		"UNRELATED=1",
		kekEnv,
	}
	cfg, err := Load(path, env, map[string]any{"log.level": "warn"})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Server.Addr != ":9000" {
		t.Errorf("file not applied: addr=%q", cfg.Server.Addr)
	}
	if cfg.Postgres.MaxConns != 7 {
		t.Errorf("env should beat file: max_conns=%d", cfg.Postgres.MaxConns)
	}
	if cfg.Log.Level != "warn" {
		t.Errorf("flags should beat everything: level=%q", cfg.Log.Level)
	}
	if !slices.Equal(cfg.ClickHouse.Addr, []string{"ch1:9000", "ch2:9000"}) {
		t.Errorf("list env not split: %v", cfg.ClickHouse.Addr)
	}
	if !cfg.Valkey.Enabled() {
		t.Error("valkey should be enabled")
	}
	if cfg.Sink.FlushInterval != time.Second {
		t.Errorf("duration not parsed: %v", cfg.Sink.FlushInterval)
	}
}

func TestValidationErrorsAreReported(t *testing.T) {
	env := []string{"APILENS_LOG__LEVEL=loud", "APILENS_SINK__MODE=kafka", "APILENS_SINK__ACK=never"}
	_, err := Load("", env, nil)
	if err == nil {
		t.Fatal("expected error")
	}
	for _, want := range []string{"log.level", "kafka is not available", "sink.ack"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
}

func TestMissingFile(t *testing.T) {
	if _, err := Load("/does/not/exist.yaml", nil, nil); err == nil {
		t.Fatal("expected error for missing file")
	}
}

func TestIdentityDefaults(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	id := cfg.Identity
	checks := []struct {
		name      string
		got, want time.Duration
	}{
		{"access_token_ttl", id.AccessTokenTTL, 15 * time.Minute},
		{"refresh_token_ttl", id.RefreshTokenTTL, 30 * 24 * time.Hour},
		{"refresh_token_ttl_short", id.RefreshTokenTTLShort, 24 * time.Hour},
		{"email_code_ttl", id.EmailCodeTTL, 15 * time.Minute},
		{"pre_auth_ttl", id.PreAuthTTL, 5 * time.Minute},
		{"recovery_delay", id.RecoveryDelay, 24 * time.Hour},
		{"sensitive_action_max_age", id.SensitiveActionMaxAge, 10 * time.Minute},
	}
	for _, c := range checks {
		if c.got != c.want {
			t.Errorf("%s = %v, want %v", c.name, c.got, c.want)
		}
	}
	if id.EmailCodeMaxAttempts != 5 {
		t.Errorf("email_code_max_attempts = %d", id.EmailCodeMaxAttempts)
	}
	if id.Issuer != "http://localhost:8080" || id.PublicUIURL != "http://localhost:3000" || id.CookieDomain != "" {
		t.Errorf("urls = %q %q %q", id.Issuer, id.PublicUIURL, id.CookieDomain)
	}
	if id.WebAuthn.RPID != "localhost" || id.WebAuthn.RPName != "APILens" ||
		!slices.Equal(id.WebAuthn.Origins, []string{"http://localhost:3000"}) {
		t.Errorf("webauthn = %+v", id.WebAuthn)
	}
	kek, err := id.KEK()
	if err != nil || len(kek) != KeyEncryptionKeySize {
		t.Fatalf("KEK() = %d bytes, %v", len(kek), err)
	}
	if !cfg.IdentityEnabled() {
		t.Error("target all should enable identity")
	}
}

func TestIdentityEnv(t *testing.T) {
	env := []string{
		kekEnv,
		"APILENS_IDENTITY__ISSUER=https://api.example.com",
		"APILENS_IDENTITY__PUBLIC_UI_URL=https://app.example.com",
		"APILENS_IDENTITY__COOKIE_DOMAIN=example.com",
		"APILENS_IDENTITY__ACCESS_TOKEN_TTL=5m",
		"APILENS_IDENTITY__EMAIL_CODE_MAX_ATTEMPTS=3",
		"APILENS_IDENTITY__WEBAUTHN__RP_ID=example.com",
		"APILENS_IDENTITY__WEBAUTHN__ORIGINS=https://app.example.com, https://example.com",
	}
	cfg, err := Load("", env, nil)
	if err != nil {
		t.Fatal(err)
	}
	id := cfg.Identity
	if id.Issuer != "https://api.example.com" || id.PublicUIURL != "https://app.example.com" || id.CookieDomain != "example.com" {
		t.Errorf("urls = %q %q %q", id.Issuer, id.PublicUIURL, id.CookieDomain)
	}
	if id.AccessTokenTTL != 5*time.Minute || id.EmailCodeMaxAttempts != 3 || id.WebAuthn.RPID != "example.com" {
		t.Errorf("identity = %+v", id)
	}
	if !slices.Equal(id.WebAuthn.Origins, []string{"https://app.example.com", "https://example.com"}) {
		t.Errorf("origins not split: %v", id.WebAuthn.Origins)
	}
}

func TestIdentityKeyEncryptionKey(t *testing.T) {
	short := base64.StdEncoding.EncodeToString(make([]byte, 16))
	tests := []struct {
		name    string
		env     []string
		flags   map[string]any
		wantErr string
	}{
		{name: "missing with all", wantErr: "identity.key_encryption_key is not set"},
		{name: "missing with identity", flags: map[string]any{"target": []string{"identity"}}, wantErr: "required when target includes identity"},
		{name: "short", env: []string{"APILENS_IDENTITY__KEY_ENCRYPTION_KEY=" + short}, wantErr: "decodes to 16 bytes, want 32"},
		{name: "not base64", env: []string{"APILENS_IDENTITY__KEY_ENCRYPTION_KEY=not*base64!"}, wantErr: "not valid base64"},
		{name: "missing without identity", flags: map[string]any{"target": []string{"edge", "query"}}},
		{name: "invalid without identity", env: []string{"APILENS_IDENTITY__KEY_ENCRYPTION_KEY=" + short}, flags: map[string]any{"target": []string{"edge"}}, wantErr: "decodes to 16 bytes"},
		{name: "valid", env: []string{kekEnv}, flags: map[string]any{"target": []string{"identity"}}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Load("", tt.env, tt.flags)
			if tt.wantErr == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("error = %v, want containing %q", err, tt.wantErr)
			}
		})
	}
}

func TestIdentityValidation(t *testing.T) {
	env := []string{
		kekEnv,
		"APILENS_IDENTITY__ISSUER=not-a-url",
		"APILENS_IDENTITY__PUBLIC_UI_URL=ftp://app.example.com",
		"APILENS_IDENTITY__ACCESS_TOKEN_TTL=0s",
		"APILENS_IDENTITY__REFRESH_TOKEN_TTL=1h",
		"APILENS_IDENTITY__EMAIL_CODE_MAX_ATTEMPTS=0",
		"APILENS_IDENTITY__WEBAUTHN__ORIGINS=app.example.com",
		"APILENS_IDENTITY__WEBAUTHN__RP_ID=",
	}
	_, err := Load("", env, nil)
	if err == nil {
		t.Fatal("expected error")
	}
	for _, want := range []string{
		"identity.issuer", "identity.public_ui_url", "access_token_ttl", "refresh_token_ttl_short must not exceed",
		"email_code_max_attempts", "identity.webauthn.origins", "rp_id",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
}

func TestWebAuthnRPIDValidation(t *testing.T) {
	tests := []struct {
		rpID    string
		origins string
		wantErr string
	}{
		{rpID: "localhost", origins: "http://localhost:3000"},
		{rpID: "example.com", origins: "https://example.com,https://app.example.com:8443"},
		{rpID: "app.example.com", origins: "https://app.example.com"},
		{rpID: "example.co.uk", origins: "https://app.example.co.uk"},
		{rpID: "corp.internal", origins: "https://apilens.corp.internal"},
		{rpID: "example.com", origins: "https://example.org", wantErr: `not a registrable domain suffix of origin "https://example.org"`},
		{rpID: "example.com", origins: "https://notexample.com", wantErr: "not a registrable domain suffix"},
		{rpID: "app.example.com", origins: "https://example.com", wantErr: "not a registrable domain suffix"},
		{rpID: "example.com", origins: "https://app.example.com,https://evil.test", wantErr: `origin "https://evil.test"`},
		{rpID: "co.uk", origins: "https://example.co.uk", wantErr: "not a registrable domain suffix"},
		{rpID: "com", origins: "https://example.com", wantErr: "not a registrable domain suffix"},
		{rpID: "localhost", origins: "http://127.0.0.1:3000", wantErr: "not a registrable domain suffix"},
		{rpID: "127.0.0.1", origins: "http://127.0.0.1:3000", wantErr: "want a lowercase domain name"},
		{rpID: "https://example.com", origins: "https://example.com", wantErr: "want a lowercase domain name"},
		{rpID: "example.com:443", origins: "https://example.com", wantErr: "want a lowercase domain name"},
		{rpID: "Example.com", origins: "https://example.com", wantErr: "want a lowercase domain name"},
		{rpID: ".example.com", origins: "https://example.com", wantErr: "want a lowercase domain name"},
	}
	for _, tt := range tests {
		t.Run(tt.rpID+" "+tt.origins, func(t *testing.T) {
			_, err := Load("", []string{
				kekEnv,
				"APILENS_IDENTITY__WEBAUTHN__RP_ID=" + tt.rpID,
				"APILENS_IDENTITY__WEBAUTHN__ORIGINS=" + tt.origins,
			}, nil)
			if tt.wantErr == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("error = %v, want containing %q", err, tt.wantErr)
			}
		})
	}
}

func TestIdentityDevEmailCode(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Identity.DevEmailCode != "" {
		t.Fatalf("dev_email_code should default to empty, got %q", cfg.Identity.DevEmailCode)
	}

	for _, ui := range []string{"http://localhost:3000", "http://127.0.0.1:3000", "http://app.localhost"} {
		cfg, err = Load("", []string{kekEnv, "APILENS_IDENTITY__PUBLIC_UI_URL=" + ui, "APILENS_IDENTITY__DEV_EMAIL_CODE=211226"}, nil)
		if err != nil {
			t.Fatalf("public_ui_url=%s: %v", ui, err)
		}
		if cfg.Identity.DevEmailCode != "211226" {
			t.Fatalf("dev_email_code = %q", cfg.Identity.DevEmailCode)
		}
	}

	const prodErr = "only allowed when identity.public_ui_url is on localhost"
	for _, tc := range []struct {
		ui, code, nonProd, want string
	}{
		// Anything not on localhost is refused, even when the deployment
		// calls itself non-production (the old override is gone).
		{"https://app.example.com", "211226", "", prodErr},
		{"https://app.example.com", "211226", "true", prodErr},
		{"http://localhost.example.com", "211226", "", prodErr},
		{"http://172.16.12.186:3300", "211226", "", prodErr},
		{"http://172.16.12.186:3300", "211226", "true", prodErr},
		{"http://0.0.0.0:3000", "211226", "", prodErr},
		// The value must be exactly six digits, wherever it runs.
		{"http://localhost:3000", "12345", "", "want 6 digits"},
		{"http://localhost:3000", "1234567", "", "want 6 digits"},
		{"http://localhost:3000", "abcdef", "", "want 6 digits"},
		{"http://localhost:3000", "211 226", "", "want 6 digits"},
		{"http://localhost:3000", "２１１２２６", "", "want 6 digits"},
		{"https://dev.example.com", "21122", "true", "want 6 digits"},
	} {
		env := []string{kekEnv, "APILENS_IDENTITY__PUBLIC_UI_URL=" + tc.ui, "APILENS_IDENTITY__DEV_EMAIL_CODE=" + tc.code}
		if tc.nonProd != "" {
			env = append(env, "APILENS_IDENTITY__NON_PRODUCTION="+tc.nonProd)
		}
		_, err := Load("", env, nil)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("ui=%s code=%s non_production=%s: err = %v, want %q", tc.ui, tc.code, tc.nonProd, err, tc.want)
		}
		if err != nil && strings.Contains(err.Error(), tc.code) {
			t.Errorf("error leaks the code: %v", err)
		}
	}

	// A leftover non_production setting is ignored, not an error.
	if _, err := Load("", []string{kekEnv, "APILENS_IDENTITY__PUBLIC_UI_URL=https://app.example.com", "APILENS_IDENTITY__NON_PRODUCTION=true"}, nil); err != nil {
		t.Fatalf("non_production without a code: %v", err)
	}
}

func TestIdentityCORSOrigins(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Identity.CORSOrigins) != 0 {
		t.Fatalf("cors_origins should default to empty, got %v", cfg.Identity.CORSOrigins)
	}

	cfg, err = Load("", []string{kekEnv, "APILENS_IDENTITY__CORS_ORIGINS=https://app.example.com, http://localhost:3000"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(cfg.Identity.CORSOrigins, []string{"https://app.example.com", "http://localhost:3000"}) {
		t.Fatalf("cors_origins = %v", cfg.Identity.CORSOrigins)
	}

	for _, bad := range []string{"*", "app.example.com", "https://app.example.com/path", "https://app.example.com?x=1", "null"} {
		_, err := Load("", []string{kekEnv, "APILENS_IDENTITY__CORS_ORIGINS=" + bad}, nil)
		if err == nil || !strings.Contains(err.Error(), "identity.cors_origins") {
			t.Errorf("cors_origins=%q: err = %v", bad, err)
		}
	}
}

func TestJobsConfig(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Jobs.Enabled || cfg.Jobs.MaxWorkers != 10 || cfg.Jobs.MetricsInterval != 15*time.Second {
		t.Errorf("jobs defaults = %+v", cfg.Jobs)
	}

	cfg, err = Load("", []string{kekEnv, "APILENS_JOBS__ENABLED=false", "APILENS_JOBS__MAX_WORKERS=3"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Jobs.Enabled || cfg.Jobs.MaxWorkers != 3 {
		t.Errorf("jobs from env = %+v", cfg.Jobs)
	}

	_, err = Load("", []string{kekEnv, "APILENS_JOBS__MAX_WORKERS=0", "APILENS_JOBS__METRICS_INTERVAL=0s"}, nil)
	if err == nil {
		t.Fatal("expected error")
	}
	for _, want := range []string{"jobs.max_workers", "jobs.metrics_interval"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
}

func TestIdentityRateLimitDefaults(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	rl := cfg.Identity.RateLimits
	checks := []struct {
		name      string
		got, want RateLimit
	}{
		{"email_start_per_email", rl.EmailStartPerEmail, RateLimit{5, 15 * time.Minute}},
		{"email_start_per_ip", rl.EmailStartPerIP, RateLimit{20, 15 * time.Minute}},
		{"code_verify_per_email", rl.CodeVerifyPerEmail, RateLimit{10, 15 * time.Minute}},
		{"refresh_per_ip", rl.RefreshPerIP, RateLimit{60, time.Minute}},
		{"second_factor_per_user", rl.SecondFactorPerUser, RateLimit{10, 15 * time.Minute}},
		{"oauth_start_per_ip", rl.OAuthStartPerIP, RateLimit{30, 15 * time.Minute}},
		{"handoff_per_ip", rl.HandoffPerIP, RateLimit{30, 15 * time.Minute}},
		{"sso_lookup_per_ip", rl.SSOLookupPerIP, RateLimit{60, 15 * time.Minute}},
		{"invitation_lookup_per_ip", rl.InvitationLookupPerIP, RateLimit{60, 15 * time.Minute}},
		{"passkey_login_per_ip", rl.PasskeyLoginPerIP, RateLimit{60, 15 * time.Minute}},
		{"slug_check_per_user", rl.SlugCheckPerUser, RateLimit{60, time.Minute}},
		{"email_change_per_user", rl.EmailChangePerUser, RateLimit{10, 15 * time.Minute}},
		{"recovery_request_per_email", rl.RecoveryRequestPerEmail, RateLimit{3, time.Hour}},
		{"recovery_per_ip", rl.RecoveryPerIP, RateLimit{20, 15 * time.Minute}},
	}
	for _, c := range checks {
		if c.got != c.want {
			t.Errorf("%s = %+v, want %+v", c.name, c.got, c.want)
		}
	}
	if len(rl.TrustedProxies) != 0 {
		t.Errorf("trusted_proxies = %v, want empty", rl.TrustedProxies)
	}
}

func TestIdentityRateLimitEnv(t *testing.T) {
	cfg, err := Load("", []string{
		kekEnv,
		"APILENS_IDENTITY__RATE_LIMITS__REFRESH_PER_IP__LIMIT=120",
		"APILENS_IDENTITY__RATE_LIMITS__REFRESH_PER_IP__WINDOW=2m",
		"APILENS_IDENTITY__RATE_LIMITS__TRUSTED_PROXIES=10.0.0.0/8, 192.168.1.1",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	rl := cfg.Identity.RateLimits
	if rl.RefreshPerIP != (RateLimit{120, 2 * time.Minute}) {
		t.Errorf("refresh_per_ip = %+v", rl.RefreshPerIP)
	}
	if !slices.Equal(rl.TrustedProxies, []string{"10.0.0.0/8", "192.168.1.1"}) {
		t.Errorf("trusted_proxies not split: %v", rl.TrustedProxies)
	}
}

func TestIdentityRateLimitValidation(t *testing.T) {
	tests := []struct {
		env     string
		wantErr string
	}{
		{"APILENS_IDENTITY__RATE_LIMITS__EMAIL_START_PER_IP__LIMIT=0", "identity.rate_limits.email_start_per_ip"},
		{"APILENS_IDENTITY__RATE_LIMITS__CODE_VERIFY_PER_EMAIL__WINDOW=10ms", "identity.rate_limits.code_verify_per_email"},
		{"APILENS_IDENTITY__RATE_LIMITS__TRUSTED_PROXIES=not-an-ip", "identity.rate_limits.trusted_proxies"},
	}
	for _, tt := range tests {
		_, err := Load("", []string{kekEnv, tt.env}, nil)
		if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
			t.Errorf("%s: err = %v, want %q", tt.env, err, tt.wantErr)
		}
	}
}

func TestAuthzDefaults(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Authz.Enabled() {
		t.Error("authz should be disabled by default")
	}
	if cfg.Authz.CacheTTL != 5*time.Second || cfg.Authz.Insecure {
		t.Errorf("authz = %+v", cfg.Authz)
	}
}

func TestAuthzEnv(t *testing.T) {
	env := []string{
		kekEnv,
		"APILENS_AUTHZ__ENDPOINT=spicedb:50051",
		"APILENS_AUTHZ__PRESHARED_KEY=secret",
		"APILENS_AUTHZ__INSECURE=true",
		"APILENS_AUTHZ__CACHE_TTL=0s",
	}
	cfg, err := Load("", env, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := AuthzConfig{Endpoint: "spicedb:50051", PresharedKey: "secret", Insecure: true}
	if cfg.Authz != want || !cfg.Authz.Enabled() {
		t.Errorf("authz = %+v, want %+v", cfg.Authz, want)
	}
}

func TestAlertsPrivateNetworks(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Alerts != (AlertsConfig{}) {
		t.Errorf("default alerts = %+v, want private networks refused", cfg.Alerts)
	}
	cfg, err = Load("", []string{kekEnv, "APILENS_ALERTS__HEALTH_CHECKS_ALLOW_PRIVATE=true", "APILENS_ALERTS__WEBHOOKS_ALLOW_PRIVATE=true"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if want := (AlertsConfig{HealthChecksAllowPrivate: true, WebhooksAllowPrivate: true}); cfg.Alerts != want {
		t.Errorf("alerts = %+v, want %+v", cfg.Alerts, want)
	}
}

func TestSections(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Sections != (SectionsConfig{}) {
		t.Errorf("sections = %+v, want every section off by default", cfg.Sections)
	}
	env := []string{kekEnv, "APILENS_SECTIONS__INCIDENTS=true", "APILENS_SECTIONS__NOTIFICATION_CHANNELS=true"}
	if cfg, err = Load("", env, nil); err != nil {
		t.Fatal(err)
	}
	want := SectionsConfig{Incidents: true, NotificationChannels: true}
	if cfg.Sections != want {
		t.Errorf("sections = %+v, want %+v", cfg.Sections, want)
	}
}

func TestAuthzValidation(t *testing.T) {
	tests := []struct {
		name    string
		env     []string
		wantErr string
	}{
		{name: "missing key", env: []string{"APILENS_AUTHZ__ENDPOINT=spicedb:50051"}, wantErr: "authz.preshared_key is required"},
		{name: "no port", env: []string{"APILENS_AUTHZ__ENDPOINT=spicedb", "APILENS_AUTHZ__PRESHARED_KEY=k"}, wantErr: "want host:port"},
		{name: "negative ttl", env: []string{"APILENS_AUTHZ__CACHE_TTL=-1s"}, wantErr: "authz.cache_ttl"},
		{name: "key without endpoint", env: []string{"APILENS_AUTHZ__PRESHARED_KEY=k"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := Load("", append([]string{kekEnv}, tt.env...), nil)
			if tt.wantErr == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("error = %v, want containing %q", err, tt.wantErr)
			}
		})
	}
}

func TestEmailDefaults(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	e := cfg.Email
	if e.Provider != EmailProviderLog || !e.LogOnly() {
		t.Errorf("provider = %q, want log by default", e.Provider)
	}
	if e.Port != 587 || e.TLS != EmailTLSStartTLS || e.Timeout != 10*time.Second {
		t.Errorf("defaults = port %d, tls %q, timeout %v", e.Port, e.TLS, e.Timeout)
	}
	if e.From != "" || e.Host != "" {
		t.Errorf("from/host should be empty by default: %+v", e)
	}
}

func TestEmailSMTPEnv(t *testing.T) {
	env := []string{
		kekEnv,
		"APILENS_EMAIL__PROVIDER=smtp",
		"APILENS_EMAIL__HOST=smtp.example.com",
		"APILENS_EMAIL__PORT=465",
		"APILENS_EMAIL__USERNAME=apikey",
		"APILENS_EMAIL__PASSWORD=secret",
		"APILENS_EMAIL__FROM=APILens <no-reply@example.com>",
		"APILENS_EMAIL__REPLY_TO=support@example.com",
		"APILENS_EMAIL__TLS=tls",
		"APILENS_EMAIL__TIMEOUT=5s",
	}
	cfg, err := Load("", env, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := EmailConfig{
		Provider: EmailProviderSMTP, Host: "smtp.example.com", Port: 465,
		Username: "apikey", Password: "secret",
		From: "APILens <no-reply@example.com>", ReplyTo: "support@example.com",
		TLS: EmailTLSImplicit, Timeout: 5 * time.Second,
	}
	if cfg.Email != want {
		t.Errorf("email = %+v, want %+v", cfg.Email, want)
	}
	if cfg.Email.LogOnly() {
		t.Error("smtp provider reported as log-only")
	}
}

func TestEmailValidation(t *testing.T) {
	smtp := []string{"APILENS_EMAIL__PROVIDER=smtp", "APILENS_EMAIL__HOST=smtp.example.com", "APILENS_EMAIL__FROM=no-reply@example.com"}
	with := func(extra ...string) []string { return append(slices.Clone(smtp), extra...) }
	for _, tc := range []struct {
		name string
		env  []string
		want string // empty: valid
	}{
		{"smtp ok", smtp, ""},
		{"smtp without from", []string{"APILENS_EMAIL__PROVIDER=smtp", "APILENS_EMAIL__HOST=smtp.example.com"}, "email.from is required"},
		{"smtp without host", []string{"APILENS_EMAIL__PROVIDER=smtp", "APILENS_EMAIL__FROM=a@example.com"}, "email.host is required"},
		{"log without from", []string{"APILENS_EMAIL__PROVIDER=log"}, ""},
		{"unknown provider", []string{"APILENS_EMAIL__PROVIDER=sendgrid"}, "email.provider"},
		{"bad tls", with("APILENS_EMAIL__TLS=ssl"), "email.tls"},
		{"tls none", with("APILENS_EMAIL__TLS=none", "APILENS_EMAIL__PORT=25"), ""},
		{"bad port", with("APILENS_EMAIL__PORT=70000"), "email.port"},
		{"zero timeout", with("APILENS_EMAIL__TIMEOUT=0s"), "email.timeout"},
		{"bad from", []string{"APILENS_EMAIL__PROVIDER=smtp", "APILENS_EMAIL__HOST=h", "APILENS_EMAIL__FROM=not an address"}, "email.from"},
		{"bad reply_to", with("APILENS_EMAIL__REPLY_TO=nope"), "email.reply_to"},
		{"logos and support", with("APILENS_EMAIL__LOGO_URL=https://cdn.example.com/lockup.png", "APILENS_EMAIL__LOGO_DARK_URL=https://cdn.example.com/lockup-dark.png", "APILENS_EMAIL__SUPPORT_EMAIL=Support <help@example.com>"), ""},
		{"relative logo", with("APILENS_EMAIL__LOGO_URL=/lockup.png"), "email.logo_url"},
		{"dark logo alone", with("APILENS_EMAIL__LOGO_DARK_URL=https://cdn.example.com/lockup-dark.png"), "email.logo_dark_url"},
		{"bad support_email", with("APILENS_EMAIL__SUPPORT_EMAIL=help"), "email.support_email"},
		{"bad alerts_from", with("APILENS_EMAIL__ALERTS_FROM=alerts"), "email.alerts_from"},
		{"password without username", with("APILENS_EMAIL__PASSWORD=x"), "email.password"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Load("", append([]string{kekEnv}, tc.env...), nil)
			switch {
			case tc.want == "" && err != nil:
				t.Fatalf("unexpected error: %v", err)
			case tc.want != "" && err == nil:
				t.Fatalf("expected error containing %q", tc.want)
			case tc.want != "" && !strings.Contains(err.Error(), tc.want):
				t.Fatalf("error %q does not mention %q", err, tc.want)
			}
		})
	}
}

func TestIdentityGoogle(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Identity.Google.Enabled() {
		t.Error("google enabled by default")
	}
	cfg, err = Load("", []string{kekEnv, "APILENS_IDENTITY__ISSUER=https://api.example.com", "APILENS_IDENTITY__GOOGLE__CLIENT_ID=cid", "APILENS_IDENTITY__GOOGLE__CLIENT_SECRET=sec"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	g := cfg.Identity.Google
	if !g.Enabled() || g.ClientID != "cid" || g.ClientSecret != "sec" {
		t.Errorf("google = %+v", g)
	}
	if got := cfg.Identity.GoogleRedirectURI(); got != "https://api.example.com/api/v1/auth/google/callback" {
		t.Errorf("redirect = %q", got)
	}
	for _, tt := range []struct {
		env     string
		wantErr string
	}{
		{"APILENS_IDENTITY__GOOGLE__CLIENT_ID=cid", "identity.google.client_secret is required"},
		{"APILENS_IDENTITY__GOOGLE__CLIENT_SECRET=sec", "identity.google.client_id is required"},
	} {
		_, err := Load("", []string{kekEnv, tt.env}, nil)
		if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
			t.Errorf("%s: err = %v, want %q", tt.env, err, tt.wantErr)
		}
	}
}

func TestQuotaForProject(t *testing.T) {
	n := func(v int64) *int64 { return &v }
	d := QuotaConfig{RecordsPerMinute: 6000, BytesPerDay: 1 << 30}
	for _, c := range []struct {
		records, bytes *int64
		want           QuotaConfig
	}{
		{nil, nil, d},
		{n(100000), nil, QuotaConfig{RecordsPerMinute: 100000, BytesPerDay: 1 << 30}},
		{n(0), n(0), QuotaConfig{}},
		{nil, n(5 << 30), QuotaConfig{RecordsPerMinute: 6000, BytesPerDay: 5 << 30}},
	} {
		if got := d.ForProject(c.records, c.bytes); got != c.want {
			t.Errorf("ForProject(%v, %v) = %+v, want %+v", c.records, c.bytes, got, c.want)
		}
	}
}

func TestIngestSpike(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if s := cfg.Ingest.Spike; s != (SpikeConfig{Enabled: true, Multiplier: 3, FloorPerMinute: 1000}) {
		t.Fatalf("spike defaults = %+v", s)
	}
	for _, tt := range []struct {
		env     []string
		wantErr string
	}{
		{[]string{"APILENS_INGEST__SPIKE__MULTIPLIER=0.5"}, "ingest.spike.multiplier must be >= 1"},
		{[]string{"APILENS_INGEST__SPIKE__FLOOR_PER_MINUTE=0"}, "ingest.spike.floor_per_minute must be >= 1"},
	} {
		_, err := Load("", append([]string{kekEnv}, tt.env...), nil)
		if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
			t.Errorf("%v: err = %v, want %q", tt.env, err, tt.wantErr)
		}
	}
	// Disabled, the thresholds are not checked.
	if _, err := Load("", []string{kekEnv, "APILENS_INGEST__SPIKE__ENABLED=false", "APILENS_INGEST__SPIKE__MULTIPLIER=0"}, nil); err != nil {
		t.Fatalf("disabled spike protection: %v", err)
	}
}
