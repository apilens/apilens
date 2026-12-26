//go:build integration

package account_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/identity/account"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/testutil"
)

// Deleting an account emails its address the date it is removed for good,
// in the deletion's transaction, whatever its preferences; a deletion
// refused (sole owner) or of a gone account sends nothing.
func TestDeleteEmailsTheAccount(t *testing.T) {
	ctx := context.Background()
	pool := testutil.MigratedPostgres(t)
	reg := jobs.NewRegistry()
	// Insert-only: the jobs are checked in river_job, never worked.
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[email.SendArgs]) error { return nil }))
	jc, err := jobs.New(pool, config.JobsConfig{}, reg, time.Second, testutil.Logger(t), prometheus.NewRegistry())
	if err != nil {
		t.Fatal(err)
	}
	svc := account.New(pool, nil).WithJobs(jc)
	id := newUser(t, ctx, pool, "bye@example.com", nil)
	if _, err := pool.Exec(ctx, `UPDATE users SET preferences = '{"security_emails": false, "team_emails": false}' WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	d, err := svc.Delete(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Delete(ctx, id); err == nil {
		t.Fatal("deleting a deleted account succeeded")
	}
	rows, err := pool.Query(ctx, `SELECT args FROM river_job WHERE kind = 'email.send'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var sent []email.SendArgs
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			t.Fatal(err)
		}
		var a email.SendArgs
		if err := json.Unmarshal(raw, &a); err != nil {
			t.Fatal(err)
		}
		sent = append(sent, a)
	}
	if len(sent) != 1 {
		t.Fatalf("emails = %+v, want one", sent)
	}
	a := sent[0]
	if a.To != "bye@example.com" || a.Template != email.TemplateAccountDeletionScheduled ||
		a.Data["email"] != "bye@example.com" || a.Data["delete_after"] != d.DeleteAfter.UTC().Format(time.RFC3339) {
		t.Fatalf("email = %+v", a)
	}
}
