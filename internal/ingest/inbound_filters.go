package ingest

import (
	"context"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// FilterSource returns the compiled inbound filters of a project;
// *inboundfilters.Resolver satisfies it.
type FilterSource interface {
	Matcher(ctx context.Context, projectID uuid.UUID) (*inboundfilters.Matcher, error)
}

// WithInboundFilters makes the edge drop the request records a project's
// inbound filters match, before quota, storage and the accepted counters.
// Without it nothing is filtered.
func (e *Edge) WithInboundFilters(src FilterSource) *Edge {
	e.filters = src
	return e
}

// matcher returns the project's filters. It fails open: filters only drop
// noise, so when they cannot be read every record is kept (and the outage
// logged) rather than the batch refused.
func (e *Edge) matcher(ctx context.Context, projectID uuid.UUID) *inboundfilters.Matcher {
	if e.filters == nil {
		return nil
	}
	m, err := e.filters.Matcher(ctx, projectID)
	if err != nil {
		e.logger.Warn("inbound filters unavailable; nothing filtered", "project_id", projectID, "error", err)
		return nil
	}
	return m
}

// filterRequests drops the records the project's inbound filters match and
// counts them per app and reason (the rejected:<reason> counters, reasons
// inboundfilters.Reasons) and in apilens_ingest_filtered_total. It returns
// the records kept, in order.
func (e *Edge) filterRequests(ctx context.Context, projectID uuid.UUID, recs []requestRecord, t tally) []requestRecord {
	m := e.matcher(ctx, projectID)
	if m.Empty() {
		return recs
	}
	kept := recs[:0:0]
	var dropped map[string][]string // reason -> app identifiers
	for _, rec := range recs {
		reason := m.Match(inboundfilters.Request{Path: rec.Path, RawPath: rec.RawPath, UserAgent: rec.UserAgent, IP: rec.IPAddress})
		if reason == "" {
			kept = append(kept, rec)
			continue
		}
		if dropped == nil {
			dropped = map[string][]string{}
		}
		dropped[reason] = append(dropped[reason], rec.AppID)
	}
	for _, reason := range inboundfilters.Reasons {
		idents := dropped[reason]
		if len(idents) == 0 {
			continue
		}
		e.filtered.WithLabelValues(reason).Add(float64(len(idents)))
		e.records.WithLabelValues("requests", "filtered").Add(float64(len(idents)))
		e.countRejected(ctx, projectID, idents, reason, t)
	}
	return kept
}

// filterRequestRow reports whether a request derived from an OTLP server
// span is dropped by m. Derived requests are not counted as records (the
// span is), so only apilens_ingest_filtered_total counts them.
func (e *Edge) filterRequestRow(m *inboundfilters.Matcher, row *pipeline.RequestRow) bool {
	if m.Empty() {
		return false
	}
	reason := m.Match(inboundfilters.Request{Path: row.Path, RawPath: row.RawPath, UserAgent: row.UserAgent, IP: row.IPAddress})
	if reason == "" {
		return false
	}
	e.filtered.WithLabelValues(reason).Inc()
	return true
}
