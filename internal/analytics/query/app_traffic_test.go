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
	if *got != (AppIngestToday{Accepted: 900, Rejected: 12, SDKDropped: 65, DropReason: "queue_full"}) {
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
