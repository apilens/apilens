package incidents_test

import (
	"context"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/incidents"
)

type failureStore struct {
	rules        []db.ListIncidentRuleCriteriaRow
	alerts       []db.ListIncidentAlertsRow
	fingerprints []string
}

func (s failureStore) ListIncidentRuleCriteria(context.Context, *uuid.UUID) ([]db.ListIncidentRuleCriteriaRow, error) {
	return s.rules, nil
}

func (s failureStore) ListIncidentAlerts(context.Context, *uuid.UUID) ([]db.ListIncidentAlertsRow, error) {
	return s.alerts, nil
}

func (s failureStore) ListServerCausedResponseFingerprints(context.Context, db.ListServerCausedResponseFingerprintsParams) ([]string, error) {
	return s.fingerprints, nil
}

func detectorAlert(key string, baseline float64) db.ListIncidentAlertsRow {
	return db.ListIncidentAlertsRow{Kind: "detector", Detector: &key, Baseline: &baseline}
}

func burstAlert(endpoint string) db.ListIncidentAlertsRow {
	a := detectorAlert("client_error_burst", 0)
	a.Endpoint = &endpoint
	return a
}

// TestFailureForDetectorIncidents: what hurts a Consumer follows the Detector
// that raised the Incident, not every 4xx and 5xx.
func TestFailureForDetectorIncidents(t *testing.T) {
	disk := []string{"8f1c0a7d2b3e4f50"}
	for _, tt := range []struct {
		name  string
		store failureStore
		want  incidents.Failure
	}{
		{"error burn is server failures and server-caused 4xx", failureStore{alerts: []db.ListIncidentAlertsRow{detectorAlert("error_burn", 0)}, fingerprints: disk},
			incidents.Failure{StatusFrom: 500, ServerCaused: disk}},
		{"a new Issue is server failures too", failureStore{alerts: []db.ListIncidentAlertsRow{detectorAlert("new_issue", 0)}, fingerprints: disk},
			incidents.Failure{StatusFrom: 500, ServerCaused: disk}},
		{"an escalation is server failures too", failureStore{alerts: []db.ListIncidentAlertsRow{detectorAlert("issue_escalation", 0)}, fingerprints: disk},
			incidents.Failure{StatusFrom: 500, ServerCaused: disk}},
		{"client error burst is 4xx on its endpoints only", failureStore{alerts: []db.ListIncidentAlertsRow{burstAlert("POST /uploads"), burstAlert("GET /files/{id}")}, fingerprints: disk},
			incidents.Failure{BurstEndpoints: []incidents.Endpoint{{Method: "GET", Path: "/files/{id}"}, {Method: "POST", Path: "/uploads"}}}},
		{"client error burst without an endpoint is every 4xx", failureStore{alerts: []db.ListIncidentAlertsRow{detectorAlert("client_error_burst", 0)}},
			incidents.Failure{StatusFrom: 400, StatusTo: 499}},
		{"latency regression is responses slower than twice the baseline", failureStore{alerts: []db.ListIncidentAlertsRow{detectorAlert("latency_regression", 120)}},
			incidents.Failure{SlowerThanMs: 240}},
		{"error burn beside a client error burst adds the burst's 4xx", failureStore{alerts: []db.ListIncidentAlertsRow{detectorAlert("error_burn", 0), detectorAlert("error_burn", 0), burstAlert("POST /uploads")}, fingerprints: disk},
			incidents.Failure{StatusFrom: 500, ServerCaused: disk, BurstEndpoints: []incidents.Endpoint{{Method: "POST", Path: "/uploads"}}}},
		{"traffic drop keeps every 4xx and 5xx", failureStore{alerts: []db.ListIncidentAlertsRow{detectorAlert("traffic_drop", 0)}},
			incidents.Failure{StatusFrom: 400}},
		{"a rule decides for its own Alerts", failureStore{
			alerts: []db.ListIncidentAlertsRow{{Kind: "threshold"}}, rules: []db.ListIncidentRuleCriteriaRow{{Metric: "server_errors", Threshold: 1}}},
			incidents.Failure{StatusFrom: 500}},
		{"an Incident without Alerts counts every 4xx and 5xx", failureStore{}, incidents.Failure{StatusFrom: 400}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := incidents.FailureForIncident(context.Background(), tt.store, uuid.New(), uuid.New(), []uuid.UUID{uuid.New()})
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("Failure = %+v, want %+v", got, tt.want)
			}
		})
	}
}
