package app

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	authzed "github.com/authzed/authzed-go/v1"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/valkey-io/valkey-go"

	"github.com/apilens/apilens/authz"
	"github.com/apilens/apilens/internal/analytics/query"
	controlplaneapi "github.com/apilens/apilens/internal/controlplane/api"
	authzclient "github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/oidcprovider"
	identitydb "github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/orgs"
	"github.com/apilens/apilens/internal/controlplane/outbox"
	"github.com/apilens/apilens/internal/controlplane/purge"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/buildinfo"
	"github.com/apilens/apilens/internal/platform/cache"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	applog "github.com/apilens/apilens/internal/platform/log"
	"github.com/apilens/apilens/internal/platform/pg"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
	"github.com/apilens/apilens/internal/platform/spicedb"
)

const usage = `apilens — API observability platform (one binary, many roles)

Usage:
  apilens [-target=all] [-config.file=path]   run roles (comma-separated targets)
  apilens migrate [-only=postgres,clickhouse,authz] [-confirm-retention-change]
                                              apply Postgres (incl. River jobs) and ClickHouse
                                              migrations and the SpiceDB schema, then reconcile
                                              relationships (when authz.endpoint is set); set
                                              ClickHouse TTLs from retention.* (shortening
                                              needs the confirm flag)
  apilens seed [flags]                        create a dev org/project/app and print an ingest key,
                                              plus a dev owner (dev@example.com) and its magic link;
                                              -with-team adds demo members, a restricted project,
                                              environments and keys in every state (idempotent)
  apilens user create -email=... -org=... [-role=member]
                                              create a user (if needed) and add it to an organization
  apilens user promote -email=... -org=... [-role=owner]
                                              give an existing user a role in an organization
  apilens user magic-link -email=...          print a one-time sign-in link for a user (no email sent)
  apilens identity rotate-key                 activate a new token signing key; the previous
                                              one stays published until its tokens expire
  apilens authz reconcile [-dry-run]          repair drift between Postgres and SpiceDB now
                                              (the identity role also runs it hourly)
  apilens project purge <project id>          remove a deleted project's data now (ClickHouse,
                                              Postgres, SpiceDB, Valkey, export files), even
                                              inside its grace period; resumes a stopped purge
  apilens identity create-client [flags]      register a client of the built-in OIDC provider
                                              and print its id and secret
  apilens pii-audit -project=... [-since=1h] | -csv=file
                                              scan captured requests for value-level PII
                                              (emails, cards, IBANs, JWTs, national ids);
                                              exits 1 when anything is found
  apilens healthcheck [-url=...]              exit 0 if the readiness endpoint answers 200
  apilens openapi                             print the OpenAPI 3.1 document
  apilens version                             print build information

Targets: %s
Planned: %s

Configuration: defaults < YAML file < APILENS_* env (nested with __) < flags.
`

// Main runs the CLI and returns the process exit code.
func Main(args []string, stdout, stderr io.Writer, environ []string) int {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	cmd := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	var err error
	switch cmd {
	case "":
		err = runServe(ctx, args, stderr, environ)
	case "migrate":
		err = runMigrate(ctx, args, stderr, environ)
	case "seed":
		err = runSeed(ctx, args, stdout, stderr, environ)
	case "user":
		err = runUser(ctx, args, stdout, stderr, environ)
	case "identity":
		err = runIdentity(ctx, args, stdout, stderr, environ)
	case "authz":
		err = runAuthz(ctx, args, stdout, stderr, environ)
	case "project":
		err = runProject(ctx, args, stdout, stderr, environ)
	case "pii-audit":
		err = runPIIAudit(ctx, args, stdout, stderr, environ)
	case "healthcheck":
		err = runHealthcheck(ctx, args, stderr)
	case "openapi":
		err = runOpenAPI(stdout)
	case "version":
		err = json.NewEncoder(stdout).Encode(buildinfo.Get())
	case "help", "-h", "--help":
		printUsage(stdout)
	default:
		printUsage(stderr)
		err = fmt.Errorf("unknown command %q", cmd)
	}
	if err != nil {
		if !errors.Is(err, flag.ErrHelp) {
			_, _ = fmt.Fprintln(stderr, "apilens:", err)
		}
		return 1
	}
	return 0
}

func printUsage(w io.Writer) {
	planned := slices.Sorted(maps.Keys(PlannedTargets))
	_, _ = fmt.Fprintf(w, usage, strings.Join([]string{TargetAll, TargetEdge, TargetQuery, TargetAPI, TargetIdentity}, ", "), strings.Join(planned, ", "))
}

// loadConfig parses the shared flags and returns the merged config.
func loadConfig(fs *flag.FlagSet, args []string, environ []string, stderr io.Writer) (*config.Config, *slog.Logger, error) {
	configFile := fs.String("config.file", "", "YAML config file")
	target := fs.String("target", "", "comma-separated role targets (default from config: all)")
	logLevel := fs.String("log.level", "", "debug|info|warn|error")
	addr := fs.String("server.addr", "", "HTTP listen address")
	if err := fs.Parse(args); err != nil {
		return nil, nil, err
	}
	overrides := map[string]any{}
	if *target != "" {
		overrides["target"] = splitComma(*target)
	}
	if *logLevel != "" {
		overrides["log.level"] = *logLevel
	}
	if *addr != "" {
		overrides["server.addr"] = *addr
	}
	cfg, err := config.Load(*configFile, environ, overrides)
	if err != nil {
		return nil, nil, err
	}
	return cfg, applog.New(stderr, cfg.Log.Level, cfg.Log.Format), nil
}

func runServe(ctx context.Context, args []string, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens", flag.ContinueOnError)
	fs.SetOutput(stderr)
	fs.Usage = func() { printUsage(stderr); fs.PrintDefaults() }
	cfg, logger, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	// `-target=migrate` is accepted for parity with the other one-shot roles.
	if len(cfg.Target) == 1 && cfg.Target[0] == "migrate" {
		return migrate(ctx, cfg, logger, nil, false)
	}
	logger.Info("apilens starting", "version", buildinfo.Get().Version, "targets", cfg.Target)
	return New(cfg, logger).Run(ctx)
}

func runMigrate(ctx context.Context, args []string, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens migrate", flag.ContinueOnError)
	fs.SetOutput(stderr)
	only := fs.String("only", "", "comma-separated subset to apply: "+strings.Join(migrateSteps, ", ")+" (default: all)")
	confirmRetention := fs.Bool("confirm-retention-change", false, "allow retention.* to shorten a ClickHouse TTL (deletes data older than the new period)")
	cfg, logger, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	steps := splitComma(*only)
	for _, s := range steps {
		if !slices.Contains(migrateSteps, s) {
			return fmt.Errorf("migrate: unknown -only step %q (want %s)", s, strings.Join(migrateSteps, ", "))
		}
	}
	return migrate(ctx, cfg, logger, steps, *confirmRetention)
}

// migrateSteps are the parts of `apilens migrate`, in the order they run.
var migrateSteps = []string{"postgres", "clickhouse", "authz"}

// migrate applies the selected steps (all when steps is empty). The
// clickhouse step also sets the table TTLs from retention.*; shortening one
// needs confirmRetention. The authz step writes the SpiceDB schema and
// reconciles the relationships (migrateAuthz); it is skipped when
// authz.endpoint is unset.
func migrate(ctx context.Context, cfg *config.Config, logger *slog.Logger, steps []string, confirmRetention bool) error {
	want := func(step string) bool { return len(steps) == 0 || slices.Contains(steps, step) }
	if want("postgres") {
		pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-migrate")
		if err != nil {
			return err
		}
		err = migrations.UpPostgres(ctx, pool, logger)
		if err == nil {
			err = migrations.UpRiver(ctx, pool, logger)
		}
		pool.Close()
		if err != nil {
			return err
		}
	}
	if want("clickhouse") {
		if err := migrations.UpClickHouse(ctx, cfg.ClickHouse, logger); err != nil {
			return err
		}
		if err := migrations.ApplyRetention(ctx, cfg.ClickHouse, cfg.Retention, confirmRetention, logger); err != nil {
			return err
		}
	}
	if want("authz") {
		if !cfg.Authz.Enabled() {
			logger.Info("authz.endpoint not set; skipping the SpiceDB schema")
			return nil
		}
		return migrateAuthz(ctx, cfg, logger)
	}
	return nil
}

// migrateAuthz writes the SpiceDB schema and runs the reconciler once, so
// relationships a new schema version expects (the default-access relations
// of every existing project, ADR 0009) exist when the step returns.
//
// Upgrading from a schema in which project access still flows down from the
// organization, it first writes authz.BridgeSchema (the new relations, the
// old permission terms kept), backfills, and only then writes the final
// schema: no org member is locked out in between (authz/README.md).
func migrateAuthz(ctx context.Context, cfg *config.Config, logger *slog.Logger) error {
	client, err := spicedb.Connect(cfg.Authz)
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()
	current, err := spicedb.ReadSchema(ctx, client, logger)
	if err != nil {
		return err
	}
	bridge := authz.InheritsOrgAccess(current)
	if bridge {
		schema, ok := authz.BridgeSchema()
		if !ok {
			return errors.New("migrate: authz.BridgeSchema no longer matches schema.zed")
		}
		logger.Info("upgrading the authz schema through the bridge schema; backfilling default access before switching permissions")
		if err := spicedb.ApplySchema(ctx, client, schema, logger); err != nil {
			return err
		}
	} else if err := spicedb.ApplySchema(ctx, client, authz.Schema, logger); err != nil {
		return err
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-migrate")
	if err != nil {
		return err
	}
	defer pool.Close()
	res, err := reconcileOnce(ctx, cfg, logger, pool, client, false)
	if err != nil {
		return err
	}
	logger.Info("authz relationships reconciled", "missing", res.Missing, "extra", res.Extra)
	if bridge {
		return spicedb.ApplySchema(ctx, client, authz.Schema, logger)
	}
	return nil
}

func runSeed(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens seed", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var o bootstrap.Options
	fs.StringVar(&o.OrgSlug, "org-slug", "dev", "organization slug")
	fs.StringVar(&o.ProjectSlug, "project-slug", "dev", "project slug")
	fs.StringVar(&o.AppSlug, "app-slug", "default", "app slug")
	fs.StringVar(&o.Environment, "environment", "production", "environment name")
	fs.StringVar(&o.KeyName, "key-name", "seed", "name of the issued API key")
	userEmail := fs.String("user-email", bootstrap.DevUserEmail, "email of the dev user made owner of the organization (empty: none)")
	withTeam := fs.Bool("with-team", false, "also seed demo members, a restricted project, environments and API keys in every state (needs -user-email)")
	cfg, logger, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	if *withTeam && *userEmail == "" {
		return errors.New("seed: -with-team needs -user-email (the owner who makes the changes)")
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-seed")
	if err != nil {
		return err
	}
	defer pool.Close()
	res, err := bootstrap.Seed(ctx, pool, o)
	if err != nil {
		return fmt.Errorf("seed: %w", err)
	}
	out := seedOutput{Result: res}
	if *userEmail != "" {
		m, err := bootstrap.EnsureMember(ctx, pool, bootstrap.MemberOptions{
			Email: *userEmail, OrgSlug: o.OrgSlug, Role: orgs.RoleOwner, Create: true,
		})
		if err != nil {
			return fmt.Errorf("seed: dev user: %w", err)
		}
		link, err := bootstrap.MagicLink(ctx, pool, cfg.Identity.PublicUIURL, m.Email)
		if err != nil {
			return fmt.Errorf("seed: magic link: %w", err)
		}
		out.UserID, out.UserEmail, out.MagicLink = &m.UserID, m.Email, link.MagicLink
	}
	if *withTeam {
		team, err := bootstrap.SeedTeam(ctx, pool, bootstrap.TeamOptions{
			OrgSlug: o.OrgSlug, ProjectID: res.ProjectID, OwnerEmail: *userEmail, Logger: logger,
		})
		if err != nil {
			return fmt.Errorf("seed: team: %w", err)
		}
		out.Team = &team
	}
	return json.NewEncoder(stdout).Encode(out) //nolint:gosec // G117: printing the new key once is the point of seed
}

// seedOutput is the line `apilens seed` prints: the seeded resources and
// keys and, unless -user-email is empty, the dev owner and a one-time link
// to sign in as them; with -with-team, the demo data.
type seedOutput struct {
	bootstrap.Result
	UserID    *uuid.UUID `json:"user_id,omitempty"`
	UserEmail string     `json:"user_email,omitempty"`
	MagicLink string     `json:"magic_link,omitempty"`
	// Team is the demo data of -with-team.
	Team *bootstrap.TeamResult `json:"team,omitempty"`
}

// runUser runs the `apilens user <command>` operator commands, for
// bootstrapping a self-hosted install without email.
func runUser(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	sub := ""
	if len(args) > 0 {
		sub, args = args[0], args[1:]
	}
	switch sub {
	case "create", "promote":
		return runUserMember(ctx, sub, args, stdout, stderr, environ)
	case "magic-link":
		return runUserMagicLink(ctx, args, stdout, stderr, environ)
	default:
		return fmt.Errorf("user: unknown command %q (want create, promote or magic-link)", sub)
	}
}

// runUserMember adds a user to an organization or changes their role.
// create also creates the user; promote needs an existing one.
func runUserMember(ctx context.Context, sub string, args []string, stdout, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens user "+sub, flag.ContinueOnError)
	fs.SetOutput(stderr)
	defaultRole := orgs.RoleMember
	if sub == "promote" {
		defaultRole = orgs.RoleOwner
	}
	email := fs.String("email", "", "the user's email address (required)")
	org := fs.String("org", "", "organization slug (required)")
	role := fs.String("role", defaultRole, "membership role: "+strings.Join(orgs.Roles, ", "))
	cfg, _, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	if *email == "" || *org == "" {
		return fmt.Errorf("user %s: -email and -org are required", sub)
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-user")
	if err != nil {
		return err
	}
	defer pool.Close()
	res, err := bootstrap.EnsureMember(ctx, pool, bootstrap.MemberOptions{
		Email: *email, OrgSlug: *org, Role: *role, Create: sub == "create",
	})
	if err != nil {
		return fmt.Errorf("user %s: %w", sub, err)
	}
	return json.NewEncoder(stdout).Encode(res)
}

// runUserMagicLink prints a one-time sign-in link for an existing user. No
// email is sent: the operator hands the link over.
func runUserMagicLink(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens user magic-link", flag.ContinueOnError)
	fs.SetOutput(stderr)
	email := fs.String("email", "", "the user's email address (required)")
	cfg, _, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	if *email == "" {
		return errors.New("user magic-link: -email is required")
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-user")
	if err != nil {
		return err
	}
	defer pool.Close()
	res, err := bootstrap.MagicLink(ctx, pool, cfg.Identity.PublicUIURL, *email)
	if err != nil {
		return fmt.Errorf("user magic-link: %w", err)
	}
	return json.NewEncoder(stdout).Encode(res) //nolint:gosec // G117: printing the link once is the point
}

// runIdentity runs the `apilens identity <command>` operator commands.
func runIdentity(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	sub := ""
	if len(args) > 0 {
		sub, args = args[0], args[1:]
	}
	switch sub {
	case "rotate-key":
		return runRotateKey(ctx, args, stdout, stderr, environ)
	case "create-client":
		return runCreateClient(ctx, args, stdout, stderr, environ)
	default:
		return fmt.Errorf("identity: unknown command %q (want rotate-key or create-client)", sub)
	}
}

// runCreateClient registers an OAuth/OIDC client of the built-in provider
// and prints its id and secret (shown once).
func runCreateClient(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens identity create-client", flag.ContinueOnError)
	fs.SetOutput(stderr)
	name := fs.String("name", "", "display name shown on the sign-in page")
	redirects := fs.String("redirect-uris", "", "comma-separated redirect URIs (required for authorization_code)")
	grants := fs.String("grant-types", "authorization_code", "comma-separated: authorization_code, refresh_token, client_credentials")
	public := fs.Bool("public", false, "public client (no secret, PKCE required), e.g. a CLI")
	native := fs.Bool("native", false, "native application (loopback redirect URIs)")
	method := fs.String("auth-method", "", "client_secret_basic (default) or client_secret_post")
	cfg, _, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-identity")
	if err != nil {
		return err
	}
	defer pool.Close()
	c, err := oidcprovider.RegisterClient(ctx, identitydb.New(pool), oidcprovider.NewClient{
		Name: *name, Public: *public, Native: *native, AuthMethod: *method,
		RedirectURIs: splitComma(*redirects), GrantTypes: splitComma(*grants),
	})
	if err != nil {
		return fmt.Errorf("create-client: %w", err)
	}
	return json.NewEncoder(stdout).Encode(c) //nolint:gosec // G117: printing the new secret once is the point
}

// runRotateKey retires the active signing key and activates a new one. The
// retired key stays in JWKS for identity.refresh_token_ttl; running identity
// replicas switch to the new key within keys.DefaultRefreshInterval.
func runRotateKey(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens identity rotate-key", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfg, logger, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-identity")
	if err != nil {
		return err
	}
	defer pool.Close()
	signingKeys, err := newKeyManager(pool, cfg, logger)
	if err != nil {
		return err
	}
	active, retired, err := signingKeys.Rotate(ctx)
	if err != nil {
		return fmt.Errorf("rotate-key: %w", err)
	}
	return json.NewEncoder(stdout).Encode(struct {
		KID        string `json:"kid"`
		RetiredKID string `json:"retired_kid,omitempty"`
	}{active.KID, retired})
}

// runAuthz runs the `apilens authz <command>` operator commands.
func runAuthz(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	sub := ""
	if len(args) > 0 {
		sub, args = args[0], args[1:]
	}
	switch sub {
	case "reconcile":
		return runReconcile(ctx, args, stdout, stderr, environ)
	default:
		return fmt.Errorf("authz: unknown command %q (want reconcile)", sub)
	}
}

// runProject runs the `apilens project <command>` operator commands.
func runProject(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	sub := ""
	if len(args) > 0 {
		sub, args = args[0], args[1:]
	}
	switch sub {
	case "purge":
		return runProjectPurge(ctx, args, stdout, stderr, environ)
	default:
		return fmt.Errorf("project: unknown command %q (want purge)", sub)
	}
}

// runProjectPurge purges one deleted project now, the work the hourly purge
// job does once the grace period has passed (#796).
func runProjectPurge(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens project purge", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cfg, logger, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("project purge: want exactly one project id")
	}
	id, err := uuid.Parse(fs.Arg(0))
	if err != nil {
		return fmt.Errorf("project purge: %q is not a project id", fs.Arg(0))
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-purge")
	if err != nil {
		return err
	}
	defer pool.Close()
	conn, err := ch.Connect(ctx, cfg.ClickHouse)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	var vk valkey.Client
	if cfg.Valkey.Enabled() {
		if vk, err = cache.Connect(ctx, cfg.Valkey); err != nil {
			return err
		}
		defer vk.Close()
	}
	store, err := query.NewLocalExportStore(cfg.Exports.Dir)
	if err != nil {
		return err
	}
	replays, err := openReplayStore(ctx, cfg)
	if err != nil {
		return err
	}
	var objects purge.ReplayObjects
	if replays != nil {
		objects = replays
	}
	if err := newPurger(pool, conn, vk, store, objects, cfg, logger).Purge(ctx, id); err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(map[string]any{"project_id": id, "purged": true})
}

// runReconcile runs the authz reconciler once (the job the identity role
// runs hourly) and prints how much drift it found.
func runReconcile(ctx context.Context, args []string, stdout, stderr io.Writer, environ []string) error {
	fs := flag.NewFlagSet("apilens authz reconcile", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dryRun := fs.Bool("dry-run", false, "report drift without repairing it")
	cfg, logger, err := loadConfig(fs, args, environ, stderr)
	if err != nil {
		return err
	}
	if !cfg.Authz.Enabled() {
		return errors.New("authz reconcile: authz.endpoint is not set")
	}
	pool, err := pg.Connect(ctx, cfg.Postgres, "apilens-authz")
	if err != nil {
		return err
	}
	defer pool.Close()
	client, err := spicedb.Connect(cfg.Authz)
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()
	res, err := reconcileOnce(ctx, cfg, logger, pool, client, *dryRun)
	if err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(res)
}

// reconcileOnce runs the authz reconciler once over pool and client.
func reconcileOnce(ctx context.Context, cfg *config.Config, logger *slog.Logger, pool *pgxpool.Pool, client *authzed.Client, dryRun bool) (outbox.ReconcileResult, error) {
	// Record ZedTokens like the job does, so checks see the repair at once.
	var tokens authzclient.TokenStore
	if cfg.Valkey.Enabled() {
		vk, err := cache.Connect(ctx, cfg.Valkey)
		if err != nil {
			return outbox.ReconcileResult{}, err
		}
		defer vk.Close()
		tokens = authzclient.NewValkeyTokens(vk)
	}
	recorder := authzclient.New(client, tokens, authzclient.Options{}, logger, nil)
	return outbox.NewReconciler(pool, client, recorder, outbox.ReconcileOptions{}, logger, nil).Reconcile(ctx, dryRun)
}

func runHealthcheck(ctx context.Context, args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("apilens healthcheck", flag.ContinueOnError)
	fs.SetOutput(stderr)
	url := fs.String("url", "http://127.0.0.1:8080/readyz", "URL that must answer 200")
	timeout := fs.Duration("timeout", 3*time.Second, "request timeout")
	if err := fs.Parse(args); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, *url, nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s returned %d", *url, resp.StatusCode)
	}
	return nil
}

// runOpenAPI prints the spec of the typed API without starting anything.
func runOpenAPI(stdout io.Writer) error {
	srv := server.New(config.ServerConfig{}, slog.New(slog.NewTextHandler(io.Discard, nil)), prometheus.NewRegistry())
	server.RegisterMeta(srv.API(), nil)
	query.Register(srv.API(), nil, nil) // handlers are never invoked; only the schema is read
	identity.Register(srv.API())
	identity.RegisterProviders(srv.API(), config.IdentityConfig{}, nil)
	identity.NewHandoff(config.IdentityConfig{}, nil, nil, nil).Register(srv.API())
	identity.NewSessions(config.IdentityConfig{}, nil, nil, nil).Register(srv.API())
	identity.NewAccount(nil, nil).Register(srv.API())
	identity.NewOnboarding(nil, nil).Register(srv.API())
	identity.NewEmailStart(config.IdentityConfig{}, identity.EmailStartDeps{}, nil, nil).Register(srv.API())
	identity.NewSSOLookup(config.IdentityConfig{}, nil, nil, nil).Register(srv.API())
	identity.NewSSO(config.IdentityConfig{}, identity.NewValkeyOAuthStateStore(nil), identity.SSODeps{}, nil, nil).Register(srv.API())
	identity.NewGoogle(config.IdentityConfig{}, identity.NewValkeyOAuthStateStore(nil), identity.GoogleDeps{}, nil, nil).Register(srv.API())
	controlplaneapi.NewInvitationLinks(nil, nil, ratelimit.Rate{}, nil).Register(srv.API())
	controlplaneapi.NewUnsubscribes(nil, nil, ratelimit.Rate{}, nil).Register(srv.API())
	identity.NewTwoFactor(nil, nil).Register(srv.API())
	identity.NewTwoFactorExchange(identity.TwoFactorExchangeDeps{}, nil).Register(srv.API())
	identity.NewEmailChange(nil, nil).Register(srv.API())
	identity.NewEmailVerify(config.IdentityConfig{}, identity.EmailVerifyDeps{}, nil, nil).Register(srv.API())
	identity.NewPasskeys(identity.PasskeysDeps{}, nil).Register(srv.API())
	identity.NewPasskeyLogin(config.IdentityConfig{}, identity.PasskeyLoginDeps{}, nil, nil).Register(srv.API())
	identity.NewReauth(config.IdentityConfig{}, identity.ReauthDeps{}, nil, nil).Register(srv.API())
	identity.NewRestore(config.IdentityConfig{}, nil, nil, nil, nil).Register(srv.API())
	controlplaneapi.Register(srv.API(), controlplaneapi.Deps{})
	identity.NewRecovery(config.IdentityConfig{}, nil, nil, nil, nil, nil).Register(srv.API())
	identity.NewOIDCRequests(nil, nil).Register(srv.API())
	ingest.RegisterOpenAPI(srv.API())
	b, err := json.MarshalIndent(srv.API().OpenAPI(), "", "  ")
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, string(b))
	return err
}

func splitComma(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}
