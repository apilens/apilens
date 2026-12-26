//go:build integration

package spanattr

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/testutil"
)

type env struct {
	ctx  context.Context
	conn driver.Conn
	ins  pipeline.Inserters
	now  time.Time
}

// All tests share one ClickHouse (each uses its own projects); the
// container lives for the whole package run.
var (
	shared     env
	sharedErr  error
	sharedOnce sync.Once
	stopShared func()
)

func TestMain(m *testing.M) {
	code := m.Run()
	if shared.conn != nil {
		_ = shared.conn.Close()
	}
	if stopShared != nil {
		stopShared()
	}
	os.Exit(code)
}

func setup(t *testing.T) env {
	t.Helper()
	sharedOnce.Do(func() {
		ctx := context.Background()
		cfg, stop, err := testutil.ClickHouseShared(ctx)
		if err != nil {
			sharedErr = err
			return
		}
		stopShared = stop
		if err := migrations.UpClickHouse(ctx, cfg, testutil.Logger(t)); err != nil {
			sharedErr = err
			return
		}
		conn, err := ch.Connect(ctx, cfg)
		if err != nil {
			sharedErr = err
			return
		}
		shared = env{ctx: ctx, conn: conn, ins: pipeline.ClickHouseInserters(conn)}
	})
	if sharedErr != nil {
		t.Fatal(sharedErr)
	}
	e := shared
	e.now = time.Now().UTC().Truncate(time.Millisecond)
	return e
}

// newRec is an Attributor limited to projects (the ClickHouse is shared).
func newRec(t *testing.T, e env, clock *time.Time, projects ...uuid.UUID) *Attributor {
	t.Helper()
	o := DefaultOptions()
	o.Projects = projects
	return New(e.conn, nil, testutil.Logger(t), nil).WithClock(func() time.Time { return *clock }).WithOptions(o)
}

func req(project uuid.UUID, trace, span string, appID uuid.UUID, method, path, consumer string, at time.Time) pipeline.RequestRow {
	return pipeline.RequestRow{ProjectID: project, AppID: appID, Environment: "production", Timestamp: at, Method: method,
		Path: path, RawPath: path, StatusCode: 200, ResponseTimeMs: 900, ConsumerID: consumer, TraceID: trace, SpanID: span, Sampled: true}
}
