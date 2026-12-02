package query

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/llmprice"
)

// The pricing of LLM calls (ADR 0011, plan P9.1): the embedded catalog plus
// the project's own overrides, loaded per project and cached briefly. Every
// read that prices calls gets its Pricer from llmPricer, so the overview,
// models, calls, sessions, request drawer and Consumers agree.

// priceOverrideReader lists a project's overrides; *db.Queries satisfies
// it. A Catalog without it applies none (list prices only).
type priceOverrideReader interface {
	ListLlmPriceOverrides(ctx context.Context, projectID uuid.UUID) ([]db.LlmPriceOverride, error)
}

// priceOverrideTTL bounds how long another replica's override change takes
// to show; a change made through this process shows at once.
const priceOverrideTTL = 30 * time.Second

// priceOverrideErrTTL is how long a failed read of the overrides is kept,
// so an outage costs one read per project every few seconds, not one per
// request.
const priceOverrideErrTTL = 5 * time.Second

// priceOverrideCache holds each project's overrides for priceOverrideTTL
// (a failed read for priceOverrideErrTTL). Each project has a generation,
// set by every invalidation from one process-wide counter that only grows
// (so a generation never repeats, even after its entry is pruned): a fill whose read began before a write (it
// took the generation first) is dropped, so a replica never caches the rows
// it read just before its own write. Entries older than the TTL are pruned
// as the cache grows, so it holds the projects read recently, not every
// project ever read.
type priceOverrideCache struct {
	mu   sync.Mutex
	next uint64 // the last generation handed out, process-wide
	m    map[uuid.UUID]cachedOverrides
	gen  map[uuid.UUID]generation
}

type cachedOverrides struct {
	list     []llmprice.Override
	degraded bool
	at       time.Time
	ttl      time.Duration
}

type generation struct {
	n  uint64
	at time.Time
}

// pruneAbove is the cache size past which a put prunes stale entries.
const pruneAbove = 256

func (c *priceOverrideCache) get(project uuid.UUID, now time.Time) (cachedOverrides, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.m[project]
	if !ok || now.Sub(e.at) >= e.ttl || now.Before(e.at) {
		return cachedOverrides{}, false
	}
	return e, true
}

// generation is the project's generation, taken before reading its rows.
func (c *priceOverrideCache) generation(project uuid.UUID) uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.gen[project].n
}

// put caches rows read at generation gen, unless an invalidation came since.
func (c *priceOverrideCache) put(project uuid.UUID, list []llmprice.Override, now time.Time, gen uint64) {
	c.fill(project, cachedOverrides{list: list, at: now, ttl: priceOverrideTTL}, gen)
}

func (c *priceOverrideCache) fill(project uuid.UUID, e cachedOverrides, gen uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.gen[project].n != gen {
		return
	}
	if c.m == nil {
		c.m = map[uuid.UUID]cachedOverrides{}
	}
	if len(c.m) >= pruneAbove {
		c.pruneLocked(e.at)
	}
	c.m[project] = e
}

// invalidate drops a project's overrides, after a write.
func (c *priceOverrideCache) invalidate(project uuid.UUID) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.m, project)
	if c.gen == nil {
		c.gen = map[uuid.UUID]generation{}
	}
	if len(c.gen) >= pruneAbove {
		c.pruneLocked(time.Now())
	}
	c.next++
	c.gen[project] = generation{n: c.next, at: time.Now()}
}

// prune drops the entries and generations older than priceOverrideTTL. A
// read still in flight on a pruned generation sees it change and does not
// cache its rows, which is safe.
func (c *priceOverrideCache) prune(now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.pruneLocked(now)
}

func (c *priceOverrideCache) pruneLocked(now time.Time) {
	for p, e := range c.m {
		if now.Sub(e.at) >= priceOverrideTTL {
			delete(c.m, p)
		}
	}
	for p, g := range c.gen {
		if now.Sub(g.at) >= priceOverrideTTL {
			delete(c.gen, p)
		}
	}
}

// llmPricer is the Pricer of a project: the catalog and its overrides. A
// row that cannot be read is skipped (logged once) and the others apply;
// when the overrides cannot be read at all (Postgres down), calls price at
// the list price, the failure is kept briefly so it is not re-read on every
// request, and the read is logged. Either way the Pricer is Degraded, which
// AI reads report as pricing_degraded.
func (s *Service) llmPricer(ctx context.Context, project uuid.UUID) (*llmprice.Pricer, error) {
	pr := &llmprice.Pricer{Catalog: priceCatalog()}
	store, ok := s.catalog.(priceOverrideReader)
	if !ok {
		return pr, nil
	}
	now := time.Now()
	if e, ok := s.priceOverrides.get(project, now); ok {
		pr.Overrides, pr.Degraded = e.list, e.degraded
		return pr, nil
	}
	gen := s.priceOverrides.generation(project)
	rows, err := store.ListLlmPriceOverrides(ctx, project)
	if err != nil {
		slog.WarnContext(ctx, "llm price overrides unavailable; pricing at list price", "project_id", project, "error", err)
		s.priceOverrides.fill(project, cachedOverrides{degraded: true, at: now, ttl: priceOverrideErrTTL}, gen)
		pr.Degraded = true
		return pr, nil
	}
	list, bad := llmprice.LoadOverrides(storedOverrides(rows))
	for _, b := range bad {
		if llmprice.FirstReport(b.ID) {
			slog.WarnContext(ctx, "llm price override cannot be read; skipped", "project_id", project, "override_id", b.ID, "error", b.Err)
		}
	}
	s.priceOverrides.fill(project, cachedOverrides{list: list, degraded: len(bad) > 0, at: now, ttl: priceOverrideTTL}, gen)
	pr.Overrides, pr.Degraded = list, len(bad) > 0
	return pr, nil
}

// storedOverrides are the rows as llmprice reads them.
func storedOverrides(rows []db.LlmPriceOverride) []llmprice.StoredOverride {
	out := make([]llmprice.StoredOverride, len(rows))
	for i, r := range rows {
		out[i] = llmprice.StoredOverride{ID: r.ID.String(), Provider: r.Provider, Model: r.Model, Operation: r.Operation, Kind: r.Kind,
			DiscountPct: r.DiscountPct, Rates: r.Rates, EffectiveFrom: r.EffectiveFrom.Time, UpdatedAt: r.UpdatedAt}
	}
	return out
}

// priceSegment is the SQL of the price period a row of ts falls in: 0
// before the first override boundary, i after the i-th; "" when the pricer
// has no boundary (every row prices alike). Boundaries are whole UTC days,
// so an hourly rollup bucket never straddles one. They are inlined as Unix
// seconds (computed here, never input).
func priceSegment(pr *llmprice.Pricer, ts string) (string, []time.Time) {
	bounds := pr.Boundaries()
	if len(bounds) == 0 {
		return "", nil
	}
	terms := make([]string, 0, 2*len(bounds)+1)
	for i, b := range bounds {
		terms = append(terms, fmt.Sprintf("toUnixTimestamp(%s) < %d", ts, b.Unix()), fmt.Sprintf("%d", i))
	}
	terms = append(terms, fmt.Sprintf("%d", len(bounds)))
	return "toUInt32(multiIf(" + strings.Join(terms, ", ") + "))", bounds
}

// segmentStart is when price period seg starts (the zero time for the first).
func segmentStart(bounds []time.Time, seg uint32) time.Time {
	if seg == 0 || int(seg) > len(bounds) {
		return time.Time{}
	}
	return bounds[seg-1]
}
