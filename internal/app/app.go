// Package app is the composition root: it registers every module with the
// lifecycle manager and maps user-facing role targets onto them.
package app

import (
	"context"
	"crypto"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	authzed "github.com/authzed/authzed-go/v1"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/valkey-io/valkey-go"

	"github.com/apilens/apilens/internal/analytics/query"
	"github.com/apilens/apilens/internal/analytics/spanattr"
	"github.com/apilens/apilens/internal/controlplane/access"
	controlplaneapi "github.com/apilens/apilens/internal/controlplane/api"
	"github.com/apilens/apilens/internal/controlplane/apikeys"
	appsvc "github.com/apilens/apilens/internal/controlplane/apps"
	"github.com/apilens/apilens/internal/controlplane/auditlog"
	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/capture"
	"github.com/apilens/apilens/internal/controlplane/catalog"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/account"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/emailauth"
	"github.com/apilens/apilens/internal/controlplane/identity/emailchange"
	"github.com/apilens/apilens/internal/controlplane/identity/keys"
	"github.com/apilens/apilens/internal/controlplane/identity/oidcprovider"
	"github.com/apilens/apilens/internal/controlplane/identity/passkey"
	"github.com/apilens/apilens/internal/controlplane/identity/recovery"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	identitydb "github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/controlplane/identity/twofactor"
	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
	"github.com/apilens/apilens/internal/controlplane/notify"
	"github.com/apilens/apilens/internal/controlplane/orgs"
	"github.com/apilens/apilens/internal/controlplane/outbox"
	"github.com/apilens/apilens/internal/controlplane/privacy"
	"github.com/apilens/apilens/internal/controlplane/projects"
	"github.com/apilens/apilens/internal/controlplane/purge"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/controlplane/usercontext"
	"github.com/apilens/apilens/internal/features/alerts"
	"github.com/apilens/apilens/internal/features/github"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/features/perfissues"
	"github.com/apilens/apilens/internal/features/releases"
	"github.com/apilens/apilens/internal/features/replayscrub"
	"github.com/apilens/apilens/internal/features/replaystore"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/email"
	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/platform/modules"
	"github.com/apilens/apilens/internal/platform/otel"
	"github.com/apilens/apilens/internal/platform/pg"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
)

// Module names. Visible ones are role targets (-target=...).
const (
	TargetAll      = "all"
	TargetEdge     = "edge"
	TargetQuery    = "query"
	TargetAPI      = "api"
	TargetIdentity = "identity"

	modTelemetry  = "telemetry"
	modServer     = "server"
	modHTTP       = "http"
	modPostgres   = "postgres"
	modClickHouse = "clickhouse"
	modValkey     = "valkey"
	modCatalog    = "catalog"
	modSink       = "sink"
	modJobs       = "jobs"
	modAuthz      = "authz"
	modRelay      = "outbox-relay"
	modAlerts     = "alerts"
	modExports    = "exports"
	modPurge      = "purge"
	modSpanAttr   = "trace-attribution"
	modIssues     = "issues-upkeep"
	modImpact     = "incident-impact"
	modEvidence   = "incident-evidence"
)

// PlannedTargets are roles of the target architecture that later milestones
// implement. Asking for one fails with a clear message instead of "unknown".
var PlannedTargets = map[string]string{
	"writer":    "M3 (Kafka consumers)",
	"processor": "M3 (endpoint discovery, error grouping)",
	"saml":      "M5 (isolated SAML ACS)",
	"worker":    "M4 (alerts, integrations)",
	"mcp":       "M4 (MCP server)",
}

// App wires modules for one process.
type App struct {
	cfg      *config.Config
	logger   *slog.Logger
	registry *prometheus.Registry
	mgr      *modules.Manager

	server     *server.Server
	serverWrap func(http.Handler) http.Handler
	pool       *pgxpool.Pool
	chConn     driver.Conn
	valkey     valkey.Client
	queries    *db.Queries
	verifier   *apikeys.Verifier
	apps       *catalog.AppResolver
	privacy    *privacy.Resolver
	filters    *inboundfilters.Resolver
	sink       *pipeline.DirectSink
	// workers is filled by modules during init; jobs runs them afterwards.
	workers *jobs.Registry
	jobs    *jobs.Client
	// spicedb and authz are nil when authz.endpoint is not set.
	spicedb *authzed.Client
	authz   *authz.Client
	// signingKeys holds identity's JWT signing keys (identity role only).
	signingKeys *keys.Manager
	// sessionAuth installs authn.Middleware once, for api, query and identity.
	sessionAuth sync.Once
	// denylist refuses access tokens of revoked sessions; set by
	// useSessionAuth and written by identity on revocation.
	denylist *authn.Denylist
	// limiter is shared by api and identity; built once by rateLimiter.
	limiter *ratelimit.Limiter
	// replays is the object store of session replay payloads (ADR 0021),
	// built once by replayStore; nil when no bucket is configured.
	replays     *replaystore.S3
	replaysErr  error
	replaysOnce sync.Once
}

// replayStore returns the object store of session replay payloads, or nil
// when replay.storage.s3 names no bucket. The first call checks that the
// bucket can be reached, so a wrong endpoint or key stops the start and not
// the first recording.
func (a *App) replayStore(ctx context.Context) (*replaystore.S3, error) {
	a.replaysOnce.Do(func() { a.replays, a.replaysErr = openReplayStore(ctx, a.cfg) })
	return a.replays, a.replaysErr
}

func openReplayStore(ctx context.Context, cfg *config.Config) (*replaystore.S3, error) {
	s3 := cfg.Replay.Storage.S3
	if !s3.Configured() {
		return nil, nil
	}
	store, err := replaystore.NewS3(s3)
	if err != nil {
		return nil, err
	}
	if err := store.Check(ctx); err != nil {
		return nil, fmt.Errorf("replay.storage.s3: %w", err)
	}
	return store, nil
}

// New registers all modules.
func New(cfg *config.Config, logger *slog.Logger) *App {
	reg := prometheus.NewRegistry()
	reg.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	a := &App{cfg: cfg, logger: logger, registry: reg, mgr: modules.New(logger, cfg.Server.ShutdownTimeout), workers: jobs.NewRegistry()}

	m := a.mgr
	m.Register(modTelemetry, a.initTelemetry, modules.Invisible())
	m.Register(modServer, a.initServer, modules.Invisible(), modules.DependsOn(modTelemetry))
	// The listener starts after, and stops before, every module that
	// registers routes, so in-flight requests drain before the sink does.
	m.Register(modHTTP, a.initHTTP, modules.Invisible(), modules.DependsOn(modServer), modules.After(TargetEdge, TargetQuery, TargetAPI, TargetIdentity))
	m.Always(modHTTP)

	m.Register(modPostgres, a.initPostgres, modules.Invisible(), modules.DependsOn(modServer))
	m.Register(modClickHouse, a.initClickHouse, modules.Invisible(), modules.DependsOn(modServer))
	m.Register(modValkey, a.initValkey, modules.Invisible(), modules.DependsOn(modServer))
	m.Register(modCatalog, a.initCatalog, modules.Invisible(), modules.DependsOn(modPostgres, modValkey))
	m.Register(modSink, a.initSink, modules.Invisible(), modules.DependsOn(modClickHouse))
	// River client; its worker loop starts once every module has registered
	// workers and stops (draining in-flight jobs) after the HTTP listener.
	m.Register(modJobs, a.initJobs, modules.Invisible(), modules.DependsOn(modPostgres))
	m.Register(modAuthz, a.initAuthz, modules.Invisible(), modules.DependsOn(modServer, modValkey))
	// The outbox relay syncs Postgres to SpiceDB: a periodic job plus a
	// NOTIFY listener for low latency. The hourly reconciler job repairs
	// drift between the two.
	m.Register(modRelay, a.initRelay, modules.Invisible(), modules.DependsOn(modPostgres, modJobs, modAuthz))

	m.Register(TargetEdge, a.initEdge, modules.DependsOn(modServer, modValkey, modCatalog, modSink))
	// query is the first slice of the M3 read path (fixed queries; user
	// sessions authorized by SpiceDB, or read keys).
	m.Register(TargetQuery, a.initQuery, modules.DependsOn(modServer, modPostgres, modClickHouse, modCatalog, modAuthz, modJobs))
	m.Register(TargetAPI, a.initAPI, modules.DependsOn(modServer, modPostgres, modValkey, modAuthz, modJobs))
	// identity runs the M2 job workers (email, outbox relay, authz
	// reconciler); the M4 worker role will too.
	m.Register(TargetIdentity, a.initIdentity, modules.DependsOn(modServer, modPostgres, modValkey, modJobs, modRelay))
	// Alert rule evaluation is a periodic job over ClickHouse. Until the M4
	// worker role exists it runs only in the all-in-one process, the one
	// role that has both ClickHouse and the job workers.
	m.Register(modAlerts, a.initAlerts, modules.Invisible(), modules.DependsOn(modPostgres, modClickHouse, modCatalog, modJobs))
	// Request log exports are River jobs over ClickHouse on their own queue;
	// like alerts they are worked by the all-in-one process until the M4
	// worker role exists. query only enqueues them and serves the files.
	m.Register(modExports, a.initExports, modules.Invisible(), modules.DependsOn(modPostgres, modClickHouse, modJobs))
	// The project purge job removes deleted projects' data from Postgres,
	// ClickHouse, Valkey, the export store and (through the outbox)
	// SpiceDB; like exports it runs in the all-in-one process until the M4
	// worker role exists.
	m.Register(modPurge, a.initPurge, modules.Invisible(), modules.DependsOn(modPostgres, modClickHouse, modValkey, modJobs))
	// Attributing OpenTelemetry spans to their requests (ADR 0012) is a
	// periodic job over ClickHouse; like purge it runs in the all-in-one
	// process until the M4 worker role exists.
	m.Register(modSpanAttr, a.initSpanAttribution, modules.Invisible(), modules.DependsOn(modPostgres, modClickHouse, modJobs))
	// Issues are kept fresh from the error rollups every minute, also in the
	// all-in-one process until the M4 worker role exists.
	m.Register(modIssues, a.initIssues, modules.Invisible(), modules.DependsOn(modPostgres, modClickHouse, modJobs))
	m.Register(modImpact, a.initIncidentImpact, modules.Invisible(), modules.DependsOn(modPostgres, modClickHouse, modJobs))
	m.Register(modEvidence, a.initIncidentEvidence, modules.Invisible(), modules.DependsOn(modPostgres, modClickHouse, modJobs))
	m.Register(TargetAll, func(context.Context) (modules.Service, error) { return nil, nil },
		modules.DependsOn(TargetEdge, TargetQuery, TargetAPI, TargetIdentity, modAlerts, modExports, modPurge, modSpanAttr, modIssues, modImpact, modEvidence))
	return a
}

// Targets lists implemented role targets.
func (a *App) Targets() []string { return a.mgr.Targets() }

// Run starts the configured targets and blocks until ctx is cancelled or a
// module fails.
func (a *App) Run(ctx context.Context) error {
	for _, t := range a.cfg.Target {
		if when, planned := PlannedTargets[t]; planned {
			return fmt.Errorf("role %q is part of the v2 architecture but not implemented yet (planned for %s); available now: %s",
				t, when, strings.Join(a.Targets(), ", "))
		}
	}
	a.warnEmail()
	a.warnDevEmailCode()
	return a.mgr.Run(ctx, a.cfg.Target)
}

// emailTargets are the roles that send transactional email.
var emailTargets = []string{TargetAll, TargetAPI, TargetIdentity}

// warnEmail flags, once at startup, that a role which sends email is running
// with the log provider: messages are logged, not delivered.
func (a *App) warnEmail() {
	if !a.cfg.Email.LogOnly() || !slices.ContainsFunc(a.cfg.Target, func(t string) bool { return slices.Contains(emailTargets, t) }) {
		return
	}
	a.logger.Warn("email provider is log: sign-in codes and invitations are written to the log, not delivered; set APILENS_EMAIL__PROVIDER=smtp (with APILENS_EMAIL__HOST and APILENS_EMAIL__FROM) to send them")
}

// warnDevEmailCode flags, once at startup, that the identity role issues the
// fixed dev sign-in code (identity.dev_email_code) instead of random ones.
// The code itself is never logged.
func (a *App) warnDevEmailCode() {
	if a.cfg.Identity.DevEmailCode == "" || !a.cfg.IdentityEnabled() {
		return
	}
	a.logger.Warn("DEV ONLY: fixed dev sign-in code is enabled (identity.dev_email_code); every sign-in email carries the same code instead of a random one. Never enable this in production",
		"public_ui_url", a.cfg.Identity.PublicUIURL)
}

func (a *App) initTelemetry(ctx context.Context) (modules.Service, error) {
	shutdown, wrap, err := otel.Setup(ctx, a.cfg.OTel)
	if err != nil {
		return nil, err
	}
	a.serverWrap = wrap
	return modules.ServiceFunc(func(ctx context.Context) error {
		<-ctx.Done()
		return shutdown(context.WithoutCancel(ctx))
	}), nil
}

func (a *App) initServer(context.Context) (modules.Service, error) {
	a.server = server.New(a.cfg.Server, a.logger, a.registry)
	if a.serverWrap != nil {
		a.server.SetWrapper(a.serverWrap)
	}
	server.RegisterMeta(a.server.API(), slices.Clone(a.cfg.Target))
	return nil, nil
}

func (a *App) initHTTP(context.Context) (modules.Service, error) {
	return a.server, nil
}

func (a *App) initPostgres(ctx context.Context) (modules.Service, error) {
	pool, err := pg.Connect(ctx, a.cfg.Postgres, "apilens")
	if err != nil {
		return nil, err
	}
	a.pool = pool
	a.server.AddReadinessCheck("postgres", func(ctx context.Context) error { return pool.Ping(ctx) })
	return closer(func() { pool.Close() }), nil
}

func (a *App) initClickHouse(ctx context.Context) (modules.Service, error) {
	conn, err := ch.Connect(ctx, a.cfg.ClickHouse)
	if err != nil {
		return nil, err
	}
	a.chConn = conn
	a.server.AddReadinessCheck("clickhouse", conn.Ping)
	return closer(func() { _ = conn.Close() }), nil
}

func (a *App) initValkey(ctx context.Context) (modules.Service, error) {
	if !a.cfg.Valkey.Enabled() {
		a.logger.Warn("valkey disabled: api key revocations propagate via cache TTL only, and revoked sessions' access tokens stay valid until they expire")
		return nil, nil
	}
	client, err := cache.Connect(ctx, a.cfg.Valkey)
	if err != nil {
		return nil, err
	}
	a.valkey = client
	a.server.AddReadinessCheck("valkey", func(ctx context.Context) error { return cache.Ping(ctx, client) })
	return closer(client.Close), nil
}

func (a *App) initCatalog(context.Context) (modules.Service, error) {
	a.queries = db.New(a.pool)
	a.verifier = apikeys.NewVerifier(a.queries, apikeys.Options{
		Size: a.cfg.Ingest.KeyCacheSize, TTL: a.cfg.Ingest.KeyCacheTTL, NegativeTTL: a.cfg.Ingest.KeyNegativeTTL,
	}, a.logger, a.registry)
	// Apps come from the SDK: the resolver creates the apps SDKs name,
	// through the same code path as a project's default app.
	a.apps = catalog.NewAppResolver(a.queries, a.cfg.Ingest.AppCacheTTL).WithProvisioner(appsvc.NewProvisioner(
		a.pool, audit.New(a.pool), appsvc.Limits{MaxApps: a.cfg.Ingest.MaxAppsPerProject, MaxNewPerHour: a.cfg.Ingest.MaxNewAppsPerHour},
	))
	a.privacy = privacy.NewResolver(a.queries, a.cfg.Ingest.AppCacheTTL)
	a.filters = inboundfilters.NewResolver(a.queries, a.cfg.Ingest.AppCacheTTL)
	if a.valkey == nil {
		return nil, nil
	}
	client, verifier := a.valkey, a.verifier
	return modules.ServiceFunc(func(ctx context.Context) error {
		cache.Subscribe(ctx, client, a.logger, apikeys.InvalidateChannel, verifier.Invalidate)
		return nil
	}), nil
}

func (a *App) initSink(context.Context) (modules.Service, error) {
	a.sink = pipeline.NewDirectSink(a.cfg.Sink, pipeline.ClickHouseInserters(a.chConn), a.logger, pipeline.NewMetrics(a.registry))
	if a.cfg.Sink.SpoolMaxBytes > 0 {
		dir := a.cfg.Sink.SpoolDir
		if dir == "" {
			dir = filepath.Join(os.TempDir(), "apilens-spool")
		}
		spool, err := pipeline.OpenSpool(dir, a.cfg.Sink.SpoolMaxBytes)
		if err != nil {
			return nil, err
		}
		if err := a.sink.WithSpool(spool); err != nil {
			return nil, err
		}
		a.logger.Info("sink spool ready", "dir", dir, "max_bytes", a.cfg.Sink.SpoolMaxBytes, "spooled_bytes", spool.Bytes())
	}
	return a.sink, nil
}

func (a *App) initJobs(context.Context) (modules.Service, error) {
	client, err := jobs.New(a.pool, a.cfg.Jobs, a.workers, a.cfg.Server.ShutdownTimeout, a.logger, a.registry)
	if err != nil {
		return nil, err
	}
	a.jobs = client
	return client, nil
}

func (a *App) initAuthz(context.Context) (modules.Service, error) {
	if !a.cfg.Authz.Enabled() {
		a.logger.Warn("authz disabled (authz.endpoint is not set): permission checks deny and the outbox is not relayed to SpiceDB")
		return nil, nil
	}
	client, err := spicedb.Connect(a.cfg.Authz)
	if err != nil {
		return nil, err
	}
	var tokens authz.TokenStore
	if a.valkey != nil {
		tokens = authz.NewValkeyTokens(a.valkey)
	}
	a.spicedb = client
	a.authz = authz.New(client, tokens, authz.Options{CacheTTL: a.cfg.Authz.CacheTTL}, a.logger, a.registry)
	return closer(func() { _ = client.Close() }), nil
}

// initRelay registers the outbox relay and authz reconcile jobs and runs the
// relay's NOTIFY listener.
func (a *App) initRelay(context.Context) (modules.Service, error) {
	if a.spicedb == nil {
		return nil, nil
	}
	relay := outbox.NewRelay(a.pool, a.spicedb, a.authz, outbox.RelayOptions{}, a.logger, a.registry)
	jobs.Register(a.workers, outbox.NewRelayWorker(relay))
	a.workers.Periodic(outbox.RelayInterval, outbox.RelayArgs{})
	reconciler := outbox.NewReconciler(a.pool, a.spicedb, a.authz, outbox.ReconcileOptions{}, a.logger, a.registry)
	jobs.Register(a.workers, outbox.NewReconcileWorker(reconciler))
	a.workers.Periodic(outbox.ReconcileInterval, outbox.ReconcileArgs{})
	if !a.cfg.Jobs.Enabled {
		return nil, nil
	}
	return modules.ServiceFunc(relay.Listen), nil
}

// initAlerts registers the periodic alert rule evaluation, heartbeat
// uptime and HTTP health check jobs and the notification jobs they enqueue
// (email, Slack, Teams, webhook).
func (a *App) initAlerts(context.Context) (modules.Service, error) {
	// Channel configs are sealed with the identity key-encryption key;
	// without one in this process deliveries are dropped.
	var sealer *keys.Sealer
	if a.cfg.Identity.KeyEncryptionKey != "" {
		kek, err := a.cfg.Identity.KEK()
		if err != nil {
			return nil, err
		}
		if sealer, err = keys.NewSealer(kek); err != nil {
			return nil, err
		}
	}
	notifier := alerts.NewNotifier(a.pool, a.jobs, alerts.NotifierOptions{
		PublicUIURL: a.cfg.Identity.PublicUIURL, Sealer: sealer,
		Poster: alerts.NewPoster(alerts.PosterOptions{AllowPrivateNetworks: a.cfg.Alerts.WebhooksAllowPrivate}),
	}, a.logger, a.registry)
	jobs.Register(a.workers, alerts.NewNotifyWorker(notifier))
	jobs.Register(a.workers, alerts.NewDeliverWorker(notifier))
	evaluator := alerts.NewEvaluator(a.chConn, a.pool, a.logger, a.registry).WithNotifications(a.jobs)
	if a.cfg.Sections.Detectors {
		evaluator = evaluator.WithDetectors()
	}
	var ingestHealth alerts.IngestHealth
	if a.valkey != nil {
		ingestHealth = ingest.NewValkeyStats(a.valkey)
		evaluator = evaluator.WithIngestHealth(ingestHealth)
	}
	jobs.Register(a.workers, alerts.NewEvaluateWorker(evaluator, a.logger))
	a.workers.Periodic(alerts.EvaluateInterval, alerts.EvaluateArgs{})
	uptime := alerts.NewUptimeChecker(a.pool, a.logger, a.registry).WithNotifications(a.jobs).WithIngestHealth(ingestHealth)
	jobs.Register(a.workers, alerts.NewUptimeWorker(uptime, a.logger))
	a.workers.Periodic(alerts.UptimeInterval, alerts.UptimeArgs{})
	prober := alerts.NewProber(alerts.ProberOptions{AllowPrivateNetworks: a.cfg.Alerts.HealthChecksAllowPrivate})
	health := alerts.NewHealthChecker(a.pool, prober, a.logger, a.registry).WithPrivacy(a.privacy).WithNotifications(a.jobs)
	jobs.Register(a.workers, alerts.NewHealthChecksWorker(health, a.logger))
	a.workers.Periodic(alerts.HealthCheckInterval, alerts.HealthChecksArgs{})
	return nil, nil
}

// initExports registers the request log export jobs on their own queue.
func (a *App) initExports(context.Context) (modules.Service, error) {
	store, err := query.NewLocalExportStore(a.cfg.Exports.Dir)
	if err != nil {
		return nil, err
	}
	a.workers.Queue(query.ExportQueue, query.ExportQueueWorkers)
	jobs.Register(a.workers, query.NewExportWorker(a.chConn, a.pool, store, a.logger).WithLimits(a.cfg.Exports))
	jobs.Register(a.workers, query.NewExportCleanupWorker(a.pool, store, a.logger))
	a.workers.Periodic(query.ExportCleanupInterval, query.ExportCleanupArgs{})
	return nil, nil
}

// initPurge registers the hourly job that purges deleted projects once their
// grace period has passed (#796).
func (a *App) initPurge(ctx context.Context) (modules.Service, error) {
	store, err := query.NewLocalExportStore(a.cfg.Exports.Dir)
	if err != nil {
		return nil, err
	}
	replays, err := a.replayStore(ctx)
	if err != nil {
		return nil, err
	}
	var objects purge.ReplayObjects
	if replays != nil {
		objects = replays
		// ClickHouse drops old segment rows by TTL; this drops their objects.
		jobs.Register(a.workers, replaystore.NewSweepWorker(replays, a.cfg.Retention.RumReplays, a.logger))
		a.workers.Periodic(replaystore.SweepInterval, replaystore.SweepArgs{})
	}
	purger := newPurger(a.pool, a.chConn, a.valkey, store, objects, a.cfg, a.logger)
	jobs.Register(a.workers, purge.NewWorker(purger, a.logger))
	a.workers.Periodic(purge.Interval, purge.Args{})
	return nil, nil
}

// initIssues registers the minute job that keeps Issues and their counts
// fresh from the ClickHouse error rollups.
func (a *App) initIssues(context.Context) (modules.Service, error) {
	// The GitHub connection (ADR 0026) is optional: with a GitHub App
	// configured, suspect commits blame the frame's line and releases CI
	// sent no commits for get them from GitHub's compare.
	gh, err := github.New(a.cfg.Integrations.GitHubApp, nil)
	if err != nil {
		return nil, err
	}
	opts := issues.Options{}
	if gh != nil {
		opts.Blamer = github.NewBlamer(gh, a.pool)
		jobs.Register(a.workers, github.NewFetchWorker(github.NewFetcher(gh, a.pool, a.logger)))
		a.workers.Periodic(github.FetchInterval, github.FetchArgs{})
	}
	jobs.Register(a.workers, issues.NewWorker(issues.New(a.pool, a.chConn, a.logger, opts)))
	a.workers.Periodic(issues.Interval, issues.Args{})
	// Performance findings in stored traces feed the same Issues (ADR 0018).
	jobs.Register(a.workers, perfissues.NewWorker(perfissues.New(a.pool, a.chConn, a.logger, perfissues.NewMetrics(a.registry))))
	a.workers.Periodic(perfissues.Interval, perfissues.Args{})
	// Release adoption (ADR 0026) reads the same ClickHouse rollups every
	// minute: low adoption, adopted or replaced per release environment.
	jobs.Register(a.workers, releases.NewAdoptionWorker(releases.NewAdoption(a.pool, a.chConn, a.logger)))
	a.workers.Periodic(releases.AdoptionInterval, releases.AdoptionArgs{})
	// The release check judges each due release environment against the
	// previous release; with the Detectors on, a faulty one raises the
	// release check's Alert, which opens or joins an Incident and is
	// announced through the notification channels like any other.
	var raiser releases.IncidentRaiser
	if a.cfg.Sections.Detectors {
		raiser = alerts.NewReleaseIncidents(a.jobs)
	}
	jobs.Register(a.workers, releases.NewHealthWorker(releases.NewHealth(a.pool, a.chConn, raiser, a.logger, releases.HealthOptions{})))
	a.workers.Periodic(releases.HealthInterval, releases.HealthArgs{})
	jobs.Register(a.workers, releases.NewHealthRetentionWorker(a.pool, a.logger))
	a.workers.Periodic(releases.HealthRetentionInterval, releases.HealthRetentionArgs{})
	return nil, nil
}

// initIncidentImpact registers the minute job that keeps the Impact summary of
// every Incident fresh from the raw requests.
func (a *App) initIncidentImpact(context.Context) (modules.Service, error) {
	refresher := incidents.NewRefresher(a.pool, incidents.NewReader(a.chConn), a.logger, incidents.RefreshOptions{OnSeverityRaised: alerts.NotifySeverityRaisedIn(a.jobs)})
	jobs.Register(a.workers, incidents.NewImpactWorker(refresher))
	a.workers.Periodic(incidents.RefreshInterval, incidents.ImpactArgs{})
	return nil, nil
}

// initIncidentEvidence registers the minute job that captures the Evidence of
// open and just-resolved Incidents, and the daily job that deletes Evidence
// past its retention.
func (a *App) initIncidentEvidence(context.Context) (modules.Service, error) {
	capturer := incidents.NewCapturer(a.pool, incidents.NewReader(a.chConn), a.logger, incidents.CaptureOptions{})
	jobs.Register(a.workers, incidents.NewEvidenceWorker(capturer))
	a.workers.Periodic(incidents.EvidenceInterval, incidents.EvidenceArgs{})
	jobs.Register(a.workers, incidents.NewEvidenceRetentionWorker(a.pool, a.logger))
	a.workers.Periodic(incidents.EvidenceRetentionInterval, incidents.EvidenceRetentionArgs{})
	return nil, nil
}

// initSpanAttribution registers the 60 s job that attributes spans that
// arrived without a request to the request they belong to.
func (a *App) initSpanAttribution(context.Context) (modules.Service, error) {
	jobs.Register(a.workers, spanattr.NewWorker(spanattr.New(a.chConn, a.pool, a.logger, spanattr.NewMetrics(a.registry)), a.logger))
	a.workers.Periodic(spanattr.Interval, spanattr.Args{})
	return nil, nil
}

// newPurger builds the project purger over the given stores (valkey may be
// nil).
func newPurger(pool *pgxpool.Pool, conn driver.Conn, vk valkey.Client, files purge.FileRemover, replays purge.ReplayObjects, cfg *config.Config, logger *slog.Logger) *purge.Purger {
	return purge.New(pool, conn, purge.Options{
		Valkey: vk, Files: files, Replays: replays, Audit: audit.New(pool), OrgGrace: cfg.Project.DeletionGrace,
	}, logger)
}

func (a *App) initEdge(ctx context.Context) (modules.Service, error) {
	edge := ingest.New(a.verifier, a.apps, a.sink, a.cfg.Ingest, a.logger, a.registry).WithPrivacy(a.privacy).WithInboundFilters(a.filters).WithMetadata(a.queries).
		WithCapture(capture.NewResolver(a.queries, a.cfg.Ingest.AppCacheTTL))
	// The per-IP limits see the client behind identity.rate_limits.trusted_proxies.
	limiter, err := a.rateLimiter()
	if err != nil {
		return nil, err
	}
	edge.WithClientIP(limiter.RequestIP)
	// Config validation guarantees Valkey when a project quota is set.
	// Per-key rate limits (api_keys.rate_limit_per_minute) share the same
	// buckets, so the quota is installed whenever Valkey is; without Valkey
	// they are not enforced.
	if a.valkey != nil {
		edge.WithQuota(ingest.NewValkeyQuota(a.valkey, a.cfg.Ingest.Quota))
	}
	// Without Valkey heartbeats are neither rate-limited nor mirrored to
	// the last-seen key; Postgres stays the source of truth.
	var heartbeats ingest.HeartbeatCache
	if a.valkey != nil {
		heartbeats = ingest.NewValkeyHeartbeats(a.valkey)
	}
	edge.WithHeartbeat(a.queries, heartbeats)
	if sc := a.cfg.Replay.Scrub; sc.Enabled {
		scrubber, err := replayscrub.New(sc.PatternList())
		if err != nil {
			return nil, fmt.Errorf("replay.scrub.patterns: %w", err)
		}
		edge.WithReplayScrubber(scrubber)
	}
	// New replay payloads go to the object store only while it is the
	// chosen backend; a bucket kept for reading is not written to.
	if a.cfg.Replay.Storage.ObjectStore() {
		replays, err := a.replayStore(ctx)
		if err != nil {
			return nil, err
		}
		edge.WithReplayStore(replays)
	}
	edge.WithKeyApps(a.queries)
	// Environments come from the SDK as well: unknown names are registered
	// (bounded per project) and last seen moves forward, off the request
	// path.
	edge.WithEnvironments(catalog.NewEnvironmentRegistry(a.queries,
		projects.NewEnvironmentProvisioner(a.pool, audit.New(a.pool)), a.cfg.Ingest.AppCacheTTL, a.logger, a.registry))
	// Releases come from the data too (ADR 0026): the first record naming
	// a version creates it, off the request path; CI adds commits through
	// POST /v1/releases.
	edge.WithReleases(releases.NewRegistry(a.queries, a.logger, a.registry), releases.NewStore(a.pool))
	// Without Valkey the per-app health counters are not kept; Prometheus
	// still has the totals.
	if a.valkey != nil {
		stats := ingest.NewValkeyStats(a.valkey)
		edge.WithStats(stats).WithAppRejections(stats)
		// Spike protection reads those counters, so it needs Valkey too.
		if a.cfg.Ingest.Spike.Enabled {
			edge.WithSpikes(ingest.NewValkeySpikes(a.valkey, a.cfg.Ingest.Spike))
		}
		// Batch keys (Idempotency-Key) need a store shared by every edge
		// replica; without Valkey they are ignored.
		edge.WithIdempotency(ingest.NewValkeyIdempotency(a.valkey))
	}
	// Outcomes go to ClickHouse through the sink, with or without Valkey.
	outcomes := ingest.NewOutcomes(a.sink, a.logger)
	edge.WithOutcomes(outcomes)
	edge.Register(a.server.Mux())
	ingest.RegisterOpenAPI(a.server.API())
	return outcomes, nil
}

func (a *App) initQuery(ctx context.Context) (modules.Service, error) {
	api := a.server.API()
	a.useSessionAuth()
	// Session callers name the project with ?project= (or in the path) and
	// need project.view. With authz disabled session reads fail closed; read
	// keys still work on the ?project= operations.
	guard := a.guard()
	api.UseMiddleware(query.AuthMiddleware(api, a.verifier, guard))
	svc := query.NewService(a.chConn, a.queries).WithQuota(a.cfg.Ingest.Quota).WithReadLimits(a.cfg.Query).WithExportLimits(a.cfg.Exports)
	if replays, err := a.replayStore(ctx); err != nil {
		return nil, err
	} else if replays != nil {
		svc.WithReplayStore(replays)
	}
	if a.valkey != nil {
		stats := ingest.NewValkeyStats(a.valkey)
		svc.WithIngestStats(stats).WithIngestHealth(stats)
	}
	store, err := query.NewLocalExportStore(a.cfg.Exports.Dir)
	if err != nil {
		return nil, err
	}
	svc.WithExports(a.pool, a.jobs, store)
	// Notification channel configs are sealed with the identity
	// key-encryption key; without one in this process channel writes and
	// test notifications answer 503.
	var sealer *keys.Sealer
	if a.cfg.Identity.KeyEncryptionKey != "" {
		kek, err := a.cfg.Identity.KEK()
		if err != nil {
			return nil, err
		}
		if sealer, err = keys.NewSealer(kek); err != nil {
			return nil, err
		}
	}
	svc.WithAlerts(a.pool, sealer, query.NewTestSender(a.pool, a.jobs, alerts.NewPoster(alerts.PosterOptions{AllowPrivateNetworks: a.cfg.Alerts.WebhooksAllowPrivate}), a.cfg.Identity.PublicUIURL)).WithIncidentNotifications(elsewhereJobs{a.jobs})
	svc.WithHealthCheckPrivateNetworks(a.cfg.Alerts.HealthChecksAllowPrivate)
	svc.WithAudit(a.pool, audit.New(a.pool))
	svc.WithIssues(a.pool)
	svc.WithReleases(a.pool)
	gh, err := github.New(a.cfg.Integrations.GitHubApp, nil)
	if err != nil {
		return nil, err
	}
	svc.WithGitHub(gh, a.pool, a.cfg.Identity.PublicUIURL)
	query.Register(api, svc, guard)
	return nil, nil
}

func (a *App) initAPI(context.Context) (modules.Service, error) {
	a.useSessionAuth()
	if !a.cfg.IdentityEnabled() {
		// With identity in this process, initIdentity installs it.
		a.server.Use(audit.Middleware)
	}
	limiter, err := a.rateLimiter()
	if err != nil {
		return nil, err
	}
	orgService := orgs.New(a.pool, audit.New(a.pool)).WithRestoreWindow(a.cfg.Project.DeletionGrace).WithJobs(a.jobs)
	// SSO client secrets are sealed with the identity key-encryption key;
	// without one in this process saving a connection answers
	// internal_error.
	var sealer *keys.Sealer
	if a.cfg.Identity.KeyEncryptionKey != "" {
		kek, err := a.cfg.Identity.KEK()
		if err != nil {
			return nil, err
		}
		if sealer, err = keys.NewSealer(kek); err != nil {
			return nil, err
		}
	}
	appService := appsvc.NewService(a.pool, audit.New(a.pool)).OnChange(func(projectID uuid.UUID) {
		// This process sees the change at once; other edges within the app
		// cache TTL.
		if a.apps != nil {
			a.apps.Forget(projectID)
		}
	})
	var appRejections controlplaneapi.AppRejectionReader
	filterService := inboundfilters.NewService(a.pool).WithAudit(audit.New(a.pool)).OnSave(func(projectID uuid.UUID) {
		// This process sees the change at once; other edges within the app
		// cache TTL.
		if a.filters != nil {
			a.filters.Forget(projectID)
		}
	})
	if a.valkey != nil {
		appRejections = ingest.NewValkeyStats(a.valkey)
		filterService.WithCounter(ingest.NewValkeyStats(a.valkey), a.logger)
	}
	projectService := projects.New(a.pool).WithAudit(audit.New(a.pool)).WithAnyRepositoryHost(a.cfg.Integrations.AllowAnyRepositoryHost).WithDataRetention(time.Duration(a.cfg.Retention.Longest())*24*time.Hour).WithDeletion(a.cfg.Project.DeletionGrace, a.invalidateAPIKey, a.logger).WithNotifier(notify.New(a.jobs))
	controlplaneapi.Register(a.server.API(), controlplaneapi.Deps{
		Orgs:           orgService,
		Members:        orgService,
		Apps:           appService,
		AppRejections:  appRejections,
		Access:         access.New(a.pool).WithAudit(audit.New(a.pool)).WithMaxDirectMembers(a.cfg.Access.MaxDirectMembersPerProject).WithNotifier(notify.New(a.jobs)),
		Audit:          auditlog.New(a.pool, a.checker()),
		Projects:       projectService,
		APIKeys:        apikeys.NewService(a.pool, audit.New(a.pool), a.invalidateAPIKey, a.logger).WithMaxKeys(a.cfg.Ingest.MaxKeysPerProject).WithNotifier(notify.New(a.jobs)),
		Privacy:        privacy.NewService(a.pool).WithAudit(audit.New(a.pool)),
		InboundFilters: filterService,

		IngestQuotas:        projectService,
		IngestQuotaSettings: controlplaneapi.IngestQuotaSettingsFrom(a.cfg),

		Capture: capture.NewService(a.pool, audit.New(a.pool)).WithLimit(int(a.cfg.Ingest.MaxPayloadBytesLimit)),
		Context: usercontext.New(a.pool, a.checker()),
		Guard:   a.guard(),
		Roles:   a.checker(),
		Limiter: limiter,
		Limits:  a.cfg.Identity.RateLimits,
		Logger:  a.logger,

		SensitiveActionMaxAge: a.cfg.Identity.SensitiveActionMaxAge,
		AuditRetentionDays:    a.cfg.Audit.Retention,
		Sections:              a.cfg.Sections,

		// Invitation emails are enqueued here and sent by the role that
		// runs the email worker (identity).
		Invitations: orgs.NewInvitations(a.pool, audit.New(a.pool), a.jobs).WithMaxProjectMembers(a.cfg.Access.MaxDirectMembersPerProject),

		SSO:    orgs.NewSSOConnections(a.pool, audit.New(a.pool), sealer, a.cfg.Identity.LocalUI()),
		Issuer: a.cfg.Identity.Issuer,
	})
	return nil, nil
}

// invalidateAPIKey drops a revoked key hash from this process's verifier and,
// through Valkey pub/sub, from every other process's (the edge and query
// roles subscribe in initCatalog). Without Valkey a revocation reaches other
// processes when their key cache TTL expires.
func (a *App) invalidateAPIKey(ctx context.Context, hash string) error {
	if a.verifier != nil {
		a.verifier.Invalidate(hash)
	}
	if a.valkey == nil {
		return nil
	}
	return cache.Publish(ctx, a.valkey, apikeys.InvalidateChannel, hash)
}

// checker returns the authz client permission checks go through. With authz
// disabled it is a client whose every check denies with authz_unavailable.
func (a *App) checker() *authz.Client {
	if a.authz == nil {
		return authz.New(nil, nil, authz.Options{}, a.logger, nil)
	}
	return a.authz
}

// guard returns the authz.Guard operations use to authorize requests on an
// organization or project named in their path.
func (a *App) guard() *authz.Guard {
	return authz.NewGuard(a.checker(), authz.NewPGResolver(a.pool), authz.GuardOptions{}, a.logger)
}

func (a *App) initIdentity(ctx context.Context) (modules.Service, error) {
	signingKeys, err := newKeyManager(a.pool, a.cfg, a.logger)
	if err != nil {
		return nil, err
	}
	// A fresh database gets its first signing key here.
	if _, _, err := signingKeys.Ensure(ctx); err != nil {
		return nil, fmt.Errorf("identity: signing keys: %w", err)
	}
	a.signingKeys = signingKeys
	if err := a.registerEmailWorker(); err != nil {
		return nil, err
	}
	a.server.Use(identity.Middleware(a.cfg.Identity))
	a.server.Use(audit.Middleware)
	// /api/v1/users/me and /api/v1/users/me/sessions need a user session;
	// install it before any identity route is registered.
	a.useSessionAuth()
	identity.Register(a.server.API())
	identity.RegisterJWKS(a.server.Mux(), signingKeys, a.logger)
	identity.RegisterProviders(a.server.API(), a.cfg.Identity, identitydb.New(a.pool))
	limiter, err := a.rateLimiter()
	if err != nil {
		return nil, err
	}
	issuer, err := token.New(signingKeys, token.Options{Issuer: a.cfg.Identity.Issuer, TTL: a.cfg.Identity.AccessTokenTTL})
	if err != nil {
		return nil, err
	}
	sessions, err := session.New(a.pool, issuer, session.Options{
		RefreshTTL:      a.cfg.Identity.RefreshTokenTTL,
		RefreshTTLShort: a.cfg.Identity.RefreshTokenTTLShort,
		Jobs:            a.jobs,
		AccessTTL:       a.cfg.Identity.AccessTokenTTL,
		Denylist:        a.denylist,
		TwoFactor:       twofactor.NewPolicy(a.pool),
	}, a.logger)
	if err != nil {
		return nil, err
	}
	handoff := identity.NewValkeyHandoffStore(a.valkey)
	ssoEnforcement := identity.NewSSOEnforcement(identitydb.New(a.pool), a.cfg.Identity.Issuer)
	identity.NewSessions(a.cfg.Identity, sessions, limiter, a.logger).WithSSOEnforcement(ssoEnforcement).Register(a.server.API())
	identity.NewHandoff(a.cfg.Identity, handoff, limiter, a.logger).WithSSOEnforcement(ssoEnforcement, sessions).Register(a.server.API())
	emailStart := identity.NewEmailStart(a.cfg.Identity, identity.EmailStartDeps{
		Tokens: emailauth.New(emailauth.NewStore(a.pool), emailauth.Options{FixedCode: a.cfg.Identity.DevEmailCode}),
		Users:  identitydb.New(a.pool),
		Jobs:   a.jobs,
		Audit:  audit.New(a.pool),
		SSO:    ssoEnforcement,
	}, limiter, a.logger)
	emailStart.Register(a.server.API())
	identity.NewSSOLookup(a.cfg.Identity, identitydb.New(a.pool), limiter, a.logger).Register(a.server.API())
	controlplaneapi.NewUnsubscribes(alerts.NewUnsubscribes(a.pool), limiter,
		ratelimit.Rate(a.cfg.Identity.RateLimits.InvitationLookupPerIP), a.logger).Register(a.server.API())
	emailVerify := identity.NewEmailVerify(a.cfg.Identity, identity.EmailVerifyDeps{
		Codes:    emailauth.New(emailauth.NewStore(a.pool), emailauth.Options{FixedCode: a.cfg.Identity.DevEmailCode}),
		Users:    identity.NewPGSignInUsers(a.pool),
		Sessions: sessions,
		PreAuth:  identity.NewValkeyPreAuthStore(a.valkey),
		Audit:    audit.New(a.pool),
		SSO:      ssoEnforcement,
	}, limiter, a.logger)
	emailVerify.Register(a.server.API())
	accounts := account.New(a.pool, orgs.NewOwnership(a.pool)).WithJobs(a.jobs)
	identity.NewAccount(accounts, a.logger).Register(a.server.API())
	// Invitation links live under /api/v1/auth, so the identity role serves
	// them; accepting writes the membership through the outbox.
	controlplaneapi.NewInvitationLinks(orgs.NewInvitations(a.pool, audit.New(a.pool), a.jobs).WithMaxProjectMembers(a.cfg.Access.MaxDirectMembersPerProject), limiter,
		ratelimit.Rate(a.cfg.Identity.RateLimits.InvitationLookupPerIP), a.logger).
		WithSignIn(identity.NewInvitedSignIn(emailStart, emailVerify, accounts), ratelimit.Rate(a.cfg.Identity.RateLimits.EmailStartPerIP)).
		Register(a.server.API())
	identity.NewOnboarding(accounts, a.logger).Register(a.server.API())
	kek, err := a.cfg.Identity.KEK()
	if err != nil {
		return nil, err
	}
	twoFactor, err := twofactor.New(a.pool, kek, a.jobs)
	if err != nil {
		return nil, err
	}
	identity.NewTwoFactor(twoFactor, a.logger).
		WithRateLimit(limiter, ratelimit.Rate(a.cfg.Identity.RateLimits.SecondFactorPerUser)).
		Register(a.server.API())
	sealer, err := keys.NewSealer(kek)
	if err != nil {
		return nil, err
	}
	identity.NewSSO(a.cfg.Identity, identity.NewValkeyOAuthStateStore(a.valkey), identity.SSODeps{
		Connections: identitydb.New(a.pool),
		Sealer:      sealer,
		Users:       identity.NewPGSignInUsers(a.pool),
		Memberships: orgs.New(a.pool, audit.New(a.pool)),
		Sessions:    sessions,
		PreAuth:     identity.NewValkeyPreAuthStore(a.valkey),
		Handoff:     handoff,
		Audit:       audit.New(a.pool),
	}, limiter, a.logger).Register(a.server.API())
	identity.NewGoogle(a.cfg.Identity, identity.NewValkeyOAuthStateStore(a.valkey), identity.GoogleDeps{
		Users:    identity.NewPGSignInUsers(a.pool),
		Sessions: sessions,
		PreAuth:  identity.NewValkeyPreAuthStore(a.valkey),
		Handoff:  handoff,
		Audit:    audit.New(a.pool),
		SSO:      ssoEnforcement,
	}, limiter, a.logger).Register(a.server.API())
	recoverySvc := recovery.New(a.pool, a.jobs, recovery.Options{Delay: a.cfg.Identity.RecoveryDelay})
	identity.NewTwoFactorExchange(identity.TwoFactorExchangeDeps{
		PreAuth:   identity.NewValkeyPreAuthStore(a.valkey),
		TwoFactor: twoFactor,
		Users:     identity.NewPGSignInUsers(a.pool),
		Sessions:  sessions,
		Audit:     audit.New(a.pool),
		Trust:     twoFactor,
		Recovery:  recoverySvc,
	}, a.logger).
		WithRateLimit(limiter, ratelimit.Rate(a.cfg.Identity.RateLimits.SecondFactorPerUser)).
		Register(a.server.API())
	codes := emailauth.New(emailauth.NewStore(a.pool), emailauth.Options{FixedCode: a.cfg.Identity.DevEmailCode})
	identity.NewEmailChange(emailchange.New(a.pool, codes, a.jobs), a.logger).
		WithRecentAuth(authz.RequireRecentAuth(a.server.API(), a.cfg.Identity.SensitiveActionMaxAge)).
		WithRateLimit(limiter, a.cfg.Identity.RateLimits).
		Register(a.server.API())
	rp, err := passkey.NewRelyingParty(a.cfg.Identity.WebAuthn)
	if err != nil {
		return nil, err
	}
	identity.NewPasskeys(identity.PasskeysDeps{
		Registrar: passkey.NewRegistration(rp, passkey.NewValkeyChallengeStore(a.valkey), a.pool),
		Manager:   passkey.NewManager(a.pool),
		Users:     identitydb.New(a.pool),
		Jobs:      a.jobs,
	}, a.logger).
		WithRecentAuth(authz.RequireRecentAuth(a.server.API(), a.cfg.Identity.SensitiveActionMaxAge)).
		Register(a.server.API())
	identity.NewPasskeyLogin(a.cfg.Identity, identity.PasskeyLoginDeps{
		Login:    passkey.NewLogin(rp, passkey.NewValkeyChallengeStore(a.valkey), a.pool),
		Users:    identity.NewPGSignInUsers(a.pool),
		Sessions: sessions,
		Audit:    audit.New(a.pool),
		PreAuth:  identity.NewValkeyPreAuthStore(a.valkey),
		Confirm:  identity.NewValkeyPasskeyConfirmStore(a.valkey),
		Accounts: identitydb.New(a.pool),
		SSO:      ssoEnforcement,
	}, limiter, a.logger).Register(a.server.API())
	identity.NewReauth(a.cfg.Identity, identity.ReauthDeps{
		Users:     identitydb.New(a.pool),
		Sessions:  sessions,
		Passkeys:  passkey.NewLogin(rp, passkey.NewValkeyChallengeStore(a.valkey), a.pool),
		TwoFactor: twoFactor,
		Codes:     codes,
		Jobs:      a.jobs,
		Audit:     audit.New(a.pool),
		SSO:       ssoEnforcement,
	}, limiter, a.logger).Register(a.server.API())
	identity.NewRestore(a.cfg.Identity, accounts, codes, limiter, a.logger).Register(a.server.API())
	identity.NewRecovery(a.cfg.Identity, recoverySvc, ssoEnforcement, sessions, limiter, a.logger).Register(a.server.API())
	// The recovery_ready email goes out at each request's ready_at.
	jobs.Register(a.workers, recovery.NewReadyWorker(recoverySvc))
	if a.cfg.Identity.OIDCProvider.Enabled {
		if err := a.mountOIDCProvider(signingKeys, kek); err != nil {
			return nil, err
		}
	}
	// Deleted accounts are purged hourly once their grace period has passed.
	jobs.Register(a.workers, account.NewPurgeWorker(a.pool, a.logger))
	a.workers.Periodic(account.PurgeInterval, account.PurgeArgs{})
	// Audit events older than audit.retention are deleted daily.
	jobs.Register(a.workers, audit.NewRetentionWorker(audit.NewPruner(a.pool, audit.RetentionOptions{Days: a.cfg.Audit.Retention}), a.logger))
	a.workers.Periodic(audit.RetentionInterval, audit.RetentionArgs{})
	// API keys about to expire are reminded to project admins and expired
	// ones audited (api_key.expired), hourly, once per key (#799).
	jobs.Register(a.workers, apikeys.NewExpiryWorker(apikeys.NewExpiry(a.pool, audit.New(a.pool), a.jobs, a.logger)))
	a.workers.Periodic(apikeys.ExpiryInterval, apikeys.ExpiryArgs{})
	return modules.ServiceFunc(signingKeys.Run), nil
}

// rateLimiter returns the process-wide Valkey-backed limiter, building it on
// first use so api and identity share one instance.
func (a *App) rateLimiter() (*ratelimit.Limiter, error) {
	if a.limiter != nil {
		return a.limiter, nil
	}
	l, err := ratelimit.New(a.valkey, a.logger, a.cfg.Identity.RateLimits.TrustedProxies)
	if err != nil {
		return nil, err
	}
	a.limiter = l
	return l, nil
}

// mountOIDCProvider serves identity as an OpenID provider (discovery,
// /oauth/*) and the authorization-request endpoints the UI sign-in uses.
func (a *App) mountOIDCProvider(signingKeys *keys.Manager, kek []byte) error {
	storage, err := oidcprovider.NewStorage(a.pool, signingKeys, oidcprovider.Options{
		Issuer:          a.cfg.Identity.Issuer,
		PublicUIURL:     a.cfg.Identity.PublicUIURL,
		AccessTokenTTL:  a.cfg.Identity.AccessTokenTTL,
		RefreshTokenTTL: a.cfg.Identity.RefreshTokenTTL,
		CryptoKey:       oidcprovider.DeriveCryptoKey(kek),
	})
	if err != nil {
		return err
	}
	provider, err := oidcprovider.New(storage)
	if err != nil {
		return fmt.Errorf("identity: oidc provider: %w", err)
	}
	provider.Mount(a.server.Mux())
	identity.NewOIDCRequests(storage, a.logger).Register(a.server.API())
	return nil
}

// useSessionAuth installs the user-session middleware on the typed API. With
// identity in this process its keys are read in-process; otherwise they come
// from identity's JWKS, fetched lazily and cached.
func (a *App) useSessionAuth() {
	a.sessionAuth.Do(func() {
		var src authn.KeySource
		if a.cfg.IdentityEnabled() {
			// a.signingKeys is set by initIdentity, which runs before the
			// listener starts serving requests.
			src = authn.KeySourceFunc(func(ctx context.Context, kid string) (crypto.PublicKey, error) {
				if a.signingKeys == nil {
					return nil, authn.ErrUnavailable
				}
				return localPublicKey(a.signingKeys.All(), kid)
			})
		} else {
			src = authn.NewJWKS(strings.TrimRight(a.cfg.Identity.Issuer, "/")+identity.JWKSPath, authn.JWKSOptions{})
		}
		// a.valkey is nil when Valkey is disabled: the denylist then
		// covers only revocations made in this process.
		a.denylist = authn.NewDenylist(a.valkey, a.cfg.Identity.AccessTokenTTL, a.logger)
		api := a.server.API()
		verifier := authn.NewSessionVerifier(src, a.cfg.Identity.Issuer, nil).WithDenylist(a.denylist)
		api.UseMiddleware(authn.Middleware(api, verifier))
		// A session restricted to setting up two-factor authentication (an
		// organization requires it) reaches only its own account endpoints.
		api.UseMiddleware(identity.TwoFactorSetupGate(api))
		// Before every authorizing middleware (query's included): a request
		// naming a project by a renamed slug answers Content-Location.
		api.UseMiddleware(authz.ContentLocation)
	})
}

// localPublicKey returns the public half of the published key named kid.
func localPublicKey(published []keys.Key, kid string) (crypto.PublicKey, error) {
	for _, k := range published {
		if k.KID == kid && k.Alg == keys.AlgRS256 {
			return k.Signer().Public(), nil
		}
	}
	return nil, authn.ErrUnknownKey
}

// newKeyManager builds the signing key manager over pool, sealing private
// keys with identity.key_encryption_key.
func newKeyManager(pool *pgxpool.Pool, cfg *config.Config, logger *slog.Logger) (*keys.Manager, error) {
	kek, err := cfg.Identity.KEK()
	if err != nil {
		return nil, err
	}
	store, err := keys.NewStore(identitydb.New(pool), kek)
	if err != nil {
		return nil, err
	}
	return keys.NewManager(pool, store, keys.ManagerOptions{RetiredWindow: cfg.Identity.RefreshTokenTTL}, logger), nil
}

// registerEmailWorker registers the email.send worker with the configured
// provider. Other roles only enqueue.
func (a *App) registerEmailWorker() error {
	renderer, err := email.DefaultRenderer(
		email.WithPublicUIURL(a.cfg.Identity.PublicUIURL),
		email.WithLogo(a.cfg.Email.LogoURL, a.cfg.Email.LogoDarkURL),
		email.WithSupport(a.cfg.Email.SupportEmail),
		email.WithAlertsFrom(a.cfg.Email.AlertsFrom),
	)
	if err != nil {
		return err
	}
	sender, err := email.NewSender(a.cfg.Email, a.logger)
	if err != nil {
		return err
	}
	jobs.Register(a.workers, email.NewWorker(renderer, sender, a.logger, email.NewMetrics(a.registry)))
	return nil
}

// closer turns a cleanup func into a Service that runs it on shutdown, so
// pools close only after their dependents have stopped.
func closer(fn func()) modules.Service {
	return modules.ServiceFunc(func(ctx context.Context) error {
		<-ctx.Done()
		fn()
		return nil
	})
}

// elsewhereJobs enqueues kinds this role may not work: the query role
// enqueues the notifications of Incidents resolved or reopened by hand, and
// the role that runs the alerts module sends them.
type elsewhereJobs struct{ *jobs.Client }

func (e elsewhereJobs) InsertTx(ctx context.Context, tx pgx.Tx, args river.JobArgs, opts *river.InsertOpts) (*rivertype.JobInsertResult, error) {
	return e.InsertTxElsewhere(ctx, tx, args, opts)
}
