// Package exec runs ClickHouse reads for the query engine, and owns what
// every read must carry: hard limits that fail loudly instead of truncating,
// a query_id and a log_comment naming the project, surface and workload (so
// system.query_log answers "who ran what, and what it cost"), a per-project
// concurrency cap, and a KILL QUERY backstop when the caller gives up,
// because a Go deadline alone does not stop a server-side query.
package exec

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
)

// Workload is a class of read, each with its own limits.
type Workload string

// Workloads.
const (
	Interactive Workload = "interactive" // dashboard pages and the query API
	Export      Workload = "export"      // bulk exports
	AI          Workload = "ai"          // MCP tools and assistants
)

// Limits bound one read.
type Limits struct {
	MaxExecution time.Duration // server-side max_execution_time
	Timeout      time.Duration // client-side deadline, a little longer
	MaxRowsRead  uint64        // max_rows_to_read
	MaxBytesRead uint64        // max_bytes_to_read (uncompressed); 0 keeps the server's
	MaxResult    uint64        // max_result_rows
}

// DefaultLimits are the limits of each workload.
var DefaultLimits = map[Workload]Limits{
	Interactive: {MaxExecution: 15 * time.Second, Timeout: 20 * time.Second, MaxRowsRead: 2_000_000_000, MaxBytesRead: 200_000_000_000, MaxResult: 100_000},
	AI:          {MaxExecution: 10 * time.Second, Timeout: 15 * time.Second, MaxRowsRead: 1_000_000_000, MaxBytesRead: 100_000_000_000, MaxResult: 10_000},
	Export:      {MaxExecution: 30 * 60 * time.Second, Timeout: 31 * time.Minute, MaxRowsRead: 10_000_000_000, MaxBytesRead: 2_000_000_000_000, MaxResult: 1_000_001},
}

// Tags say who a read is for; they go into log_comment.
type Tags struct {
	Project     uuid.UUID
	Principal   string // user:<id>, key:<id>, or empty
	Surface     string // explore, traffic, query-api, mcp, ...
	Workload    Workload
	Fingerprint string // spec fingerprint, when the engine built the read
}

// Comment is the JSON log_comment of a read.
func (t Tags) Comment() string {
	m := map[string]string{"engine": "apilens-query/1", "surface": t.Surface, "workload": string(t.Workload)}
	if t.Project != uuid.Nil {
		m["project_id"] = t.Project.String()
	}
	if t.Principal != "" {
		m["principal"] = t.Principal
	}
	if t.Fingerprint != "" {
		m["fingerprint"] = t.Fingerprint
	}
	b, _ := json.Marshal(m)
	return string(b)
}

// ErrBusy is returned when a project already runs its most concurrent reads
// and the caller's context ends before a slot frees.
var ErrBusy = errors.New("too many queries running for this project; retry shortly")

// Limiter caps the reads of one project running at once in this process.
type Limiter struct {
	perProject int
	mu         sync.Mutex
	slots      map[uuid.UUID]chan struct{}
}

// NewLimiter returns a Limiter of perProject slots per project (0 means 8).
func NewLimiter(perProject int) *Limiter {
	if perProject <= 0 {
		perProject = 8
	}
	return &Limiter{perProject: perProject, slots: map[uuid.UUID]chan struct{}{}}
}

func (l *Limiter) project(id uuid.UUID) chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	ch, ok := l.slots[id]
	if !ok {
		ch = make(chan struct{}, l.perProject)
		l.slots[id] = ch
	}
	return ch
}

// Acquire waits for a slot of project and returns its release; it returns
// ErrBusy when ctx ends first.
func (l *Limiter) Acquire(ctx context.Context, project uuid.UUID) (func(), error) {
	ch := l.project(project)
	select {
	case ch <- struct{}{}:
		return func() { <-ch }, nil
	case <-ctx.Done():
		return nil, ErrBusy
	}
}

// TryAcquire takes a slot of project if one is free.
func (l *Limiter) TryAcquire(project uuid.UUID) (func(), bool) {
	ch := l.project(project)
	select {
	case ch <- struct{}{}:
		return func() { <-ch }, true
	default:
		return nil, false
	}
}

// Executor runs reads on one ClickHouse connection.
type Executor struct {
	conn  driver.Conn
	slots *Limiter
}

// New returns an Executor; perProject caps concurrent reads of one project
// (0 means 8).
func New(conn driver.Conn, perProject int) *Executor {
	return &Executor{conn: conn, slots: NewLimiter(perProject)}
}

// Settings are the ClickHouse settings of a read with these limits. One map
// carries all of them: a second WithSettings replaces the first.
func Settings(l Limits, comment string) clickhouse.Settings {
	s := clickhouse.Settings{
		"max_execution_time":    int(l.MaxExecution.Seconds()),
		"timeout_overflow_mode": "throw",
		"max_rows_to_read":      l.MaxRowsRead,
		"read_overflow_mode":    "throw",
		"max_result_rows":       l.MaxResult,
		"result_overflow_mode":  "throw",
		"readonly":              2,
		"log_comment":           comment,
	}
	if l.MaxBytesRead > 0 {
		s["max_bytes_to_read"] = l.MaxBytesRead
	}
	return s
}

// QuotaKey is the ClickHouse quota key of a read of project: a quota KEYED
// BY client_key on the APILens user then limits each project on its own,
// across every replica (deploy/README.md).
func QuotaKey(project uuid.UUID) clickhouse.QueryOption {
	if project == uuid.Nil {
		return func(*clickhouse.QueryOptions) error { return nil }
	}
	return clickhouse.WithQuotaKey(project.String())
}

// Context is ctx with the settings, query id and deadline of a read tagged t.
// It is for hand-written reads that stay outside the engine. The context
// carries one query id, so it serves one query at a time: ClickHouse refuses
// a second running query with the same id.
func Context(ctx context.Context, t Tags) (context.Context, context.CancelFunc, string) {
	l, ok := DefaultLimits[t.Workload]
	if !ok {
		l = DefaultLimits[Interactive]
	}
	id := uuid.NewString()
	ctx = clickhouse.Context(ctx, clickhouse.WithQueryID(id), clickhouse.WithSettings(Settings(l, t.Comment())), QuotaKey(t.Project))
	ctx, cancel := context.WithTimeout(ctx, l.Timeout)
	return ctx, cancel, id
}

// Result is the rows of a read, column by column.
type Result struct {
	QueryID string
	Columns []string
	Rows    [][]any
}

// Query runs sql with args under t's workload and scans every row into Go
// values of the column types ClickHouse reports.
func (e *Executor) Query(ctx context.Context, t Tags, sql string, args ...any) (*Result, error) {
	if e == nil || e.conn == nil {
		return nil, errors.New("exec: no ClickHouse connection")
	}
	if t.Project == uuid.Nil {
		return nil, errors.New("exec: a read needs its project")
	}
	release, err := e.slots.Acquire(ctx, t.Project)
	if err != nil {
		return nil, err
	}
	defer release()
	qctx, cancel, id := Context(ctx, t)
	defer cancel()
	done := make(chan struct{})
	defer close(done)
	go e.killOnCancel(qctx, done, id)

	rows, err := e.conn.Query(qctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("query %s: %w", id, err)
	}
	defer func() { _ = rows.Close() }()
	types := rows.ColumnTypes()
	out := &Result{QueryID: id, Columns: rows.Columns()}
	for rows.Next() {
		dest := make([]any, len(types))
		for i, ct := range types {
			dest[i] = reflect.New(ct.ScanType()).Interface()
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("query %s: %w", id, err)
		}
		row := make([]any, len(dest))
		for i, d := range dest {
			row[i] = reflect.ValueOf(d).Elem().Interface()
		}
		out.Rows = append(out.Rows, row)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("query %s: %w", id, err)
	}
	return out, nil
}

// killOnCancel kills the server-side query when the read's context ends
// before it finished.
func (e *Executor) killOnCancel(ctx context.Context, done <-chan struct{}, id string) {
	select {
	case <-done:
		return
	case <-ctx.Done():
	}
	select {
	case <-done:
		return
	default:
	}
	// The read's own context has ended, so the kill gets a fresh one.
	kctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	_ = e.conn.Exec(kctx, "KILL QUERY WHERE query_id = ? ASYNC", id)
}
