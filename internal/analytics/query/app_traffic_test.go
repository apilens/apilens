package query

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/ingest"
)

// The Apps list's "running now": live instances summed over the heartbeat rows, and the releases
// they run per environment; rows without live instances add nothing.
func TestAppReportingsLiveReleases(t *testing.T) {
	now := time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)
	app := uuid.New()
	rows := []db.ListProjectAppHeartbeatsRow{
		{AppID: app, Environment: "production", SdkName: "apilenss", SdkVersion: "0.6.1", Release: "1.4.2", LastSeenAt: now.Add(-10 * time.Second), Instances: 3, LiveInstances: 3},
		{AppID: app, Environment: "production", SdkName: "apilenss", SdkVersion: "0.6.1", Release: "1.4.1", LastSeenAt: now.Add(-30 * time.Second), Instances: 2, LiveInstances: 1},
		// A laptop's environment used once, weeks ago: left out.
		{AppID: app, Environment: "development", SdkName: "apilenss", SdkVersion: "0.6.1", Release: "", LastSeenAt: now.Add(-20 * 24 * time.Hour), Instances: 1},
		{AppID: app, Environment: "staging", SdkName: "apilenss", SdkVersion: "0.6.1", Release: "1.5.0", LastSeenAt: now.Add(-3 * time.Hour), Instances: 1},
	}
	rep := appReportings(rows, now)[app]
	if rep == nil {
		t.Fatal("no reporting for the app")
	}
	if rep.LiveInstances != 4 {
		t.Errorf("live instances = %d, want 4", rep.LiveInstances)
	}
	want := []AppRunningRelease{
		{Environment: "production", Release: "1.4.1", LiveInstances: 1},
		{Environment: "production", Release: "1.4.2", LiveInstances: 3},
	}
	if len(rep.Releases) != len(want) {
		t.Fatalf("releases = %+v", rep.Releases)
	}
	for i := range want {
		if rep.Releases[i] != want[i] {
			t.Errorf("releases[%d] = %+v, want %+v", i, rep.Releases[i], want[i])
		}
	}
	if rep.Status != StatusReporting {
		t.Errorf("status = %q", rep.Status)
	}
	var envs []string
	for _, e := range rep.Environments {
		envs = append(envs, e.Environment)
	}
	if len(envs) != 2 || envs[0] != "production" || envs[1] != "staging" {
		t.Errorf("environments = %v, want production and staging", envs)
	}
}

// Old SDK counts only running instances; a stopped app keeps its newest environment however old.
func TestAppReportingsOutdatedLiveOnly(t *testing.T) {
	now := time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)
	app := uuid.New()
	rows := []db.ListProjectAppHeartbeatsRow{
		{AppID: app, Environment: "production", SdkName: "apilenss", SdkVersion: "0.1.0", Release: "1.0.0", LastSeenAt: now.Add(-time.Hour), Instances: 12},
		{AppID: app, Environment: "production", SdkName: "apilenss", SdkVersion: "0.1.0", Release: "1.1.0", LastSeenAt: now.Add(-10 * time.Second), Instances: 2, LiveInstances: 1},
	}
	rep := appReportings(rows, now)[app]
	if len(rep.SDKs) != 1 || rep.SDKs[0].OutdatedInstances != 1 {
		t.Fatalf("sdks = %+v, want 1 outdated live instance", rep.SDKs)
	}
	old := []db.ListProjectAppHeartbeatsRow{{AppID: app, Environment: "staging", SdkName: "apilenss", SdkVersion: "0.6.1", LastSeenAt: now.Add(-40 * 24 * time.Hour), Instances: 1}}
	if rep := appReportings(old, now)[app]; len(rep.Environments) != 1 || rep.Status != StatusSilent {
		t.Errorf("stopped app = %+v", rep)
	}
}

type fakeIngestUsage struct {
	fakeIngestStats
	rejectedBy map[string]int64
}

func (f *fakeIngestUsage) AppUsage(_ context.Context, _ uuid.UUID, days []time.Time) ([]ingest.AppUsage, error) {
	out := make([]ingest.AppUsage, len(days))
	out[0].RejectedBy = f.rejectedBy
	return out, nil
}

func (f *fakeIngestUsage) ProjectBytes(_ context.Context, _ uuid.UUID, days []time.Time) ([]int64, error) {
	return make([]int64, len(days)), nil
}

// Refused records by reason, the inbound filters' part counted apart.
func TestAppIngestTodayReasons(t *testing.T) {
	now := time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)
	app := uuid.New()
	reader := &fakeIngestUsage{
		fakeIngestStats: fakeIngestStats{app: app, byDay: map[string]ingest.Counts{"2027-01-01": {Accepted: 900, Rejected: 130}}},
		rejectedBy:      map[string]int64{"filtered_health_checks": 100, "records_per_minute": 20, "filtered_bots": 10},
	}
	got, err := NewService(nil, nil).WithIngestStats(reader).appIngestToday(context.Background(), app, now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Filtered != 110 {
		t.Errorf("filtered = %d, want 110", got.Filtered)
	}
	want := []RejectedRecords{{"filtered_health_checks", 100}, {"records_per_minute", 20}, {"filtered_bots", 10}}
	if len(got.RejectedByReason) != len(want) {
		t.Fatalf("by reason = %+v", got.RejectedByReason)
	}
	for i := range want {
		if got.RejectedByReason[i] != want[i] {
			t.Errorf("by reason[%d] = %+v, want %+v", i, got.RejectedByReason[i], want[i])
		}
	}
}

// Today's refused and SDK-dropped records, with the reason behind most drops.
func TestAppIngestToday(t *testing.T) {
	now := time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)
	app := uuid.New()
	reader := &fakeIngestDrops{
		fakeIngestStats: fakeIngestStats{app: app, byDay: map[string]ingest.Counts{"2027-01-01": {Accepted: 900, Rejected: 12}}},
		drops: map[string][]ingest.SDKDrop{"2027-01-01": {
			{SDKDropKey: ingest.SDKDropKey{Signal: "requests", Reason: "queue_full"}, Records: 30},
			{SDKDropKey: ingest.SDKDropKey{Signal: "logs", Reason: "queue_full"}, Records: 10},
			{SDKDropKey: ingest.SDKDropKey{Signal: "requests", Reason: "retries_exhausted"}, Records: 25},
		}},
	}
	s := NewService(nil, nil).WithIngestStats(reader)
	got, err := s.appIngestToday(context.Background(), app, now)
	if err != nil {
		t.Fatal(err)
	}
	if got.Accepted != 900 || got.Rejected != 12 || got.SDKDropped != 65 || got.DropReason != "queue_full" || got.Filtered != 0 || len(got.RejectedByReason) != 0 {
		t.Errorf("ingest today = %+v", *got)
	}

	// Without a drop reader (or drops) the reason stays empty.
	s = NewService(nil, nil).WithIngestStats(&reader.fakeIngestStats)
	got, err = s.appIngestToday(context.Background(), app, now)
	if err != nil {
		t.Fatal(err)
	}
	if got.SDKDropped != 0 || got.DropReason != "" || got.Rejected != 12 {
		t.Errorf("ingest today without drops = %+v", *got)
	}
}
