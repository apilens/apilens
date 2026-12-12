package alerts

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/incidents"
)

// DefaultDiagnosisWait is the longest an opened or resolved notification waits
// for its Diagnosis.
const DefaultDiagnosisWait = 2 * time.Minute

const (
	// diagnosisRetry is how long a fan-out that is still waiting sleeps.
	diagnosisRetry = 5 * time.Second
	// diagnosisCaptureTimeout bounds the capture a fan-out runs itself.
	diagnosisCaptureTimeout = 45 * time.Second
)

// EvidenceSource reads and captures Incident Evidence; *incidents.Capturer
// satisfies it.
type EvidenceSource interface {
	// Evidence reads a version of the Incident's Evidence; 0 is the latest.
	Evidence(ctx context.Context, id uuid.UUID, version int) (incidents.EvidenceView, error)
	// CaptureIncident captures the Incident now.
	CaptureIncident(ctx context.Context, id uuid.UUID) error
}

// diagnosisFor is the Diagnosis a notification of kind carries, and whether
// it is ready. The opened notification carries the first capture's Diagnosis,
// so a refresh that changes it later changes nothing already sent; the
// resolved one carries the frozen capture of the resolution. Other kinds
// carry none and are always ready.
func (n *Notifier) diagnosisFor(ctx context.Context, id uuid.UUID, kind NotificationKind, resolvedAt *time.Time) (*incidents.Diagnosis, bool) {
	if n.opts.Evidence == nil {
		return nil, true
	}
	switch kind {
	case NotifyOpened:
		v, err := n.opts.Evidence.Evidence(ctx, id, 1)
		if err != nil || !v.Captured {
			return nil, false
		}
		return v.Diagnosis, true
	case NotifyResolved:
		v, err := n.opts.Evidence.Evidence(ctx, id, 0)
		if err != nil || !v.Captured || !v.Frozen || resolvedAt == nil || v.CapturedAt.Before(*resolvedAt) {
			return nil, false
		}
		return v.Diagnosis, true
	}
	return nil, true
}

// awaitDiagnosis holds an opened or resolved notification until its Diagnosis
// exists: it runs the capture itself and, when that fails or is slow, asks
// the job to run again shortly. Once the wait has run out the notification
// goes without a Diagnosis.
func (n *Notifier) awaitDiagnosis(ctx context.Context, args NotifyArgs, row eventTarget) error {
	if n.opts.Evidence == nil || args.At.IsZero() || row.incident == nil {
		return nil
	}
	if _, ready := n.diagnosisFor(ctx, args.EventID, args.Notification, row.resolvedAt); ready {
		return nil
	}
	remaining := args.At.Add(n.opts.DiagnosisWait).Sub(n.opts.Now())
	if remaining <= 0 {
		return nil
	}
	capCtx, cancel := context.WithTimeout(ctx, min(remaining, diagnosisCaptureTimeout))
	err := n.opts.Evidence.CaptureIncident(capCtx, args.EventID)
	cancel()
	if err != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
		n.logger.WarnContext(ctx, "alerts: capture for notification failed", "incident_id", args.EventID, "error", err)
	}
	if _, ready := n.diagnosisFor(ctx, args.EventID, args.Notification, row.resolvedAt); ready {
		return nil
	}
	if n.opts.Now().Before(args.At.Add(n.opts.DiagnosisWait)) {
		return river.JobSnooze(min(diagnosisRetry, max(args.At.Add(n.opts.DiagnosisWait).Sub(n.opts.Now()), time.Millisecond)))
	}
	return nil
}

// withDiagnosis adds the Diagnosis to an Incident notification's details when
// the notification carries one.
func (n *Notifier) withDiagnosis(ctx context.Context, d *IncidentDetails, args DeliverArgs, row eventTarget) *IncidentDetails {
	if d == nil {
		return d
	}
	d.Diagnosis, _ = n.diagnosisFor(ctx, args.EventID, args.Notification, row.resolvedAt)
	return d
}
