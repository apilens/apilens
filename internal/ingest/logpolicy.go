package ingest

import (
	"context"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/logpolicy"
	"github.com/apilens/apilens/internal/pipeline"
)

// LogPolicySource returns the application log policy of an app;
// *privacy.Resolver satisfies it, so the policy is cached and refreshed
// with the privacy policy. WithPrivacy picks it up when the source has it.
type LogPolicySource interface {
	LogPolicy(ctx context.Context, projectID, appID uuid.UUID) (logpolicy.Policy, error)
}

// dropByLogPolicy returns the rows the apps' log policies store and counts
// the others per app and level as dropped. Dropped lines are not rejected:
// the SDK has nothing to retry. The ingest quota was charged for the whole
// call before this. A policy that cannot be read stores every row.
func (e *Edge) dropByLogPolicy(ctx context.Context, projectID uuid.UUID, rows []pipeline.LogRow, t tally) []pipeline.LogRow {
	if e.logPolicy == nil || len(rows) == 0 {
		return rows
	}
	policies := map[uuid.UUID]logpolicy.Policy{}
	kept := rows[:0:0]
	for _, row := range rows {
		pol, ok := policies[row.AppID]
		if !ok {
			var err error
			if pol, err = e.logPolicy.LogPolicy(ctx, projectID, row.AppID); err != nil {
				e.logger.Error("log policy unavailable; storing every line", "error", err)
				pol = logpolicy.Policy{}
			}
			policies[row.AppID] = pol
		}
		if pol.Drops(row.Level, row.LoggerName, row.Message) {
			t.drop(row.AppID, row.Level, 1)
			e.records.WithLabelValues("logs", "dropped").Inc()
			continue
		}
		kept = append(kept, row)
	}
	return kept
}
