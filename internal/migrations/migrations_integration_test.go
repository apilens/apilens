//go:build integration

package migrations_test

import (
	"context"
	"fmt"
	"io/fs"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/apilens/apilens/internal/features/retention"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

func TestMigrationsApplyAndAreIdempotent(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)

	pool := testutil.MigratedPostgres(t)
	if err := migrations.UpPostgres(ctx, pool, logger); err != nil {
		t.Fatalf("second postgres run should be a no-op: %v", err)
	}
	if err := migrations.UpRiver(ctx, pool, logger); err != nil {
		t.Fatalf("second river run should be a no-op: %v", err)
	}
	var tables []string
	rows, err := pool.Query(ctx, `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		tables = append(tables, name)
	}
	for _, want := range []string{"api_keys", "apps", "audit_events", "auth_email_tokens", "backup_codes", "environments", "invitations", "memberships", "org_sso_connections", "organizations", "outbox", "passkey_credentials", "projects", "recovery_requests", "sessions", "signing_keys", "user_totp", "users", "river_job", "river_migration", "river_queue"} {
		if !slices.Contains(tables, want) {
			t.Errorf("postgres table %q missing (have %v)", want, tables)
		}
	}

	chCfg := testutil.ClickHouse(t)
	chCfg.Database = "apilens_migrations" // also proves the database is created on demand
	for i := range 2 {
		if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
			t.Fatalf("clickhouse run %d: %v", i+1, err)
		}
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	var names []string
	chRows, err := conn.Query(ctx, "SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name")
	if err != nil {
		t.Fatal(err)
	}
	for chRows.Next() {
		var name string
		if err := chRows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		names = append(names, name)
	}
	_ = chRows.Close()
	for _, want := range []string{"api_consumers", "api_consumers_mv", "api_deploys", "api_logs", "api_requests", "api_requests_1h", "api_requests_1h_mv", "api_requests_1m", "api_requests_1m_mv", "api_spans"} {
		if !slices.Contains(names, want) {
			t.Errorf("clickhouse table %q missing (have %v)", want, names)
		}
	}
}

func TestPostgresUsersMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	// Active emails are unique case-insensitively; a soft-deleted user frees it.
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'Ada@Example.com')`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'ada@example.com')`); err == nil {
		t.Fatal("duplicate active email (different case) should violate users_email_active")
	}
	if _, err := pool.Exec(ctx, `UPDATE users SET deleted_at = now()`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'ada@example.com')`); err != nil {
		t.Fatalf("email of a deleted user should be reusable: %v", err)
	}
	var prefs, onboarding string
	if err := pool.QueryRow(ctx, `SELECT preferences::text, onboarding::text FROM users WHERE deleted_at IS NULL`).Scan(&prefs, &onboarding); err != nil {
		t.Fatal(err)
	}
	if prefs != "{}" || onboarding != "{}" {
		t.Errorf("jsonb defaults = %q, %q; want {}", prefs, onboarding)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO audit_events (user_id, actor_user_id, event, ip, metadata)
		SELECT id, id, 'user.login', '203.0.113.7', '{"method":"magic_link"}' FROM users WHERE deleted_at IS NULL`); err != nil {
		t.Fatal(err)
	}

	if _, err := provider.DownTo(ctx, 1); err != nil {
		t.Fatalf("roll back to 00001: %v", err)
	}
	for _, table := range []string{"users", "audit_events"} {
		if tableExists(t, pool, table) {
			t.Errorf("table %q should be dropped after rollback", table)
		}
	}
	if !tableExists(t, pool, "organizations") {
		t.Error("rollback of 00002 must not touch the baseline schema")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if !tableExists(t, pool, "users") {
		t.Error("users missing after re-apply")
	}
}

func TestPostgresSigningKeysMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	insert := `INSERT INTO signing_keys (kid, alg, public_jwk, private_key_enc, activated_at, retired_at)
		VALUES ($1, 'RS256', '{"kty":"RSA"}', '\x01', $2, $3)`
	day := func(d int) *time.Time { ts := time.Date(2026, 1, d, 0, 0, 0, 0, time.UTC); return &ts }
	if _, err := pool.Exec(ctx, insert, "k1", day(1), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insert, "k2", day(2), nil); err == nil {
		t.Fatal("a second active key should violate signing_keys_one_active")
	}
	if _, err := pool.Exec(ctx, insert, "k3", nil, day(2)); err == nil {
		t.Fatal("a retired key must have been activated")
	}
	if _, err := pool.Exec(ctx, `INSERT INTO signing_keys (kid, alg, public_jwk, private_key_enc) VALUES ('k4', 'HS256', '{}', '\x01')`); err == nil {
		t.Fatal("only RS256 keys are allowed")
	}
	if _, err := pool.Exec(ctx, insert, "k5", day(1), day(2)); err != nil {
		t.Fatalf("retired keys do not count towards the one active key: %v", err)
	}

	if _, err := provider.DownTo(ctx, 2); err != nil {
		t.Fatalf("roll back to 00002: %v", err)
	}
	if tableExists(t, pool, "signing_keys") {
		t.Error("signing_keys should be dropped after rollback")
	}
	if !tableExists(t, pool, "users") {
		t.Error("rollback of 00003 must not touch 00002")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if !tableExists(t, pool, "signing_keys") {
		t.Error("signing_keys missing after re-apply")
	}
}

func TestPostgresSessionsMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	var userID string
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'sess@example.com') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO sessions (id, user_id, family_id, token_hash, amr, ip, expires_at)
		VALUES ($1, $2, $1, $3, '{otp}', '203.0.113.7', now() + interval '1 day')`
	s1 := "00000000-0000-0000-0000-000000000001"
	if _, err := pool.Exec(ctx, insert, s1, userID, "h1"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insert, "00000000-0000-0000-0000-000000000002", userID, "h1"); err == nil {
		t.Fatal("duplicate token_hash should violate the unique constraint")
	}
	if _, err := pool.Exec(ctx, `UPDATE sessions SET revoked_at = now() WHERE id = $1`, s1); err == nil {
		t.Fatal("revoked_at without revoked_reason should violate the check")
	}
	if _, err := pool.Exec(ctx, `UPDATE sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1`, s1); err != nil {
		t.Fatal(err)
	}
	var remember bool
	var userAgent, label string
	if err := pool.QueryRow(ctx, `SELECT remember, user_agent, device_label FROM sessions WHERE id = $1`, s1).Scan(&remember, &userAgent, &label); err != nil {
		t.Fatal(err)
	}
	if remember || userAgent != "" || label != "" {
		t.Errorf("defaults = %v, %q, %q; want false, empty, empty", remember, userAgent, label)
	}
	// Deleting the user cascades to their sessions.
	if _, err := pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("sessions after user delete = %d, %v; want 0", n, err)
	}

	if _, err := provider.DownTo(ctx, 3); err != nil {
		t.Fatalf("roll back to 00003: %v", err)
	}
	if tableExists(t, pool, "sessions") {
		t.Error("sessions should be dropped after rollback")
	}
	if !tableExists(t, pool, "signing_keys") || !tableExists(t, pool, "users") {
		t.Error("rollback of 00004 must not touch earlier migrations")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if !tableExists(t, pool, "sessions") {
		t.Error("sessions missing after re-apply")
	}
}

func TestPostgresEmailTokensMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	var userID string
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'tok@example.com') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO auth_email_tokens (id, email, intent, user_id, link_token_hash, code_hash, next_path, ip, expires_at)
		VALUES (gen_random_uuid(), 'tok@example.com', $1, $2, $3, 'c', $4, '203.0.113.7', now() + interval '15 minutes')`
	if _, err := pool.Exec(ctx, insert, "signin", userID, "l1", "/projects/x?tab=y"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insert, "signup", nil, "l2", nil); err != nil {
		t.Fatalf("signup without a user or next_path: %v", err)
	}
	if _, err := pool.Exec(ctx, insert, "signin", nil, "l1", nil); err == nil {
		t.Fatal("duplicate link_token_hash should violate the unique constraint")
	}
	if _, err := pool.Exec(ctx, insert, "reset_password", nil, "l3", nil); err == nil {
		t.Fatal("unknown intent should violate the check")
	}
	for _, ok := range []string{"/", "/projects", "/a/b?c=d#e", "/" + strings.Repeat("a", 511)} {
		if _, err := pool.Exec(ctx, insert, "verify_email", nil, "ok"+ok, ok); err != nil {
			t.Errorf("next_path %q should be accepted: %v", ok, err)
		}
	}
	for i, bad := range []string{
		"", "projects", "https://evil.example", "//evil.example", "/\\evil.example",
		"/a b", "/a\tb", "/a\nb", "javascript:alert(1)", "/" + strings.Repeat("a", 512),
	} {
		if _, err := pool.Exec(ctx, insert, "change_email", nil, fmt.Sprintf("bad%d", i), bad); err == nil {
			t.Errorf("next_path %q should violate the check", bad)
		}
	}
	var attempts int
	var userAgent string
	if err := pool.QueryRow(ctx, `SELECT attempts, user_agent FROM auth_email_tokens WHERE link_token_hash = 'l1'`).Scan(&attempts, &userAgent); err != nil {
		t.Fatal(err)
	}
	if attempts != 0 || userAgent != "" {
		t.Errorf("defaults = %d, %q; want 0, empty", attempts, userAgent)
	}
	// Deleting the user cascades to their tokens; tokens without a user stay.
	if _, err := pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM auth_email_tokens WHERE link_token_hash IN ('l1', 'l2')`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("tokens after user delete = %d, %v; want 1", n, err)
	}

	if _, err := provider.DownTo(ctx, 4); err != nil {
		t.Fatalf("roll back to 00004: %v", err)
	}
	if tableExists(t, pool, "auth_email_tokens") {
		t.Error("auth_email_tokens should be dropped after rollback")
	}
	if !tableExists(t, pool, "sessions") || !tableExists(t, pool, "users") {
		t.Error("rollback of 00005 must not touch earlier migrations")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if !tableExists(t, pool, "auth_email_tokens") {
		t.Error("auth_email_tokens missing after re-apply")
	}
}

// 00006 created oauth_identities and 00051 drops it: at head the table is gone, and 00051's
// Down brings the table back (never its rows) so an operator can roll the release back.
func TestPostgresOAuthIdentitiesDropped(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	if tableExists(t, pool, "oauth_identities") {
		t.Fatal("oauth_identities should be gone at head: 00051 drops it")
	}

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 50); err != nil {
		t.Fatalf("roll back to 00050: %v", err)
	}
	if !tableExists(t, pool, "oauth_identities") {
		t.Error("00051 Down must restore the table, so a rolled-back release can read it")
	}
	// Restored empty: the drop destroyed the rows, which the migration says plainly.
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM oauth_identities`).Scan(&n); err != nil || n != 0 {
		t.Errorf("rows after restore = %d, %v; want 0", n, err)
	}
	if !tableExists(t, pool, "users") || !tableExists(t, pool, "org_sso_connections") {
		t.Error("rolling back 00051 must not touch earlier migrations")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if tableExists(t, pool, "oauth_identities") {
		t.Error("oauth_identities should be dropped again after re-apply")
	}
}

func TestPostgresPasskeysMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	var userID, otherID string
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'passkey@example.com') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'other@example.com') RETURNING id`).Scan(&otherID); err != nil {
		t.Fatal(err)
	}
	insert := `INSERT INTO passkey_credentials (id, user_id, credential_id, public_key, name) VALUES (gen_random_uuid(), $1, $2, $3, $4)`
	key := []byte{0xa5, 0x01, 0x02}
	if _, err := pool.Exec(ctx, insert, userID, []byte("cred-1"), key, "MacBook"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insert, userID, []byte("cred-2"), key, "iPhone"); err != nil {
		t.Fatalf("second passkey for the same user: %v", err)
	}
	if _, err := pool.Exec(ctx, insert, otherID, []byte("cred-1"), key, "Stolen"); err == nil {
		t.Fatal("a credential_id registered to another user should violate the unique constraint")
	}
	if _, err := pool.Exec(ctx, insert, userID, []byte{}, key, "Empty"); err == nil {
		t.Fatal("empty credential_id should violate the check")
	}
	if _, err := pool.Exec(ctx, insert, userID, []byte("cred-3"), []byte{}, "No key"); err == nil {
		t.Fatal("empty public_key should violate the check")
	}
	if _, err := pool.Exec(ctx, insert, userID, []byte("cred-3"), key, ""); err == nil {
		t.Fatal("empty name should violate the check")
	}
	if _, err := pool.Exec(ctx, insert, userID, []byte("cred-3"), key, strings.Repeat("n", 65)); err == nil {
		t.Fatal("a name over 64 characters should violate the check")
	}
	if _, err := pool.Exec(ctx, `UPDATE passkey_credentials SET sign_count = -1 WHERE credential_id = 'cred-1'`); err == nil {
		t.Fatal("negative sign_count should violate the check")
	}
	if _, err := pool.Exec(ctx, `UPDATE passkey_credentials SET sign_count = 4294967296 WHERE credential_id = 'cred-1'`); err == nil {
		t.Fatal("sign_count above uint32 should violate the check")
	}
	if _, err := pool.Exec(ctx, `UPDATE passkey_credentials SET backup_state = true WHERE credential_id = 'cred-1'`); err == nil {
		t.Fatal("backup_state without backup_eligible should violate the check")
	}
	var (
		attestation, aaguid string
		signCount           int64
		transports          []string
		be, bs              bool
		lastUsed            *time.Time
	)
	if err := pool.QueryRow(ctx, `SELECT attestation_type, aaguid::text, sign_count, transports, backup_eligible, backup_state, last_used_at
		FROM passkey_credentials WHERE credential_id = 'cred-1'`).Scan(&attestation, &aaguid, &signCount, &transports, &be, &bs, &lastUsed); err != nil {
		t.Fatal(err)
	}
	if attestation != "" || aaguid != "00000000-0000-0000-0000-000000000000" || signCount != 0 || len(transports) != 0 || be || bs || lastUsed != nil {
		t.Errorf("defaults = %q %q %d %v %v %v %v", attestation, aaguid, signCount, transports, be, bs, lastUsed)
	}
	var hasIndex bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE tablename = 'passkey_credentials' AND indexname = 'passkey_credentials_user')`).Scan(&hasIndex); err != nil || !hasIndex {
		t.Errorf("passkey_credentials_user index missing: %v", err)
	}
	if _, err := pool.Exec(ctx, insert, otherID, []byte("cred-9"), key, "YubiKey"); err != nil {
		t.Fatal(err)
	}
	// Deleting a user cascades to their passkeys only.
	if _, err := pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM passkey_credentials`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("passkeys after user delete = %d, %v; want 1", n, err)
	}

	if _, err := provider.DownTo(ctx, 6); err != nil {
		t.Fatalf("roll back to 00006: %v", err)
	}
	if tableExists(t, pool, "passkey_credentials") {
		t.Error("passkey_credentials should be dropped after rollback")
	}
	if !tableExists(t, pool, "oauth_identities") || !tableExists(t, pool, "users") {
		t.Error("rollback of 00007 must not touch earlier migrations")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if !tableExists(t, pool, "passkey_credentials") {
		t.Error("passkey_credentials missing after re-apply")
	}
}

func TestPostgresTOTPMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	var userID, otherID string
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'totp@example.com') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'other@example.com') RETURNING id`).Scan(&otherID); err != nil {
		t.Fatal(err)
	}

	// user_totp: one row per user, ciphertext required.
	insertTOTP := `INSERT INTO user_totp (user_id, secret_enc) VALUES ($1, $2)`
	if _, err := pool.Exec(ctx, insertTOTP, userID, []byte{0x01, 0x02}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertTOTP, userID, []byte{0x03}); err == nil {
		t.Fatal("a second secret for the same user should violate the primary key")
	}
	if _, err := pool.Exec(ctx, insertTOTP, otherID, []byte{}); err == nil {
		t.Fatal("empty secret_enc should violate the check")
	}
	if _, err := pool.Exec(ctx, insertTOTP, otherID, []byte{0x04}); err != nil {
		t.Fatal(err)
	}
	var confirmed *time.Time
	if err := pool.QueryRow(ctx, `SELECT confirmed_at FROM user_totp WHERE user_id = $1`, userID).Scan(&confirmed); err != nil || confirmed != nil {
		t.Fatalf("confirmed_at default = %v, %v; want NULL", confirmed, err)
	}

	// backup_codes: a hash is unique per user, not globally.
	insertCode := `INSERT INTO backup_codes (id, user_id, code_hash) VALUES (gen_random_uuid(), $1, $2)`
	if _, err := pool.Exec(ctx, insertCode, userID, "h1"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertCode, userID, "h1"); err == nil {
		t.Fatal("the same code_hash twice for one user should violate the unique constraint")
	}
	if _, err := pool.Exec(ctx, insertCode, otherID, "h1"); err != nil {
		t.Fatalf("the same code_hash for another user: %v", err)
	}
	if _, err := pool.Exec(ctx, insertCode, userID, ""); err == nil {
		t.Fatal("empty code_hash should violate the check")
	}

	// recovery_requests: unique token, cooling-off after the request, one end state.
	insertReq := `INSERT INTO recovery_requests (id, user_id, token_hash, ready_at, ip) VALUES ($1, $2, $3, $4, '203.0.113.7')`
	r1 := "00000000-0000-0000-0000-000000000001"
	if _, err := pool.Exec(ctx, insertReq, r1, userID, "t1", time.Now().Add(24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertReq, "00000000-0000-0000-0000-000000000002", otherID, "t1", time.Now().Add(24*time.Hour)); err == nil {
		t.Fatal("duplicate token_hash should violate the unique constraint")
	}
	if _, err := pool.Exec(ctx, insertReq, "00000000-0000-0000-0000-000000000003", userID, "", time.Now().Add(24*time.Hour)); err == nil {
		t.Fatal("empty token_hash should violate the check")
	}
	if _, err := pool.Exec(ctx, insertReq, "00000000-0000-0000-0000-000000000004", userID, "t4", time.Now().Add(-time.Hour)); err == nil {
		t.Fatal("ready_at before requested_at should violate the check")
	}
	if _, err := pool.Exec(ctx, `UPDATE recovery_requests SET confirmed_at = now(), cancelled_at = now() WHERE id = $1`, r1); err == nil {
		t.Fatal("a request both confirmed and cancelled should violate the check")
	}
	if _, err := pool.Exec(ctx, insertReq, "00000000-0000-0000-0000-000000000005", otherID, "t5", time.Now().Add(24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	var userAgent string
	if err := pool.QueryRow(ctx, `SELECT user_agent FROM recovery_requests WHERE id = $1`, r1).Scan(&userAgent); err != nil || userAgent != "" {
		t.Fatalf("user_agent default = %q, %v; want empty", userAgent, err)
	}
	var hasIndex bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE tablename = 'recovery_requests' AND indexname = 'recovery_requests_user')`).Scan(&hasIndex); err != nil || !hasIndex {
		t.Errorf("recovery_requests_user index missing: %v", err)
	}

	// Deleting a user cascades to their rows in all three tables only.
	if _, err := pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"user_totp", "backup_codes", "recovery_requests"} {
		var n int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM `+table).Scan(&n); err != nil || n != 1 {
			t.Errorf("%s rows after user delete = %d, %v; want 1", table, n, err)
		}
	}

	if _, err := provider.DownTo(ctx, 7); err != nil {
		t.Fatalf("roll back to 00007: %v", err)
	}
	for _, table := range []string{"user_totp", "backup_codes", "recovery_requests"} {
		if tableExists(t, pool, table) {
			t.Errorf("table %q should be dropped after rollback", table)
		}
	}
	if !tableExists(t, pool, "passkey_credentials") || !tableExists(t, pool, "users") {
		t.Error("rollback of 00008 must not touch earlier migrations")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	for _, table := range []string{"user_totp", "backup_codes", "recovery_requests"} {
		if !tableExists(t, pool, table) {
			t.Errorf("table %q missing after re-apply", table)
		}
	}
}

func TestPostgresMembershipsMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	var userID, otherID string
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'owner@example.com') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'other@example.com') RETURNING id`).Scan(&otherID); err != nil {
		t.Fatal(err)
	}

	// organizations: new columns with defaults; allowed_domains lower-case only.
	var orgID string
	if err := pool.QueryRow(ctx, `INSERT INTO organizations (id, slug, name, created_by) VALUES (gen_random_uuid(), 'acme', 'Acme', $1) RETURNING id`, userID).Scan(&orgID); err != nil {
		t.Fatal(err)
	}
	var domains []string
	var domainJoin bool
	if err := pool.QueryRow(ctx, `SELECT allowed_domains, domain_join FROM organizations WHERE id = $1`, orgID).Scan(&domains, &domainJoin); err != nil {
		t.Fatal(err)
	}
	if len(domains) != 0 || domainJoin {
		t.Errorf("defaults = %v, %v; want {}, false", domains, domainJoin)
	}
	if _, err := pool.Exec(ctx, `UPDATE organizations SET allowed_domains = '{acme.com,acme.io}', domain_join = true WHERE id = $1`, orgID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE organizations SET allowed_domains = '{Acme.com}' WHERE id = $1`, orgID); err == nil {
		t.Fatal("an upper-case allowed domain should violate the check")
	}

	// memberships: one row per (org, user), known roles only.
	insertMember := `INSERT INTO memberships (org_id, user_id, role, invited_by) VALUES ($1, $2, $3, $4)`
	if _, err := pool.Exec(ctx, insertMember, orgID, userID, "owner", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertMember, orgID, userID, "admin", nil); err == nil {
		t.Fatal("a second membership for the same (org, user) should violate the primary key")
	}
	if _, err := pool.Exec(ctx, insertMember, orgID, otherID, "superuser", nil); err == nil {
		t.Fatal("unknown role should violate the check")
	}
	if _, err := pool.Exec(ctx, insertMember, orgID, otherID, "viewer", userID); err != nil {
		t.Fatal(err)
	}
	// The database does not guard the last owner; that is the service layer's job.
	if _, err := pool.Exec(ctx, `UPDATE memberships SET role = 'member' WHERE org_id = $1 AND user_id = $2`, orgID, userID); err != nil {
		t.Fatalf("demoting the last owner is a service-layer rule, not SQL: %v", err)
	}

	// invitations: one pending per (org, email) case-insensitively, 7-day default expiry.
	insertInvite := `INSERT INTO invitations (id, org_id, email, role, token_hash, invited_by) VALUES ($1, $2, $3, $4, $5, $6)`
	i1 := "00000000-0000-0000-0000-000000000001"
	if _, err := pool.Exec(ctx, insertInvite, i1, orgID, "New@Example.com", "member", "t1", userID); err != nil {
		t.Fatal(err)
	}
	var ttlSeconds int64
	if err := pool.QueryRow(ctx, `SELECT extract(epoch FROM expires_at - created_at)::bigint FROM invitations WHERE id = $1`, i1).Scan(&ttlSeconds); err != nil {
		t.Fatal(err)
	}
	if ttl := time.Duration(ttlSeconds) * time.Second; ttl != 7*24*time.Hour {
		t.Errorf("default expiry = %v after creation; want 7 days", ttl)
	}
	if _, err := pool.Exec(ctx, insertInvite, "00000000-0000-0000-0000-000000000002", orgID, "new@example.com", "admin", "t2", nil); err == nil {
		t.Fatal("a second pending invitation for the same address should violate invitations_org_email_pending")
	}
	if _, err := pool.Exec(ctx, insertInvite, "00000000-0000-0000-0000-000000000003", orgID, "x@example.com", "member", "t1", nil); err == nil {
		t.Fatal("duplicate token_hash should violate the unique constraint")
	}
	if _, err := pool.Exec(ctx, insertInvite, "00000000-0000-0000-0000-000000000004", orgID, "y@example.com", "root", "t4", nil); err == nil {
		t.Fatal("unknown role should violate the check")
	}
	if _, err := pool.Exec(ctx, insertInvite, "00000000-0000-0000-0000-000000000005", orgID, "z@example.com", "member", "", nil); err == nil {
		t.Fatal("empty token_hash should violate the check")
	}
	if _, err := pool.Exec(ctx, `UPDATE invitations SET accepted_at = now(), revoked_at = now() WHERE id = $1`, i1); err == nil {
		t.Fatal("an invitation both accepted and revoked should violate the check")
	}
	if _, err := pool.Exec(ctx, `UPDATE invitations SET revoked_at = now() WHERE id = $1`, i1); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertInvite, "00000000-0000-0000-0000-000000000006", orgID, "new@example.com", "admin", "t6", nil); err != nil {
		t.Fatalf("a revoked invitation frees the address for a new one: %v", err)
	}

	// Deleting a user cascades to their memberships and nulls invited_by/created_by.
	if _, err := pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID); err != nil {
		t.Fatal(err)
	}
	var members, invitedBy int
	if err := pool.QueryRow(ctx, `SELECT count(*), count(invited_by) FROM memberships`).Scan(&members, &invitedBy); err != nil || members != 1 || invitedBy != 0 {
		t.Fatalf("memberships after user delete = %d (invited_by set %d), %v; want 1 (0)", members, invitedBy, err)
	}
	var createdBy *string
	if err := pool.QueryRow(ctx, `SELECT created_by::text FROM organizations WHERE id = $1`, orgID).Scan(&createdBy); err != nil || createdBy != nil {
		t.Fatalf("created_by after user delete = %v, %v; want NULL", createdBy, err)
	}

	if _, err := provider.DownTo(ctx, 8); err != nil {
		t.Fatalf("roll back to 00008: %v", err)
	}
	for _, table := range []string{"memberships", "invitations"} {
		if tableExists(t, pool, table) {
			t.Errorf("table %q should be dropped after rollback", table)
		}
	}
	var cols int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns
		WHERE table_name = 'organizations' AND column_name IN ('allowed_domains', 'domain_join', 'created_by')`).Scan(&cols); err != nil || cols != 0 {
		t.Errorf("organizations domain-join columns after rollback = %d, %v; want 0", cols, err)
	}
	if !tableExists(t, pool, "organizations") || !tableExists(t, pool, "user_totp") {
		t.Error("rollback of 00009 must not touch earlier migrations")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	for _, table := range []string{"memberships", "invitations"} {
		if !tableExists(t, pool, table) {
			t.Errorf("table %q missing after re-apply", table)
		}
	}
}

func TestPostgresOrgSSOMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}

	var orgID, otherID string
	if err := pool.QueryRow(ctx, `INSERT INTO organizations (id, slug, name) VALUES (gen_random_uuid(), 'acme', 'Acme') RETURNING id`).Scan(&orgID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `INSERT INTO organizations (id, slug, name) VALUES (gen_random_uuid(), 'other', 'Other') RETURNING id`).Scan(&otherID); err != nil {
		t.Fatal(err)
	}

	// One connection per organization, with defaults.
	insertConn := `INSERT INTO org_sso_connections (org_id, issuer, client_id, client_secret_enc) VALUES ($1, $2, $3, $4)`
	if _, err := pool.Exec(ctx, insertConn, orgID, "https://idp.example.com", "client", []byte{0x01}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertConn, orgID, "https://idp2.example.com", "client2", []byte{0x02}); err == nil {
		t.Fatal("a second connection for the same organization should violate the primary key")
	}
	var domains []string
	var enforce bool
	var role string
	var lastLogin *time.Time
	if err := pool.QueryRow(ctx, `SELECT domains, enforce, default_role, last_login_at FROM org_sso_connections WHERE org_id = $1`, orgID).
		Scan(&domains, &enforce, &role, &lastLogin); err != nil {
		t.Fatal(err)
	}
	if len(domains) != 0 || enforce || role != "member" || lastLogin != nil {
		t.Errorf("defaults = %v, %v, %q, %v; want {}, false, member, NULL", domains, enforce, role, lastLogin)
	}

	// Required, non-empty settings.
	for name, args := range map[string][]any{
		"empty issuer":        {otherID, "", "client", []byte{0x01}},
		"empty client_id":     {otherID, "https://idp.example.com", "", []byte{0x01}},
		"empty client secret": {otherID, "https://idp.example.com", "client", []byte{}},
	} {
		if _, err := pool.Exec(ctx, insertConn, args...); err == nil {
			t.Errorf("%s should violate a check", name)
		}
	}

	// Domains are lower-case; default_role is never owner.
	if _, err := pool.Exec(ctx, `UPDATE org_sso_connections SET domains = '{acme.com,acme.io}', enforce = true, default_role = 'viewer' WHERE org_id = $1`, orgID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE org_sso_connections SET domains = '{Acme.com}' WHERE org_id = $1`, orgID); err == nil {
		t.Fatal("an upper-case domain should violate the check")
	}
	for _, bad := range []string{"owner", "superuser"} {
		if _, err := pool.Exec(ctx, `UPDATE org_sso_connections SET default_role = $2 WHERE org_id = $1`, orgID, bad); err == nil {
			t.Errorf("default_role %q should violate the check", bad)
		}
	}
	var hasIndex bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE tablename = 'org_sso_connections' AND indexname = 'org_sso_connections_domains')`).Scan(&hasIndex); err != nil || !hasIndex {
		t.Errorf("org_sso_connections_domains index missing: %v", err)
	}

	// Deleting an organization cascades to its connection only.
	if _, err := pool.Exec(ctx, insertConn, otherID, "https://idp.example.com", "client", []byte{0x01}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM organizations WHERE id = $1`, orgID); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM org_sso_connections`).Scan(&n); err != nil || n != 1 {
		t.Errorf("connections after organization delete = %d, %v; want 1", n, err)
	}

	if _, err := provider.DownTo(ctx, 9); err != nil {
		t.Fatalf("roll back to 00009: %v", err)
	}
	if tableExists(t, pool, "org_sso_connections") {
		t.Error("table org_sso_connections should be dropped after rollback")
	}
	if !tableExists(t, pool, "memberships") || !tableExists(t, pool, "organizations") {
		t.Error("rollback of 00010 must not touch earlier migrations")
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if !tableExists(t, pool, "org_sso_connections") {
		t.Error("table org_sso_connections missing after re-apply")
	}
}

func tableExists(t *testing.T, pool *pgxpool.Pool, name string) bool {
	t.Helper()
	var ok bool
	if err := pool.QueryRow(t.Context(), `SELECT to_regclass('public.' || $1) IS NOT NULL`, name).Scan(&ok); err != nil {
		t.Fatal(err)
	}
	return ok
}

func TestPostgresOAuthProviderMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"oauth_clients", "oauth_auth_requests", "oauth_tokens"} {
		if !tableExists(t, pool, name) {
			t.Fatalf("table %s missing", name)
		}
	}

	insertClient := `INSERT INTO oauth_clients (id, secret_hash, auth_method, grant_types) VALUES ($1, $2, $3, $4)`
	if _, err := pool.Exec(ctx, insertClient, "web", "hash", "client_secret_basic", []string{"authorization_code", "refresh_token"}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertClient, "cli", nil, "none", []string{"authorization_code"}); err != nil {
		t.Fatal(err)
	}
	for name, args := range map[string][]any{
		"public with secret":       {"c1", "hash", "none", []string{}},
		"confidential, no secret":  {"c2", nil, "client_secret_basic", []string{}},
		"unknown grant":            {"c3", "hash", "client_secret_basic", []string{"password"}},
		"unknown auth method":      {"c4", "hash", "private_key_jwt", []string{}},
		"public client_credential": {"c5", nil, "none", []string{"client_credentials"}},
	} {
		if _, err := pool.Exec(ctx, insertClient, args...); err == nil {
			t.Errorf("%s should violate a check", name)
		}
	}

	var userID string
	if err := pool.QueryRow(ctx, `INSERT INTO users (id, email) VALUES (gen_random_uuid(), 'ada@example.com') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	insertReq := `INSERT INTO oauth_auth_requests (id, client_id, redirect_uri, response_type, expires_at, user_id, auth_time, code_hash)
		VALUES (gen_random_uuid(), 'web', 'https://client.example.com/cb', 'code', now() + interval '10 minutes', $1, $2, $3)`
	if _, err := pool.Exec(ctx, insertReq, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertReq, userID, time.Now(), "code-hash"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertReq, nil, nil, "other-hash"); err == nil {
		t.Error("a code for a request nobody signed in to should violate a check")
	}
	if _, err := pool.Exec(ctx, insertReq, userID, nil, nil); err == nil {
		t.Error("a user without auth_time should violate a check")
	}

	insertToken := `INSERT INTO oauth_tokens (id, client_id, user_id, expires_at, refresh_token_hash, refresh_expires_at)
		VALUES (gen_random_uuid(), 'web', $1, now() + interval '15 minutes', $2, $3)`
	if _, err := pool.Exec(ctx, insertToken, nil, nil, nil); err != nil {
		t.Fatal("a client token:", err)
	}
	if _, err := pool.Exec(ctx, insertToken, userID, "rt", time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, insertToken, nil, "rt2", time.Now().Add(time.Hour)); err == nil {
		t.Error("a refresh token without a user should violate a check")
	}
	if _, err := pool.Exec(ctx, insertToken, userID, "rt3", nil); err == nil {
		t.Error("a refresh token without a lifetime should violate a check")
	}

	// Deleting a client cascades to its requests and tokens.
	if _, err := pool.Exec(ctx, `DELETE FROM oauth_clients WHERE id = 'web'`); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM oauth_auth_requests) + (SELECT count(*) FROM oauth_tokens)`).Scan(&n); err != nil || n != 0 {
		t.Errorf("rows left after client delete = %d, %v; want 0", n, err)
	}

	if _, err := provider.DownTo(ctx, 10); err != nil {
		t.Fatalf("roll back to 00010: %v", err)
	}
	for _, name := range []string{"oauth_clients", "oauth_auth_requests", "oauth_tokens"} {
		if tableExists(t, pool, name) {
			t.Errorf("table %s should be dropped after rollback", name)
		}
	}
	if !tableExists(t, pool, "org_sso_connections") {
		t.Error("rollback of 00011 must not touch earlier migrations")
	}
	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if !tableExists(t, pool, "oauth_tokens") {
		t.Error("table oauth_tokens missing after re-apply")
	}
}

func TestPostgresDefaultAppsMigrationBackfills(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 11); err != nil {
		t.Fatalf("roll back to 00011: %v", err)
	}

	// bare: no app (created through the API before 00012), backfilled;
	// seeded: already has an app, left alone; gone: soft-deleted, left alone.
	if _, err := pool.Exec(ctx, `INSERT INTO organizations (id, slug, name) VALUES (gen_random_uuid(), 'acme', 'Acme')`); err != nil {
		t.Fatal(err)
	}
	for _, p := range []struct{ slug, deleted string }{{"bare", "NULL"}, {"seeded", "NULL"}, {"gone", "now()"}} {
		q := fmt.Sprintf(`INSERT INTO projects (id, org_id, slug, name, deleted_at)
			SELECT gen_random_uuid(), id, $1::text, upper($1::text), %s FROM organizations WHERE slug = 'acme'`, p.deleted)
		if _, err := pool.Exec(ctx, q, p.slug); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO apps (id, project_id, slug, name)
		SELECT gen_random_uuid(), id, 'storefront', 'Storefront' FROM projects WHERE slug = 'seeded'`); err != nil {
		t.Fatal(err)
	}

	apps := func() []string {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT p.slug || ':' || a.slug || ':' || a.name FROM apps a JOIN projects p ON p.id = a.project_id
			WHERE a.deleted_at IS NULL ORDER BY 1`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var out []string
		for rows.Next() {
			var s string
			if err := rows.Scan(&s); err != nil {
				t.Fatal(err)
			}
			out = append(out, s)
		}
		return out
	}
	want := []string{"bare:bare:BARE", "seeded:storefront:Storefront"}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("apply 00012: %v", err)
	}
	if got := apps(); !slices.Equal(got, want) {
		t.Fatalf("apps after backfill = %v, want %v", got, want)
	}

	// Down is a no-op and re-applying does not duplicate.
	if _, err := provider.DownTo(ctx, 11); err != nil {
		t.Fatalf("roll back 00012: %v", err)
	}
	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply 00012: %v", err)
	}
	if got := apps(); !slices.Equal(got, want) {
		t.Fatalf("apps after re-apply = %v, want %v", got, want)
	}
}

// TestPostgresAlertRuleSDKGroupsMigration checks 00028 and 00029: alert
// rules filtering by a dashboard consumer group get the group's name (the
// SDK consumer group they now match), then the dashboard group tables go.
func TestPostgresAlertRuleSDKGroupsMigration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 27); err != nil {
		t.Fatalf("roll back to 00027: %v", err)
	}
	if !tableExists(t, pool, "consumer_groups") || !tableExists(t, pool, "consumer_group_members") {
		t.Fatal("00029 down should recreate the consumer group tables")
	}

	// Two projects, each with an app and a dashboard group.
	const (
		shop, blog         = "00000000-0000-0000-0000-00000000000a", "00000000-0000-0000-0000-00000000000b"
		shopApp, blogApp   = "00000000-0000-0000-0000-0000000000a1", "00000000-0000-0000-0000-0000000000b1"
		partners, blogTeam = "00000000-0000-0000-0000-0000000000a2", "00000000-0000-0000-0000-0000000000b2"
		deleted            = "00000000-0000-0000-0000-0000000000ff"
	)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	exec(`INSERT INTO organizations (id, slug, name) VALUES (gen_random_uuid(), 'acme', 'Acme')`)
	for _, p := range []struct{ id, slug, app, group, name string }{
		{shop, "shop", shopApp, partners, "Partners"},
		{blog, "blog", blogApp, blogTeam, "Blog team"},
	} {
		exec(`INSERT INTO projects (id, org_id, slug, name) SELECT $1::uuid, id, $2::text, $2::text FROM organizations WHERE slug = 'acme'`, p.id, p.slug)
		exec(`INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, 'api', 'API')`, p.app, p.id)
		exec(`INSERT INTO consumer_groups (id, project_id, name) VALUES ($1, $2, $3)`, p.group, p.id, p.name)
	}
	exec(`INSERT INTO consumer_group_members (project_id, consumer_id, group_id) VALUES ($1, 'alice', $2)`, shop, partners)

	// Rules of shop, by name, with their filters before 00028.
	before := map[string]string{
		"group":          `{"group": "` + partners + `"}`,
		"group and more": `{"group": "` + partners + `", "consumer": "alice", "endpoint": "GET /a"}`,
		"other project":  `{"group": "` + blogTeam + `"}`,
		"deleted group":  `{"group": "` + deleted + `"}`,
		"no group":       `{"endpoint": "POST /b"}`,
		"no filters":     `{}`,
	}
	for name, f := range before {
		exec(`INSERT INTO alert_rules (id, project_id, app_id, environment, name, metric, condition, threshold, window_s, every_s, filters, updated_at)
			VALUES (gen_random_uuid(), $1, $2, 'production', $3, 'traffic', 'gt', 0, 300, 60, $4::jsonb, '2026-01-01T00:00:00Z')`, shop, shopApp, name, f)
	}
	check := func(stage string, want map[string]string) {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT name, filters::text, updated_at = '2026-01-01T00:00:00Z' FROM alert_rules`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		got := map[string]string{}
		for rows.Next() {
			var name, f string
			var untouched bool
			if err := rows.Scan(&name, &f, &untouched); err != nil {
				t.Fatal(err)
			}
			if !untouched {
				t.Errorf("%s: rule %q updated_at changed", stage, name)
			}
			got[name] = f
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		for name, w := range want {
			if got[name] != w {
				t.Errorf("%s: rule %q filters = %s, want %s", stage, name, got[name], w)
			}
		}
	}
	after := map[string]string{
		"group":          `{"group": "Partners"}`,
		"group and more": `{"group": "Partners", "consumer": "alice", "endpoint": "GET /a"}`,
		// Another project's group, or one deleted since, is left as is: as a
		// group name it matches no requests, as the rule counted nobody before.
		"other project": before["other project"],
		"deleted group": before["deleted group"],
		"no group":      before["no group"],
		"no filters":    before["no filters"],
	}

	if _, err := provider.UpTo(ctx, 28); err != nil {
		t.Fatalf("apply 00028: %v", err)
	}
	check("after 00028", after)

	// Down maps the names back to the project's groups.
	if _, err := provider.DownTo(ctx, 27); err != nil {
		t.Fatalf("roll back 00028: %v", err)
	}
	check("after 00028 down", before)

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("apply 00028 and 00029: %v", err)
	}
	check("after 00029", after)
	if tableExists(t, pool, "consumer_groups") || tableExists(t, pool, "consumer_group_members") {
		t.Fatal("00029 should drop the consumer group tables")
	}
}

// TestPostgresAPIKeyCreatorMigrationBackfills checks 00030: api_keys gains
// created_by, backfilled from the api_key.created audit events (keys without
// one stay NULL), and the last-use columns; Down drops them.
func TestPostgresAPIKeyCreatorMigrationBackfills(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 29); err != nil {
		t.Fatalf("roll back to 00029: %v", err)
	}
	const user, audited, unknown = "00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000b1", "00000000-0000-4000-8000-0000000000b2"
	for _, q := range []string{
		`INSERT INTO users (id, email) VALUES ('` + user + `', 'creator@example.com')`,
		`INSERT INTO organizations (id, slug, name) VALUES (gen_random_uuid(), 'acme', 'Acme')`,
		`INSERT INTO projects (id, org_id, slug, name) SELECT gen_random_uuid(), id, 'shop', 'Shop' FROM organizations`,
		`INSERT INTO api_keys (id, project_id, name, prefix, key_hash)
		 SELECT '` + audited + `', id, 'audited', 'apl_live_aaaaaaa', repeat('a', 64) FROM projects`,
		`INSERT INTO api_keys (id, project_id, name, prefix, key_hash)
		 SELECT '` + unknown + `', id, 'unknown', 'apl_live_bbbbbbb', repeat('b', 64) FROM projects`,
		`INSERT INTO audit_events (user_id, actor_user_id, event, metadata)
		 VALUES ('` + user + `', '` + user + `', 'api_key.created', '{"key_id": "` + audited + `"}')`,
	} {
		if _, err := pool.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := provider.UpTo(ctx, 30); err != nil {
		t.Fatalf("apply 00030: %v", err)
	}
	var auditedBy, unknownBy string
	if err := pool.QueryRow(ctx, `SELECT
		(SELECT coalesce(created_by::text, '') FROM api_keys WHERE id = $1),
		(SELECT coalesce(created_by::text, '') FROM api_keys WHERE id = $2)`, audited, unknown).Scan(&auditedBy, &unknownBy); err != nil {
		t.Fatal(err)
	}
	if auditedBy != user || unknownBy != "" {
		t.Fatalf("created_by after 00030: audited %q, unknown %q", auditedBy, unknownBy)
	}
	if _, err := pool.Exec(ctx, `UPDATE api_keys SET last_used_sdk = 'apilenss/0.5.0', last_used_ip = '203.0.113.7'`); err != nil {
		t.Fatal(err)
	}

	if _, err := provider.DownTo(ctx, 29); err != nil {
		t.Fatalf("roll back 00030: %v", err)
	}
	var cols int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns WHERE table_name = 'api_keys'
		AND column_name IN ('created_by', 'last_used_sdk', 'last_used_ip')`).Scan(&cols); err != nil {
		t.Fatal(err)
	}
	if cols != 0 {
		t.Fatalf("00030 down left %d columns", cols)
	}
	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply: %v", err)
	}
}

// TestPostgresDomainVerificationsMigration checks 00093 on existing claims:
// every domain an active organization lists, and every domain its SSO
// connection lists (added to allowed_domains), starts pending with its own
// token; deleted organizations get none; down drops the table.
func TestPostgresDomainVerificationsMigration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 91); err != nil {
		t.Fatalf("roll back to 00091: %v", err)
	}
	const acme, gone = "00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2"
	for _, q := range []string{
		`INSERT INTO organizations (id, slug, name, allowed_domains) VALUES ('` + acme + `', 'acme', 'Acme', '{acme.com}')`,
		`INSERT INTO organizations (id, slug, name, allowed_domains, deleted_at) VALUES ('` + gone + `', 'gone', 'Gone', '{gone.com}', now())`,
		`INSERT INTO org_sso_connections (org_id, issuer, client_id, client_secret_enc, domains)
		 VALUES ('` + acme + `', 'https://idp.example.com', 'c', '\x01', '{acme.com,acme.io}')`,
	} {
		if _, err := pool.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := provider.UpTo(ctx, 92); err != nil {
		t.Fatalf("apply 00093: %v", err)
	}
	var allowed []string
	if err := pool.QueryRow(ctx, `SELECT allowed_domains FROM organizations WHERE id = $1`, acme).Scan(&allowed); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(allowed, []string{"acme.com", "acme.io"}) {
		t.Fatalf("allowed_domains = %v, want the SSO domain appended", allowed)
	}
	rows, err := pool.Query(ctx, `SELECT org_id::text, domain, token, verified_at IS NOT NULL FROM org_domain_verifications ORDER BY domain`)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	tokens := map[string]bool{}
	for rows.Next() {
		var org, domain, token string
		var verified bool
		if err := rows.Scan(&org, &domain, &token, &verified); err != nil {
			t.Fatal(err)
		}
		if verified || len(token) != 32 || tokens[token] {
			t.Errorf("%s: verified %v token %q, want pending with its own token", domain, verified, token)
		}
		tokens[token] = true
		got = append(got, org+" "+domain)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if want := []string{acme + " acme.com", acme + " acme.io"}; !slices.Equal(got, want) {
		t.Fatalf("verifications = %v, want %v", got, want)
	}

	if _, err := provider.DownTo(ctx, 91); err != nil {
		t.Fatalf("roll back 00093: %v", err)
	}
	if tableExists(t, pool, "org_domain_verifications") {
		t.Fatal("org_domain_verifications should be dropped after rollback")
	}
	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply: %v", err)
	}
}

// TestPostgresAuditScopeMigration checks 00031 on a database with existing
// events: org and project ids are backfilled from metadata, org events get
// the actor's name, user_id becomes ON DELETE SET NULL, and down restores
// the cascade and drops the new columns.
func TestPostgresAuditScopeMigration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 30); err != nil {
		t.Fatalf("roll back to 00030: %v", err)
	}

	const (
		ada  = "00000000-0000-0000-0000-0000000000ad"
		org  = "00000000-0000-0000-0000-0000000000a1"
		proj = "00000000-0000-0000-0000-0000000000b1"
	)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	exec(`INSERT INTO users (id, email, name) VALUES ($1, 'ada@example.com', 'Ada')`, ada)
	for _, e := range []struct{ event, meta string }{
		{"user.updated", `{"fields": ["name"]}`},
		{"org.created", `{"org_id": "` + org + `", "slug": "acme"}`},
		{"capture_policy.updated", `{"org_id": "` + org + `", "project_id": "` + proj + `"}`},
		{"login.failed", `{"org_id": "not-a-uuid"}`},
	} {
		exec(`INSERT INTO audit_events (user_id, actor_user_id, event, metadata) VALUES ($1, $1, $2, $3::jsonb)`, ada, e.event, e.meta)
	}

	if _, err := provider.UpTo(ctx, 31); err != nil {
		t.Fatalf("apply 00031: %v", err)
	}
	type row struct{ org, project, actorLabel string }
	scoped := func() map[string]row {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT event, coalesce(org_id::text, ''), coalesce(project_id::text, ''), coalesce(actor_label, '') FROM audit_events`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		got := map[string]row{}
		for rows.Next() {
			var ev string
			var r row
			if err := rows.Scan(&ev, &r.org, &r.project, &r.actorLabel); err != nil {
				t.Fatal(err)
			}
			got[ev] = r
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return got
	}
	want := map[string]row{
		"user.updated":           {},
		"org.created":            {org, "", "Ada"},
		"capture_policy.updated": {org, proj, "Ada"},
		"login.failed":           {},
	}
	if got := scoped(); !maps.Equal(got, want) {
		t.Fatalf("after 00031 = %v, want %v", got, want)
	}
	for _, idx := range []string{"audit_events_org_created", "audit_events_project_created"} {
		if !tableExists(t, pool, idx) {
			t.Errorf("index %s missing", idx)
		}
	}
	fkAction := func() string {
		t.Helper()
		var action string
		if err := pool.QueryRow(ctx, `SELECT confdeltype::text FROM pg_constraint WHERE conname = 'audit_events_user_id_fkey'`).Scan(&action); err != nil {
			t.Fatal(err)
		}
		return action
	}
	if a := fkAction(); a != "n" {
		t.Errorf("user_id on delete = %q, want n (SET NULL)", a)
	}

	if _, err := provider.DownTo(ctx, 30); err != nil {
		t.Fatalf("roll back 00031: %v", err)
	}
	if a := fkAction(); a != "c" {
		t.Errorf("user_id on delete after down = %q, want c (CASCADE)", a)
	}
	var cols int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns
		WHERE table_name = 'audit_events' AND column_name IN ('org_id', 'project_id', 'target_type', 'target_id', 'target_label', 'request_id', 'changes', 'actor_label')`).Scan(&cols); err != nil {
		t.Fatal(err)
	}
	if cols != 0 {
		t.Errorf("%d new columns left after down", cols)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM audit_events`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 4 {
		t.Errorf("events after down = %d, want 4", n)
	}

	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply 00031: %v", err)
	}
	if got := scoped(); !maps.Equal(got, want) {
		t.Fatalf("after re-apply = %v, want %v", got, want)
	}
}

func TestClickHouseSpanEventsMigrationRollsBack(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	db := ch.OpenDB(chCfg, "")
	t.Cleanup(func() { _ = db.Close() })
	columns := func() []string {
		t.Helper()
		rows, err := db.QueryContext(ctx, `SELECT name FROM system.columns
			WHERE database = currentDatabase() AND table = 'api_spans'
			AND (name IN ('status_message', 'links') OR startsWith(name, 'events.')) ORDER BY name`)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		var names []string
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				t.Fatal(err)
			}
			names = append(names, name)
		}
		return names
	}
	want := []string{"events.attributes", "events.name", "events.time", "links", "status_message"}
	if got := columns(); !slices.Equal(got, want) {
		t.Fatalf("after up = %v, want %v", got, want)
	}

	provider, err := goose.NewProvider(goose.DialectClickHouse, db, migrations.ClickHouseFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 3); err != nil {
		t.Fatalf("roll back to 00003: %v", err)
	}
	if got := columns(); len(got) != 0 {
		t.Fatalf("after down = %v, want none", got)
	}

	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	if got := columns(); !slices.Equal(got, want) {
		t.Fatalf("after re-apply = %v, want %v", got, want)
	}
}

// TestClickHouseLogsSpansRetentionMigration checks 00005: api_logs and
// api_spans keep 90 days (D6), and rolling it back restores 30.
func TestClickHouseLogsSpansRetentionMigration(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	db := ch.OpenDB(chCfg, "")
	t.Cleanup(func() { _ = db.Close() })
	ttls := func() map[string]int {
		t.Helper()
		rows, err := db.QueryContext(ctx, retention.TablesQuery)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		out := map[string]int{}
		for rows.Next() {
			var name, stmt string
			if err := rows.Scan(&name, &stmt); err != nil {
				t.Fatal(err)
			}
			if name == "api_logs" || name == "api_spans" {
				out[name], _ = retention.ParseDays(stmt)
			}
		}
		return out
	}
	if got, want := ttls(), map[string]int{"api_logs": 90, "api_spans": 90}; !maps.Equal(got, want) {
		t.Fatalf("after up = %v, want %v", got, want)
	}

	provider, err := goose.NewProvider(goose.DialectClickHouse, db, migrations.ClickHouseFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 4); err != nil {
		t.Fatalf("roll back to 00004: %v", err)
	}
	if got, want := ttls(), map[string]int{"api_logs": 30, "api_spans": 30}; !maps.Equal(got, want) {
		t.Fatalf("after down = %v, want %v", got, want)
	}
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
}

// TestPostgresIncidentsMigrationBackfills checks 00054 on a database with
// alert events: each rule-sourced event ends up with exactly one Incident in
// the matching state, numbered per project in the order the events started,
// uptime events are left alone, and applying the migration's Up section a
// second time changes nothing.
func TestPostgresIncidentsMigrationBackfills(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 53); err != nil {
		t.Fatalf("roll back to 00053: %v", err)
	}
	const (
		rule1 = "00000000-0000-4000-8000-0000000000a1"
		rule2 = "00000000-0000-4000-8000-0000000000a2"
		ev1   = "00000000-0000-4000-8000-0000000000e1"
		ev2   = "00000000-0000-4000-8000-0000000000e2"
		ev3   = "00000000-0000-4000-8000-0000000000e3"
		ev4   = "00000000-0000-4000-8000-0000000000e4"
		up1   = "00000000-0000-4000-8000-0000000000e5"
	)
	for _, q := range []string{
		`INSERT INTO organizations (id, slug, name) VALUES (gen_random_uuid(), 'acme', 'Acme')`,
		`INSERT INTO projects (id, org_id, slug, name) SELECT gen_random_uuid(), id, 'shop', 'Shop' FROM organizations`,
		`INSERT INTO projects (id, org_id, slug, name) SELECT gen_random_uuid(), id, 'docs', 'Docs' FROM organizations`,
		`INSERT INTO apps (id, project_id, slug, name) SELECT gen_random_uuid(), id, 'storefront', 'Storefront' FROM projects WHERE slug = 'shop'`,
		`INSERT INTO apps (id, project_id, slug, name) SELECT gen_random_uuid(), id, 'site', 'Site' FROM projects WHERE slug = 'docs'`,
		`INSERT INTO alert_rules (id, project_id, app_id, environment, name, metric, condition, threshold, window_s, every_s)
		 SELECT '` + rule1 + `', project_id, id, 'production', 'Checkout 5xx', 'errors', 'gt', 1, 300, 60 FROM apps WHERE slug = 'storefront'`,
		`INSERT INTO alert_rules (id, project_id, app_id, environment, name, metric, condition, threshold, window_s, every_s)
		 SELECT '` + rule2 + `', project_id, id, 'staging', 'Docs slow', 'p95', 'gt', 1, 300, 60 FROM apps WHERE slug = 'site'`,
		`INSERT INTO alert_events (id, rule_id, state, value, started_at, ended_at) VALUES
		 ('` + ev1 + `', '` + rule1 + `', 'resolved', 5, now() - interval '3 days', now() - interval '3 days' + interval '10 minutes'),
		 ('` + ev2 + `', '` + rule1 + `', 'resolved', 6, now() - interval '2 days', now() - interval '2 days' + interval '5 minutes'),
		 ('` + ev3 + `', '` + rule1 + `', 'triggered', 7, now() - interval '1 hour', NULL),
		 ('` + ev4 + `', '` + rule2 + `', 'triggered', 9, now() - interval '2 hours', NULL)`,
		`INSERT INTO alert_events (id, kind, rule_id, monitor_app_id, monitor_environment, state, value, started_at)
		 SELECT '` + up1 + `', 'uptime', NULL, id, 'production', 'triggered', 90, now() - interval '5 minutes' FROM apps WHERE slug = 'storefront'`,
	} {
		if _, err := pool.Exec(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	if _, err := provider.UpTo(ctx, 54); err != nil {
		t.Fatalf("apply 00054: %v", err)
	}

	type incident struct {
		ref             int32
		state, title    string
		severity, cause string
		timeline        string
	}
	read := func() map[string]incident {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT e.id::text, i.ref, i.state, i.title, i.severity, i.cause_key,
			coalesce((SELECT string_agg(kind, ',' ORDER BY id) FROM incident_timeline WHERE incident_id = i.id), '')
			FROM alert_events e JOIN incidents i ON i.id = e.incident_id`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		got := map[string]incident{}
		for rows.Next() {
			var id string
			var in incident
			if err := rows.Scan(&id, &in.ref, &in.state, &in.title, &in.severity, &in.cause, &in.timeline); err != nil {
				t.Fatal(err)
			}
			got[id] = in
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return got
	}
	got := read()
	want := map[string]incident{
		ev1: {1, "resolved", "Checkout 5xx on Storefront · production", "medium", "src:rule:" + rule1 + ":", "opened,alert_joined,alert_resolved,resolved"},
		ev2: {2, "resolved", "Checkout 5xx on Storefront · production", "medium", "", "opened,alert_joined,alert_resolved,resolved"},
		ev3: {3, "open", "Checkout 5xx on Storefront · production", "medium", "", "opened,alert_joined"},
		ev4: {1, "open", "Docs slow on Site · staging", "medium", "", "opened,alert_joined"},
	}
	if len(got) != len(want) {
		t.Fatalf("events with an incident = %d, want %d: %+v", len(got), len(want), got)
	}
	for id, w := range want {
		g := got[id]
		if g.ref != w.ref || g.state != w.state || g.title != w.title || g.severity != w.severity || g.timeline != w.timeline || !strings.HasPrefix(g.cause, "src:rule:") {
			t.Errorf("event %s: incident = %+v, want %+v", id[len(id)-2:], g, w)
		}
	}
	var incidents, timeline, refs int
	var uptimeIncident *string
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM incidents), (SELECT count(*) FROM incident_timeline),
		(SELECT sum(last_ref) FROM incident_refs), (SELECT incident_id::text FROM alert_events WHERE id = $1)`, up1).Scan(&incidents, &timeline, &refs, &uptimeIncident); err != nil {
		t.Fatal(err)
	}
	if incidents != 4 || timeline != 4+4+2+2 || refs != 3+1 || uptimeIncident != nil {
		t.Fatalf("incidents %d, timeline entries %d, last refs %d, uptime event incident %v", incidents, timeline, refs, uptimeIncident)
	}

	// Running the migration again changes nothing.
	file, err := fs.ReadFile(migrations.PostgresFS(), "00054_incidents.sql")
	if err != nil {
		t.Fatal(err)
	}
	up, _, _ := strings.Cut(strings.SplitN(string(file), "-- +goose Up", 2)[1], "-- +goose Down")
	if _, err := pool.Exec(ctx, up); err != nil {
		t.Fatalf("apply 00054 again: %v", err)
	}
	if again := read(); !maps.Equal(again, got) {
		t.Fatalf("incidents changed by a second run: %+v, was %+v", again, got)
	}
	var incidents2, timeline2, refs2 int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM incidents), (SELECT count(*) FROM incident_timeline), (SELECT sum(last_ref) FROM incident_refs)`).Scan(&incidents2, &timeline2, &refs2); err != nil {
		t.Fatal(err)
	}
	if incidents2 != incidents || timeline2 != timeline || refs2 != refs {
		t.Fatalf("second run: incidents %d, timeline %d, refs %d; first run %d, %d, %d", incidents2, timeline2, refs2, incidents, timeline, refs)
	}

	// Down and back up again keeps the events and numbers them the same.
	if _, err := provider.DownTo(ctx, 53); err != nil {
		t.Fatalf("roll back 00054: %v", err)
	}
	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply: %v", err)
	}
	again := read()
	delete(again, up1) // 00061 gives the uptime event its own Incident
	if !maps.Equal(again, got) {
		t.Fatalf("incidents after down and up: %+v, was %+v", again, got)
	}
}

// TestPostgresHealthUptimeIncidentsMigrationBackfills checks 00061 on a
// database with health check and uptime events: each gets exactly one
// Incident in the matching state, numbered after the Incidents that exist,
// and applying the migration's Up section a second time changes nothing.
func TestPostgresHealthUptimeIncidentsMigrationBackfills(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)

	db := stdlib.OpenDBFromPool(pool)
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations.PostgresFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 58); err != nil {
		t.Fatalf("roll back to 00058: %v", err)
	}
	const (
		check = "00000000-0000-4000-8000-0000000000c1"
		hc1   = "00000000-0000-4000-8000-0000000000e2"
		hc2   = "00000000-0000-4000-8000-0000000000e3"
		up1   = "00000000-0000-4000-8000-0000000000e4"
		up2   = "00000000-0000-4000-8000-0000000000e5"
	)
	for _, q := range []string{
		`INSERT INTO organizations (id, slug, name) VALUES (gen_random_uuid(), 'acme', 'Acme')`,
		`INSERT INTO projects (id, org_id, slug, name) SELECT gen_random_uuid(), id, 'shop', 'Shop' FROM organizations`,
		`INSERT INTO apps (id, project_id, slug, name) SELECT gen_random_uuid(), id, 'storefront', 'Storefront' FROM projects`,
		`INSERT INTO health_checks (id, project_id, app_id, environment, url)
		 SELECT '` + check + `', project_id, id, 'production', 'https://shop.example.com/healthz?token=secret' FROM apps`,
		`INSERT INTO alert_events (id, kind, health_check_id, state, value, started_at, ended_at, details) VALUES
		 ('` + hc1 + `', 'health_check', '` + check + `', 'resolved', 12, now() - interval '2 days', now() - interval '2 days' + interval '5 minutes', '{}'),
		 ('` + hc2 + `', 'health_check', '` + check + `', 'triggered', 12, now() - interval '1 hour', NULL, '{}')`,
		`INSERT INTO alert_events (id, kind, rule_id, monitor_app_id, monitor_environment, state, value, started_at, ended_at)
		 SELECT '` + up1 + `', 'uptime', NULL, id, 'staging', 'resolved', 90, now() - interval '1 day', now() - interval '1 day' + interval '3 minutes' FROM apps`,
		`INSERT INTO alert_events (id, kind, rule_id, monitor_app_id, monitor_environment, state, value, started_at)
		 SELECT '` + up2 + `', 'uptime', NULL, id, 'production', 'triggered', 90, now() - interval '5 minutes' FROM apps`,
	} {
		if _, err := pool.Exec(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	if _, err := provider.UpTo(ctx, 61); err != nil {
		t.Fatalf("apply 00061: %v", err)
	}

	type incident struct {
		ref                                int32
		state, title, env, cause, timeline string
		actors                             string
	}
	read := func() map[string]incident {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT e.id::text, i.ref, i.state, i.title, i.environment, i.cause_key,
			coalesce((SELECT string_agg(kind, ',' ORDER BY id) FROM incident_timeline WHERE incident_id = i.id), ''),
			coalesce((SELECT string_agg(DISTINCT actor_kind, ',') FROM incident_timeline WHERE incident_id = i.id), '')
			FROM alert_events e JOIN incidents i ON i.id = e.incident_id`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		got := map[string]incident{}
		for rows.Next() {
			var id string
			var in incident
			if err := rows.Scan(&id, &in.ref, &in.state, &in.title, &in.env, &in.cause, &in.timeline, &in.actors); err != nil {
				t.Fatal(err)
			}
			got[id] = in
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return got
	}
	got := read()
	const resolvedTimeline = "opened,alert_joined,alert_resolved,resolved"
	want := map[string]incident{
		hc1: {1, "resolved", "shop.example.com/healthz on Storefront · production", "production", "src:health_check:" + check + ":", resolvedTimeline, "health_check,system"},
		hc2: {3, "open", "shop.example.com/healthz on Storefront · production", "production", "src:health_check:" + check + ":", "opened,alert_joined", "health_check"},
		up1: {2, "resolved", "No heartbeats on Storefront · staging", "staging", "src:uptime:", resolvedTimeline, "system,uptime"},
		up2: {4, "open", "No heartbeats on Storefront · production", "production", "src:uptime:", "opened,alert_joined", "uptime"},
	}
	for id, w := range want {
		g, ok := got[id]
		if !ok || g.ref != w.ref || g.state != w.state || g.title != w.title || g.env != w.env ||
			!strings.HasPrefix(g.cause, w.cause) || g.timeline != w.timeline || g.actors != w.actors {
			t.Errorf("event %s: incident = %+v, want %+v", id[len(id)-2:], g, w)
		}
	}
	if len(got) != 4 {
		t.Fatalf("events with an incident = %d, want 4: %+v", len(got), got)
	}
	var sourceName string
	if err := pool.QueryRow(ctx, `SELECT source_name FROM alert_events WHERE id = $1`, hc1).Scan(&sourceName); err != nil || sourceName != "shop.example.com/healthz" {
		t.Errorf("health check source_name = %q, %v", sourceName, err)
	}
	var incidents, timeline, lastRef int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM incidents), (SELECT count(*) FROM incident_timeline), (SELECT last_ref FROM incident_refs)`).Scan(&incidents, &timeline, &lastRef); err != nil {
		t.Fatal(err)
	}

	file, err := fs.ReadFile(migrations.PostgresFS(), "00061_health_uptime_incidents.sql")
	if err != nil {
		t.Fatal(err)
	}
	up, _, _ := strings.Cut(strings.SplitN(string(file), "-- +goose Up", 2)[1], "-- +goose Down")
	if _, err := pool.Exec(ctx, up); err != nil {
		t.Fatalf("apply 00061 again: %v", err)
	}
	if again := read(); !maps.Equal(again, got) {
		t.Fatalf("incidents changed by a second run: %+v, was %+v", again, got)
	}
	var incidents2, timeline2, lastRef2 int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM incidents), (SELECT count(*) FROM incident_timeline), (SELECT last_ref FROM incident_refs)`).Scan(&incidents2, &timeline2, &lastRef2); err != nil {
		t.Fatal(err)
	}
	if incidents2 != incidents || timeline2 != timeline || lastRef2 != lastRef || lastRef != 4 {
		t.Fatalf("second run: incidents %d, timeline %d, last ref %d; first run %d, %d, %d (want last ref 4)", incidents2, timeline2, lastRef2, incidents, timeline, lastRef)
	}

	// Down unlinks the events and drops their Incidents.
	if _, err := provider.DownTo(ctx, 58); err != nil {
		t.Fatalf("roll back 00061: %v", err)
	}
	var left, linked int
	if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM incidents), (SELECT count(*) FROM alert_events WHERE incident_id IS NOT NULL)`).Scan(&left, &linked); err != nil || left != 0 || linked != 0 {
		t.Fatalf("after down: incidents %d, linked events %d, %v; want 0, 0", left, linked, err)
	}
	if err := migrations.UpPostgres(ctx, pool, testutil.Logger(t)); err != nil {
		t.Fatalf("re-apply: %v", err)
	}
	if again := read(); !maps.Equal(again, got) {
		t.Fatalf("incidents after down and up: %+v, was %+v", again, got)
	}
}
