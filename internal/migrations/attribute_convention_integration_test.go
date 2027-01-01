//go:build integration

package migrations_test

import (
	"context"
	"io/fs"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"

	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

// TestClickHouseAttributeConventionMigration checks 00029: every signal
// table has attributes Map(LowCardinality(String), String), attr_number
// Map(LowCardinality(String), Float64) and the key and value indexes;
// attributes stored before survive the key-type change; the Up section runs
// twice; and it rolls back and re-applies.
func TestClickHouseAttributeConventionMigration(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	db := ch.OpenDB(chCfg, "")
	t.Cleanup(func() { _ = db.Close() })
	provider, err := goose.NewProvider(goose.DialectClickHouse, db, migrations.ClickHouseFS())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(ctx, 26); err != nil {
		t.Fatalf("roll back to 00026: %v", err)
	}
	// Rows written under the old key type.
	for _, q := range []string{
		`INSERT INTO api_requests (project_id, timestamp, attributes) VALUES (generateUUIDv4(), now64(3), map('tenant', 'acme'))`,
		`INSERT INTO rum_events (project_id, timestamp, attributes) VALUES (generateUUIDv4(), now64(3), map('tenant', 'acme'))`,
	} {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}

	tables := []string{"api_logs", "api_requests", "api_spans", "rum_events"}
	type shape struct{ attributes, number, indexes string }
	read := func() map[string]shape {
		t.Helper()
		out := map[string]shape{}
		rows, err := db.QueryContext(ctx, `SELECT table, name, type FROM system.columns
			WHERE database = currentDatabase() AND table IN ('api_logs', 'api_requests', 'api_spans', 'rum_events')
			AND name IN ('attributes', 'attr_number')`)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var table, name, typ string
			if err := rows.Scan(&table, &name, &typ); err != nil {
				t.Fatal(err)
			}
			s := out[table]
			if name == "attributes" {
				s.attributes = typ
			} else {
				s.number = typ
			}
			out[table] = s
		}
		_ = rows.Close()
		rows, err = db.QueryContext(ctx, `SELECT table, arrayStringConcat(arraySort(groupArray(expr || ' ' || type_full)), '; ')
			FROM system.data_skipping_indices WHERE database = currentDatabase()
			AND table IN ('api_logs', 'api_requests', 'api_spans', 'rum_events') AND name IN ('idx_attr_keys', 'idx_attr_values')
			GROUP BY table`)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var table, idx string
			if err := rows.Scan(&table, &idx); err != nil {
				t.Fatal(err)
			}
			s := out[table]
			s.indexes = idx
			out[table] = s
		}
		return out
	}
	want := shape{
		attributes: "Map(LowCardinality(String), String)",
		number:     "Map(LowCardinality(String), Float64)",
		indexes:    "mapKeys(attributes) bloom_filter(0.01); mapValues(attributes) bloom_filter(0.01)",
	}
	check := func(when string) {
		t.Helper()
		got := read()
		for _, table := range tables {
			if got[table] != want {
				t.Errorf("%s: %s = %+v, want %+v", when, table, got[table], want)
			}
		}
		for _, table := range []string{"api_requests", "rum_events"} {
			var tenant string
			if err := db.QueryRowContext(ctx, `SELECT attributes['tenant'] FROM `+table+` LIMIT 1`).Scan(&tenant); err != nil || tenant != "acme" {
				t.Errorf("%s: %s attributes['tenant'] = %q, %v; want acme", when, table, tenant, err)
			}
		}
	}
	check("after up")

	// Running the Up section again changes nothing.
	file, err := fs.ReadFile(migrations.ClickHouseFS(), "00029_attribute_convention.sql")
	if err != nil {
		t.Fatal(err)
	}
	up, _, _ := strings.Cut(strings.SplitN(string(file), "-- +goose Up", 2)[1], "-- +goose Down")
	for _, stmt := range strings.Split(up, ";") {
		if stmt = strings.TrimSpace(stmt); stmt != "" {
			if _, err := db.ExecContext(ctx, stmt); err != nil {
				t.Fatalf("apply 00029 again: %s: %v", stmt, err)
			}
		}
	}
	check("after a second run")

	if _, err := provider.DownTo(ctx, 26); err != nil {
		t.Fatalf("roll back 00029: %v", err)
	}
	got := read()
	if got["api_requests"].attributes != "Map(String, String)" || got["rum_events"].attributes != "Map(String, String)" ||
		got["api_requests"].number != "" || got["api_spans"].number != "" || got["rum_events"].number != "" || got["api_spans"].indexes != "" {
		t.Fatalf("after down = %+v", got)
	}
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatalf("re-apply after rollback: %v", err)
	}
	check("after re-apply")
}
