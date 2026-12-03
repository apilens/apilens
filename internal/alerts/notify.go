package alerts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/email"
	idkeys "github.com/apilens/apilens/internal/identity/keys"
	"github.com/apilens/apilens/internal/incidents"
)

// Notifications run as two River jobs:
//
//   - alerts.notify, one per event transition (triggered or resolved), is
//     inserted in the transaction that records the evaluation, so it exists
//     exactly when the event changed. It fans out one alerts.deliver job per
//     channel of the rule.
//   - alerts.deliver sends to one channel and is retried on its own, so a
//     failing Slack webhook neither delays nor repeats the email. Email
//     channels enqueue one email.send job per address; Slack, Teams and
//     webhook channels are posted over HTTP.
//
// Uptime events (kind uptime, see UptimeChecker) go through the same jobs.
// They have no rule: they notify every channel of the project, and nothing
// while their environment is muted. Health check events (kind
// health_check, see HealthChecker) do the same, and notify nothing while
// their check is disabled.
//
// Job args carry ids only: channel configs (addresses, webhook URLs, signing
// secrets) are opened in the worker and never stored in the job, logged or
// put in an error.

// NotifyMaxRetries is how many times a failed notify or deliver job is
// retried (so 1+NotifyMaxRetries attempts) before it is discarded.
const NotifyMaxRetries = 5

// deliverJobTimeout bounds one delivery attempt.
const deliverJobTimeout = 30 * time.Second

// NotifyArgs is the alerts.notify job. EventID is the uptime or health check
// event; for an Incident notification (opened, resolved, reopened) it is the
// Incident, and At is when the transition happened (the evaluation's time), so
// an Incident that reopens and resolves again notifies again.
type NotifyArgs struct {
	EventID      uuid.UUID        `json:"event_id"`
	Notification NotificationKind `json:"kind"`
	At           time.Time        `json:"at,omitzero"`
}

// Kind is the job kind.
func (NotifyArgs) Kind() string { return "alerts.notify" }

// InsertOpts makes the job unique per event and kind, so a retried or
// replayed evaluation cannot notify twice.
func (NotifyArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{MaxAttempts: 1 + NotifyMaxRetries, UniqueOpts: river.UniqueOpts{ByArgs: true}}
}

// DeliverArgs is the alerts.deliver job.
type DeliverArgs struct {
	EventID      uuid.UUID        `json:"event_id"`
	ChannelID    uuid.UUID        `json:"channel_id"`
	Notification NotificationKind `json:"kind"`
	At           time.Time        `json:"at,omitzero"`
}

// Kind is the job kind.
func (DeliverArgs) Kind() string { return "alerts.deliver" }

// InsertOpts makes the job unique per event, channel and kind.
func (DeliverArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{MaxAttempts: 1 + NotifyMaxRetries, UniqueOpts: river.UniqueOpts{ByArgs: true}}
}

// DeliveryID identifies one delivery to webhook receivers
// (X-APILens-Delivery); retries keep it.
func (a DeliverArgs) DeliveryID() string {
	key := a.EventID.String() + "/" + a.ChannelID.String() + "/" + string(a.Notification)
	if !a.At.IsZero() {
		key += "/" + a.At.UTC().Format(time.RFC3339Nano)
	}
	return uuid.NewSHA1(deliveryNamespace, []byte(key)).String()
}

var deliveryNamespace = uuid.MustParse("6f1d7c39-3b0e-4f43-9a51-2d1c5b0e7a10")

// Enqueuer inserts jobs inside a transaction; *jobs.Client satisfies it.
type Enqueuer interface {
	InsertTx(ctx context.Context, tx pgx.Tx, args river.JobArgs, opts *river.InsertOpts) (*rivertype.JobInsertResult, error)
}

// NotifyStore is the control-plane subset the notification jobs read and
// write; *db.Queries satisfies it.
type NotifyStore interface {
	GetIncidentNotification(ctx context.Context, id uuid.UUID) (db.GetIncidentNotificationRow, error)
	ListIncidentAlerts(ctx context.Context, incidentID *uuid.UUID) ([]db.ListIncidentAlertsRow, error)
	ListAppNames(ctx context.Context, arg db.ListAppNamesParams) ([]db.ListAppNamesRow, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
	ListNotificationChannelsByIDs(ctx context.Context, arg db.ListNotificationChannelsByIDsParams) ([]db.NotificationChannel, error)
	GetNotificationChannel(ctx context.Context, arg db.GetNotificationChannelParams) (db.NotificationChannel, error)
	MarkAlertEventNotified(ctx context.Context, arg db.MarkAlertEventNotifiedParams) (int64, error)
	GetUptimeEventNotification(ctx context.Context, id uuid.UUID) (db.GetUptimeEventNotificationRow, error)
	GetHealthCheckEventNotification(ctx context.Context, id uuid.UUID) (db.GetHealthCheckEventNotificationRow, error)
}

// eventTarget is what the notification jobs need of an event of either
// kind.
type eventTarget struct {
	// incident is the Incident id when the notification is about one; its
	// delivery attempts are recorded on its Timeline.
	incident   *uuid.UUID
	projectID  uuid.UUID
	channelIDs []uuid.UUID
	notifiedAt *time.Time
	// muted is true for an uptime event whose environment is muted, and
	// for a health check event whose check is disabled.
	muted bool
	note  func(kind NotificationKind, uiURL string) Notification
}

// target reads what the notification is about: an Incident (unless the
// notification is a "triggered" one), else an uptime event, else a health
// check event. It returns pgx.ErrNoRows when it, or its check, is gone.
func (n *Notifier) target(ctx context.Context, id uuid.UUID, kind NotificationKind, at time.Time) (eventTarget, error) {
	if kind != NotifyTriggered {
		t, err := n.incidentTarget(ctx, id, at)
		if !errors.Is(err, pgx.ErrNoRows) || kind.IsIncident() {
			return t, err
		}
	}
	up, err := n.store.GetUptimeEventNotification(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		hc, err := n.store.GetHealthCheckEventNotification(ctx, id)
		if err != nil {
			return eventTarget{}, err
		}
		return eventTarget{
			projectID: hc.ProjectID, channelIDs: hc.ChannelIds, notifiedAt: hc.NotifiedAt, muted: !hc.Enabled,
			note: func(kind NotificationKind, uiURL string) Notification {
				return HealthCheckNotificationFromRow(kind, hc, uiURL)
			},
		}, nil
	}
	if err != nil {
		return eventTarget{}, err
	}
	return eventTarget{
		projectID: up.ProjectID, channelIDs: up.ChannelIds, notifiedAt: up.NotifiedAt, muted: up.Muted,
		note: func(kind NotificationKind, uiURL string) Notification {
			return UptimeNotificationFromRow(kind, up, uiURL)
		},
	}, nil
}

// incidentTarget reads the Incident id and the apps and Alerts a notification
// about it lists.
func (n *Notifier) incidentTarget(ctx context.Context, id uuid.UUID, at time.Time) (eventTarget, error) {
	inc, err := n.store.GetIncidentNotification(ctx, id)
	if err != nil {
		return eventTarget{}, err
	}
	apps, err := n.store.ListAppNames(ctx, db.ListAppNamesParams{ProjectID: inc.ProjectID, Ids: inc.AppIds})
	if err != nil {
		return eventTarget{}, fmt.Errorf("list apps: %w", err)
	}
	alerts, err := n.store.ListIncidentAlerts(ctx, &id)
	if err != nil {
		return eventTarget{}, fmt.Errorf("list alerts: %w", err)
	}
	return eventTarget{
		projectID: inc.ProjectID, channelIDs: inc.ChannelIds, incident: &id,
		note: func(kind NotificationKind, uiURL string) Notification {
			return IncidentNotificationFromRow(kind, inc, apps, alerts, at, uiURL)
		},
	}, nil
}

// NotifierOptions configures a Notifier.
type NotifierOptions struct {
	// PublicUIURL (identity.public_ui_url) is where incident links point.
	PublicUIURL string
	// Sealer opens channel configs; nil (no identity.key_encryption_key in
	// this process) makes every delivery fail without retrying.
	Sealer *idkeys.Sealer
	// Poster posts Slack, Teams and webhook notifications; nil is
	// NewPoster(PosterOptions{}).
	Poster *Poster
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

// Notifier works the notification jobs.
type Notifier struct {
	store  NotifyStore
	jobs   Enqueuer
	inTx   func(ctx context.Context, fn func(tx pgx.Tx, q NotifyStore) error) error
	opts   NotifierOptions
	logger *slog.Logger
	sent   *prometheus.CounterVec
}

// NewNotifier returns a Notifier over pool. reg may be nil.
func NewNotifier(pool Pool, jobs Enqueuer, opts NotifierOptions, logger *slog.Logger, reg prometheus.Registerer) *Notifier {
	n := newNotifier(db.New(pool), jobs, func(ctx context.Context, fn func(pgx.Tx, NotifyStore) error) error {
		return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return fn(tx, db.New(tx)) })
	}, opts, logger)
	if reg != nil {
		reg.MustRegister(n.sent)
	}
	return n
}

func newNotifier(store NotifyStore, jobs Enqueuer, inTx func(context.Context, func(pgx.Tx, NotifyStore) error) error,
	opts NotifierOptions, logger *slog.Logger) *Notifier {
	if opts.Poster == nil {
		opts.Poster = NewPoster(PosterOptions{})
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Notifier{
		store: store, jobs: jobs, inTx: inTx, opts: opts, logger: logger,
		sent: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "apilens_alerts_notifications_total",
			Help: "Alert notification deliveries by channel type and result (sent, failed, dropped).",
		}, []string{"channel", "result"}),
	}
}

// Notification results for apilens_alerts_notifications_total.
const (
	resultSent    = "sent"    // delivered, or handed to email.send
	resultFailed  = "failed"  // will be retried
	resultDropped = "dropped" // not retried: channel gone, bad config, permanent HTTP error
)

// FanOut enqueues one alerts.deliver job per channel of the event's rule
// (for an uptime event, of its project; none while its environment is
// muted). It returns how many it enqueued.
func (n *Notifier) FanOut(ctx context.Context, args NotifyArgs) (int, error) {
	if !args.Notification.Valid() {
		return 0, river.JobCancel(fmt.Errorf("alerts: unknown notification kind %q", args.Notification))
	}
	row, err := n.target(ctx, args.EventID, args.Notification, args.At)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil // the Incident, or the check, was deleted
	}
	if err != nil {
		return 0, fmt.Errorf("alerts: read event: %w", err)
	}
	if len(row.channelIDs) == 0 || row.muted {
		return 0, nil
	}
	count := 0
	err = n.inTx(ctx, func(tx pgx.Tx, q NotifyStore) error {
		count = 0
		chans, err := q.ListNotificationChannelsByIDs(ctx, db.ListNotificationChannelsByIDsParams{ProjectID: row.projectID, Ids: row.channelIDs})
		if err != nil {
			return fmt.Errorf("alerts: list channels: %w", err)
		}
		for _, ch := range chans {
			if _, err := n.jobs.InsertTx(ctx, tx, DeliverArgs{EventID: args.EventID, ChannelID: ch.ID, Notification: args.Notification, At: args.At}, nil); err != nil {
				return fmt.Errorf("alerts: enqueue delivery: %w", err)
			}
			count++
		}
		return nil
	})
	return count, err
}

// Deliver sends one notification to one channel. It reports false, with no
// error, when there is nothing to send any more (the event, the channel or
// its place on the rule is gone, or the uptime event's environment was
// muted since). Errors that a retry cannot fix are wrapped
// in river.JobCancel.
func (n *Notifier) Deliver(ctx context.Context, args DeliverArgs) (bool, error) {
	if !args.Notification.Valid() {
		return false, river.JobCancel(fmt.Errorf("alerts: unknown notification kind %q", args.Notification))
	}
	row, err := n.target(ctx, args.EventID, args.Notification, args.At)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("alerts: read event: %w", err)
	}
	if !slices.Contains(row.channelIDs, args.ChannelID) || row.muted {
		return false, nil // removed from the rule since the event changed, or muted
	}
	ch, err := n.store.GetNotificationChannel(ctx, db.GetNotificationChannelParams{ProjectID: row.projectID, ID: args.ChannelID})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil // deleted
	}
	if err != nil {
		return false, fmt.Errorf("alerts: read channel: %w", err)
	}
	typ := ChannelType(ch.Type)
	label := string(typ)
	if !typ.Valid() {
		label = "unknown"
	}
	cfg, err := n.channelConfig(ch)
	if err != nil {
		n.sent.WithLabelValues(label, resultDropped).Inc()
		n.recordAttempt(ctx, n.store, row, ch, args, err)
		return false, river.JobCancel(err)
	}
	note := row.note(args.Notification, n.opts.PublicUIURL)

	if typ == ChannelEmail {
		err = n.inTx(ctx, func(tx pgx.Tx, q NotifyStore) error {
			for _, to := range cfg.Email.Addresses {
				if _, err := n.jobs.InsertTx(ctx, tx, email.SendArgs{
					To: to, Template: note.EmailTemplate(), Data: note.EmailData(),
				}, nil); err != nil {
					return fmt.Errorf("alerts: enqueue email: %w", err)
				}
			}
			if err := n.recordAttempt(ctx, q, row, ch, args, nil); err != nil {
				return err
			}
			return n.markNotified(ctx, q, args, row)
		})
		if err != nil {
			n.sent.WithLabelValues(label, resultFailed).Inc()
			n.recordAttempt(ctx, n.store, row, ch, args, err)
			return false, err
		}
		n.sent.WithLabelValues(label, resultSent).Inc()
		return true, nil
	}

	if err := n.opts.Poster.Post(ctx, cfg, note, args.DeliveryID()); err != nil {
		n.recordAttempt(ctx, n.store, row, ch, args, err)
		var de *DeliveryError
		if errors.As(err, &de) && de.Permanent {
			n.sent.WithLabelValues(label, resultDropped).Inc()
			return false, river.JobCancel(err)
		}
		n.sent.WithLabelValues(label, resultFailed).Inc()
		return false, err
	}
	n.sent.WithLabelValues(label, resultSent).Inc()
	n.recordAttempt(ctx, n.store, row, ch, args, nil)
	if err := n.markNotified(ctx, n.store, args, row); err != nil {
		// Delivered: do not retry (and resend) for the bookkeeping.
		n.logger.WarnContext(ctx, "alerts: record notified_at failed", "event_id", args.EventID, "error", err)
	}
	return true, nil
}

// recordAttempt writes the delivery attempt to the Incident's Timeline, per
// channel, as sent (err nil) or failed; a notification that is not about an
// Incident records nothing. The entry carries the channel's name and type and,
// for a failure, only its failure class (a DeliveryError never quotes the
// channel's URL or secret). A recording that fails is logged, not retried.
func (n *Notifier) recordAttempt(ctx context.Context, q NotifyStore, row eventTarget, ch db.NotificationChannel, args DeliverArgs, failure error) error {
	if row.incident == nil {
		return nil
	}
	kind, payload := incidents.TimelineNotificationSent, map[string]any{}
	if failure != nil {
		kind = incidents.TimelineNotificationFailed
		var de *DeliveryError
		if errors.As(failure, &de) {
			payload["error"] = de.Error()
		} else {
			payload["error"] = "delivery failed"
		}
	}
	payload["channel_id"], payload["channel_name"], payload["channel_type"] = ch.ID, ch.Name, ch.Type
	payload["notification"] = string(args.Notification)
	b, err := json.Marshal(payload)
	if err == nil {
		_, err = q.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
			IncidentID: *row.incident, At: n.opts.Now().UTC(), Kind: string(kind), ActorKind: string(incidents.ActorSystem), Payload: b,
		})
	}
	if err != nil {
		n.logger.WarnContext(ctx, "alerts: record delivery attempt failed", "incident_id", *row.incident, "channel_id", ch.ID, "error", err)
		return fmt.Errorf("alerts: record delivery attempt: %w", err)
	}
	return nil
}

// markNotified records the event's first triggered notification.
func (n *Notifier) markNotified(ctx context.Context, q NotifyStore, args DeliverArgs, row eventTarget) error {
	if args.Notification != NotifyTriggered || row.notifiedAt != nil {
		return nil
	}
	if _, err := q.MarkAlertEventNotified(ctx, db.MarkAlertEventNotifiedParams{ID: args.EventID, NotifiedAt: n.opts.Now()}); err != nil {
		return fmt.Errorf("alerts: mark notified: %w", err)
	}
	return nil
}

// channelConfig opens and parses a channel's sealed config. Its errors
// never include config values.
func (n *Notifier) channelConfig(ch db.NotificationChannel) (ChannelConfig, error) {
	if n.opts.Sealer == nil {
		return ChannelConfig{}, errors.New("alerts: no identity.key_encryption_key in this process; cannot open channel config")
	}
	raw, err := OpenChannelConfig(n.opts.Sealer, ch.ID, ch.ConfigEnc)
	if err != nil {
		return ChannelConfig{}, fmt.Errorf("alerts: open channel config: %w", err)
	}
	return ParseChannelConfig(ChannelType(ch.Type), raw)
}

// NotifyWorker works alerts.notify jobs.
type NotifyWorker struct {
	river.WorkerDefaults[NotifyArgs]
	notifier *Notifier
}

// NewNotifyWorker returns the alerts.notify worker.
func NewNotifyWorker(n *Notifier) *NotifyWorker { return &NotifyWorker{notifier: n} }

// Work fans the event out to its rule's channels.
func (w *NotifyWorker) Work(ctx context.Context, job *river.Job[NotifyArgs]) error {
	count, err := w.notifier.FanOut(ctx, job.Args)
	if err != nil {
		w.notifier.logger.WarnContext(ctx, "alerts: notification fan-out failed",
			"job_id", job.ID, "event_id", job.Args.EventID, "kind", job.Args.Notification, "attempt", job.Attempt, "error", err)
		return err
	}
	w.notifier.logger.DebugContext(ctx, "alerts: notification fanned out",
		"job_id", job.ID, "event_id", job.Args.EventID, "kind", job.Args.Notification, "channels", count)
	return nil
}

// DeliverWorker works alerts.deliver jobs.
type DeliverWorker struct {
	river.WorkerDefaults[DeliverArgs]
	notifier *Notifier
}

// NewDeliverWorker returns the alerts.deliver worker.
func NewDeliverWorker(n *Notifier) *DeliverWorker { return &DeliverWorker{notifier: n} }

// Timeout bounds one delivery attempt.
func (*DeliverWorker) Timeout(*river.Job[DeliverArgs]) time.Duration { return deliverJobTimeout }

// Work delivers one notification. Logs carry ids and the failure class,
// never the channel's addresses, URL or secret.
func (w *DeliverWorker) Work(ctx context.Context, job *river.Job[DeliverArgs]) error {
	a := job.Args
	sent, err := w.notifier.Deliver(ctx, a)
	attrs := []any{"job_id", job.ID, "event_id", a.EventID, "channel_id", a.ChannelID, "kind", a.Notification}
	var cancel *river.JobCancelError
	switch {
	case err == nil && sent:
		w.notifier.logger.InfoContext(ctx, "alerts: notification delivered", attrs...)
	case err == nil:
		w.notifier.logger.InfoContext(ctx, "alerts: notification skipped; event or channel no longer exists", attrs...)
	case errors.As(err, &cancel):
		w.notifier.logger.ErrorContext(ctx, "alerts: notification dropped; not retrying", append(attrs, "error", err)...)
	case job.Attempt >= job.MaxAttempts:
		w.notifier.logger.ErrorContext(ctx, "alerts: notification failed; giving up", append(attrs, "attempt", job.Attempt, "error", err)...)
	default:
		w.notifier.logger.WarnContext(ctx, "alerts: notification failed; will retry", append(attrs, "attempt", job.Attempt, "error", err)...)
	}
	return err
}

var (
	_ river.Worker[NotifyArgs]  = (*NotifyWorker)(nil)
	_ river.Worker[DeliverArgs] = (*DeliverWorker)(nil)
)
