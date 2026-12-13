//go:build integration

// Package testutil starts real datastores for integration tests
// (`go test -tags=integration`). Images are pinned to the same digests as
// deploy/compose so tests exercise what ships.
package testutil

import (
	"context"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/testcontainers/testcontainers-go"
	tcclickhouse "github.com/testcontainers/testcontainers-go/modules/clickhouse"
	tcpostgres "github.com/testcontainers/testcontainers-go/modules/postgres"
	tcvalkey "github.com/testcontainers/testcontainers-go/modules/valkey"
	tcnetwork "github.com/testcontainers/testcontainers-go/network"
	"github.com/testcontainers/testcontainers-go/wait"

	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/pg"
)

const (
	PostgresImage   = "postgres:17.11-bookworm@sha256:858bb5e98eed02eb8cafbcdc007f9a65d1b613972028944a8ec2133ccaf80d27"
	ClickHouseImage = "clickhouse/clickhouse-server:26.8.33.10@sha256:1c0b76ac42e16b4eeb0be84013c67269b660701971d29bab9ad0d01b0ba6c10d"
	ValkeyImage     = "valkey/valkey:9.1.2@sha256:418652cfb58ef879d4978c33553735d7147016032d5aefaa14c828e611eb9dfd"
	SpiceDBImage    = "ghcr.io/authzed/spicedb:v1.57.0@sha256:a170d372c9f6b921bb6849064df6ca3566dd5b174882c1a2c4300c2ae1d60efd"
	MailpitImage    = "axllent/mailpit:v1.27.10@sha256:b1f1be18af530d939a11ee8820b379e0c88eeec204d904bfad68862adced3a5a"
	// ObjectStoreImage is an S3 gateway over a local directory. It checks
	// request signatures, so a test over it exercises the real S3 client.
	ObjectStoreImage = "versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158"
)

// Logger discards output unless the test runs with -v.
func Logger(t *testing.T) *slog.Logger {
	t.Helper()
	if testing.Verbose() {
		return slog.New(slog.NewTextHandler(testWriter{t}, &slog.HandlerOptions{Level: slog.LevelDebug}))
	}
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

type testWriter struct{ t *testing.T }

func (w testWriter) Write(p []byte) (int, error) {
	w.t.Log(strings.TrimRight(string(p), "\n"))
	return len(p), nil
}

// Postgres starts Postgres and returns its config.
func Postgres(t *testing.T) config.PostgresConfig {
	t.Helper()
	ctx := context.Background()
	c, err := tcpostgres.Run(ctx, PostgresImage,
		tcpostgres.WithDatabase("apilens"), tcpostgres.WithUsername("apilens"), tcpostgres.WithPassword("apilens"),
		tcpostgres.BasicWaitStrategies())
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start postgres: %v", err)
	}
	url, err := c.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	return config.PostgresConfig{URL: url, MaxConns: 10}
}

// MigratedPostgres starts Postgres, applies migrations (ours and River's) and
// returns a pool.
func MigratedPostgres(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx := context.Background()
	pool, err := pg.Connect(ctx, Postgres(t), "apilens-test")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := migrations.UpPostgres(ctx, pool, Logger(t)); err != nil {
		t.Fatal(err)
	}
	if err := migrations.UpRiver(ctx, pool, Logger(t)); err != nil {
		t.Fatal(err)
	}
	return pool
}

// ClickHouse starts ClickHouse and returns its config (native protocol).
func ClickHouse(t *testing.T) config.ClickHouseConfig {
	t.Helper()
	ctx := context.Background()
	c, err := tcclickhouse.Run(ctx, ClickHouseImage,
		tcclickhouse.WithUsername("apilens"), tcclickhouse.WithPassword("apilens"), tcclickhouse.WithDatabase("apilens"))
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start clickhouse: %v", err)
	}
	host, err := c.ConnectionHost(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return config.ClickHouseConfig{
		Addr: []string{host}, Database: "apilens", Username: "apilens", Password: "apilens",
		MaxOpenConns: 4, DialTimeout: 10 * time.Second,
	}
}

// ClickHouseShared starts ClickHouse for a whole package (from TestMain or
// a sync.Once); stop terminates it.
func ClickHouseShared(ctx context.Context) (config.ClickHouseConfig, func(), error) {
	c, err := tcclickhouse.Run(ctx, ClickHouseImage,
		tcclickhouse.WithUsername("apilens"), tcclickhouse.WithPassword("apilens"), tcclickhouse.WithDatabase("apilens"))
	stop := func() {
		if c != nil {
			_ = c.Terminate(context.Background())
		}
	}
	if err != nil {
		stop()
		return config.ClickHouseConfig{}, nil, err
	}
	host, err := c.ConnectionHost(ctx)
	if err != nil {
		stop()
		return config.ClickHouseConfig{}, nil, err
	}
	return config.ClickHouseConfig{
		Addr: []string{host}, Database: "apilens", Username: "apilens", Password: "apilens",
		MaxOpenConns: 8, DialTimeout: 10 * time.Second,
	}, stop, nil
}

// Valkey starts Valkey and returns its config.
func Valkey(t *testing.T) config.ValkeyConfig {
	t.Helper()
	ctx := context.Background()
	c, err := tcvalkey.Run(ctx, ValkeyImage)
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start valkey: %v", err)
	}
	conn, err := c.ConnectionString(ctx) // redis://host:port
	if err != nil {
		t.Fatal(err)
	}
	addr := strings.TrimPrefix(strings.TrimPrefix(conn, "redis://"), "valkey://")
	return config.ValkeyConfig{Addr: []string{strings.TrimSuffix(addr, "/")}}
}

// SpiceDBKey is the preshared key of the SpiceDB test container.
const SpiceDBKey = "apilens-test-key"

// SpiceDB starts SpiceDB on the in-memory datastore and returns its config.
func SpiceDB(t *testing.T) config.AuthzConfig {
	t.Helper()
	ctx := context.Background()
	c, err := testcontainers.Run(ctx, SpiceDBImage,
		testcontainers.WithCmd("serve", "--grpc-preshared-key="+SpiceDBKey, "--datastore-engine=memory"),
		testcontainers.WithExposedPorts("50051/tcp"),
		testcontainers.WithWaitStrategy(wait.ForListeningPort("50051/tcp").WithStartupTimeout(time.Minute)))
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start spicedb: %v", err)
	}
	endpoint, err := c.PortEndpoint(ctx, "50051/tcp", "")
	if err != nil {
		t.Fatal(err)
	}
	return config.AuthzConfig{Endpoint: endpoint, PresharedKey: SpiceDBKey, Insecure: true}
}

// SpiceDBServer is a SpiceDB that a test can stop and start again, to prove
// that callers fail closed while it is down and recover once it is back.
// Unlike SpiceDB it keeps its relationships in its own Postgres (the
// production datastore, ADR 0006), so they and the ZedTokens issued for them
// survive a restart.
type SpiceDBServer struct {
	// Config points at a stable local address that forwards to the
	// container's current port, the way a compose service name or a
	// Kubernetes Service survives a restart of the container behind it.
	Config config.AuthzConfig
	c      testcontainers.Container
}

// RestartableSpiceDB starts SpiceDB on a Postgres datastore and returns it.
func RestartableSpiceDB(t *testing.T) *SpiceDBServer {
	t.Helper()
	ctx := context.Background()
	nw, err := tcnetwork.New(ctx)
	testcontainers.CleanupNetwork(t, nw)
	if err != nil {
		t.Fatalf("create network: %v", err)
	}
	// SpiceDB's Watch API needs commit timestamps (as in deploy/compose).
	pg, err := tcpostgres.Run(ctx, PostgresImage,
		tcpostgres.WithDatabase("spicedb"), tcpostgres.WithUsername("spicedb"), tcpostgres.WithPassword("spicedb"),
		tcpostgres.BasicWaitStrategies(),
		testcontainers.WithCmdArgs("-c", "track_commit_timestamp=on"),
		tcnetwork.WithNetwork([]string{"spicedb-postgres"}, nw))
	testcontainers.CleanupContainer(t, pg)
	if err != nil {
		t.Fatalf("start spicedb postgres: %v", err)
	}
	datastore := []string{
		"--datastore-engine=postgres",
		"--datastore-conn-uri=postgres://spicedb:spicedb@spicedb-postgres:5432/spicedb?sslmode=disable",
	}

	migrate, err := testcontainers.Run(ctx, SpiceDBImage,
		testcontainers.WithCmd(append([]string{"datastore", "migrate", "head"}, datastore...)...),
		tcnetwork.WithNetwork(nil, nw),
		testcontainers.WithWaitStrategy(wait.ForExit().WithExitTimeout(2*time.Minute)))
	testcontainers.CleanupContainer(t, migrate)
	if err != nil {
		t.Fatalf("migrate spicedb: %v", err)
	}
	if state, err := migrate.State(ctx); err != nil || state.ExitCode != 0 {
		t.Fatalf("migrate spicedb: state %+v, %v", state, err)
	}

	c, err := testcontainers.Run(ctx, SpiceDBImage,
		testcontainers.WithCmd(append([]string{"serve", "--grpc-preshared-key=" + SpiceDBKey}, datastore...)...),
		testcontainers.WithEnv(map[string]string{"SPICEDB_TELEMETRY_ENDPOINT": ""}),
		testcontainers.WithExposedPorts("50051/tcp"),
		tcnetwork.WithNetwork(nil, nw),
		testcontainers.WithWaitStrategy(wait.ForListeningPort("50051/tcp").WithStartupTimeout(time.Minute)))
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start spicedb: %v", err)
	}
	return &SpiceDBServer{
		Config: config.AuthzConfig{Endpoint: forward(t, c, "50051/tcp"), PresharedKey: SpiceDBKey, Insecure: true},
		c:      c,
	}
}

// Stop stops the SpiceDB container; its datastore keeps running.
func (s *SpiceDBServer) Stop(t *testing.T) {
	t.Helper()
	timeout := 5 * time.Second
	if err := s.c.Stop(context.Background(), &timeout); err != nil {
		t.Fatalf("stop spicedb: %v", err)
	}
}

// Start starts the stopped SpiceDB container again and waits until it
// listens.
func (s *SpiceDBServer) Start(t *testing.T) {
	t.Helper()
	if err := s.c.Start(context.Background()); err != nil {
		t.Fatalf("start spicedb: %v", err)
	}
}

// forward listens on a local port and forwards every connection to the
// container's port as currently mapped, which may change across a restart.
// While the container is down, connections are accepted and closed at once,
// which clients see as the service being unavailable.
func forward(t *testing.T, c testcontainers.Container, port string) string {
	t.Helper()
	l, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	t.Cleanup(func() {
		_ = l.Close()
		wg.Wait()
	})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			in, err := l.Accept()
			if err != nil {
				return
			}
			go pipe(c, port, in)
		}
	}()
	return l.Addr().String()
}

// pipe copies between in and the container's port until either side closes.
func pipe(c testcontainers.Container, port string, in net.Conn) {
	defer func() { _ = in.Close() }()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	target, err := c.PortEndpoint(ctx, port, "")
	if err != nil {
		return
	}
	out, err := (&net.Dialer{}).DialContext(ctx, "tcp", target)
	if err != nil {
		return
	}
	defer func() { _ = out.Close() }()
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(out, in); done <- struct{}{} }()
	go func() { _, _ = io.Copy(in, out); done <- struct{}{} }()
	<-done
}

// Mailpit is a running Mailpit SMTP sink.
type Mailpit struct {
	SMTPHost string
	SMTPPort int
	// APIURL is the base of Mailpit's HTTP API, e.g. http://host:port/api/v1.
	APIURL string
}

// StartMailpit starts Mailpit, an SMTP sink with an HTTP API for reading what
// it received. SMTP is plain and unauthenticated.
func StartMailpit(t *testing.T) Mailpit {
	t.Helper()
	ctx := context.Background()
	c, err := testcontainers.Run(ctx, MailpitImage,
		testcontainers.WithExposedPorts("1025/tcp", "8025/tcp"),
		testcontainers.WithWaitStrategy(wait.ForHTTP("/livez").WithPort("8025/tcp").WithStartupTimeout(time.Minute)))
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start mailpit: %v", err)
	}
	host, err := c.Host(ctx)
	if err != nil {
		t.Fatal(err)
	}
	smtpPort, err := c.MappedPort(ctx, "1025/tcp")
	if err != nil {
		t.Fatal(err)
	}
	api, err := c.PortEndpoint(ctx, "8025/tcp", "http")
	if err != nil {
		t.Fatal(err)
	}
	return Mailpit{SMTPHost: host, SMTPPort: int(smtpPort.Num()), APIURL: api + "/api/v1"}
}

// ObjectStore starts an S3-compatible object store and returns the settings
// that reach it. The bucket is not created.
func ObjectStore(t *testing.T) config.ReplayS3Config {
	t.Helper()
	ctx := context.Background()
	const access, secret = "apilens-test", "apilens-test-secret"
	c, err := testcontainers.Run(ctx, ObjectStoreImage,
		testcontainers.WithCmd("--access", access, "--secret", secret, "--port", ":7070", "posix", "--sidecar", "/var/meta", "/var/data"),
		// Object metadata (the content type) is kept in a directory beside
		// the data: the container's filesystem has no extended attributes.
		testcontainers.WithTmpfs(map[string]string{"/var/data": "", "/var/meta": ""}),
		testcontainers.WithExposedPorts("7070/tcp"),
		testcontainers.WithWaitStrategy(wait.ForListeningPort("7070/tcp").WithStartupTimeout(time.Minute)))
	testcontainers.CleanupContainer(t, c)
	if err != nil {
		t.Fatalf("start object store: %v", err)
	}
	endpoint, err := c.PortEndpoint(ctx, "7070/tcp", "")
	if err != nil {
		t.Fatal(err)
	}
	return config.ReplayS3Config{Endpoint: endpoint, Region: "us-east-1", Bucket: "apilens-test", Prefix: "replays",
		AccessKeyID: access, SecretAccessKey: secret, Insecure: true, PathStyle: true}
}
