package recovery

// The recovery_ready email: Request schedules a ReadyArgs job at the
// request's ready_at, and the worker emails the user then, unless the
// request was cancelled, replaced or confirmed meanwhile.
//
// The email needs the raw token (its links finish or cancel recovery), and
// only its hash is stored with the request, so the job carries the token.
// It sits in the job table for the cooling-off period, exactly as the
// recovery_requested email's token does until that email is sent.

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/email"
)

// ReadyArgs is the `recovery.ready` job: email the user of request
// RequestID that it can be confirmed, with Token for the links.
type ReadyArgs struct {
	RequestID uuid.UUID `json:"request_id"`
	Token     string    `json:"token"`
}

// Kind implements river.JobArgs.
func (ReadyArgs) Kind() string { return "recovery.ready" }

// InsertOpts implements river.JobArgsWithInsertOpts. Retries cover a
// database hiccup; the email job it enqueues has its own.
func (ReadyArgs) InsertOpts() river.InsertOpts { return river.InsertOpts{MaxAttempts: 5} }

// SendReady enqueues the recovery_ready email for a, when its request is
// still pending. A request that was cancelled, replaced, confirmed or whose
// user is gone gets nothing; so does a token that does not match it.
func (s *Service) SendReady(ctx context.Context, a ReadyArgs) error {
	return s.inTx(ctx, func(ctx context.Context, tx pgx.Tx, q *db.Queries) error {
		row, err := q.GetRecoveryRequestByID(ctx, a.RequestID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("recovery: get request: %w", err)
		}
		if row.ConfirmedAt != nil || row.CancelledAt != nil {
			return nil
		}
		if subtle.ConstantTimeCompare([]byte(Hash(a.Token)), []byte(row.TokenHash)) != 1 {
			return nil
		}
		u, err := q.GetUserByID(ctx, row.UserID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("recovery: get user: %w", err)
		}
		if _, err := s.jobs.InsertTx(ctx, tx, email.SendArgs{
			To:       u.Email,
			Template: email.TemplateRecoveryReady,
			Data:     map[string]any{"token": a.Token},
		}, nil); err != nil {
			return fmt.Errorf("recovery: enqueue email: %w", err)
		}
		return nil
	})
}

// ReadyWorker works ReadyArgs.
type ReadyWorker struct {
	river.WorkerDefaults[ReadyArgs]
	svc *Service
}

// NewReadyWorker returns the recovery.ready worker. Register it with
// jobs.Register(registry, worker).
func NewReadyWorker(svc *Service) *ReadyWorker { return &ReadyWorker{svc: svc} }

// Work emails the user whose recovery became ready.
func (w *ReadyWorker) Work(ctx context.Context, job *river.Job[ReadyArgs]) error {
	return w.svc.SendReady(ctx, job.Args)
}
