package config

import (
	"strings"
	"testing"
)

func TestReplayStorage(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if st := cfg.Replay.Storage; st.Backend != ReplayBackendClickHouse || st.ObjectStore() || st.S3.Prefix != "replays" {
		t.Fatalf("default replay.storage = %+v, want clickhouse with prefix replays", st)
	}

	s3 := []string{kekEnv, "APILENS_REPLAY__STORAGE__BACKEND=s3", "APILENS_REPLAY__STORAGE__S3__ENDPOINT=minio:9000",
		"APILENS_REPLAY__STORAGE__S3__BUCKET=apilens", "APILENS_REPLAY__STORAGE__S3__INSECURE=true", "APILENS_REPLAY__STORAGE__S3__PATH_STYLE=true"}
	cfg, err = Load("", s3, nil)
	if err != nil {
		t.Fatalf("s3 with the environment's credentials: %v", err)
	}
	if st := cfg.Replay.Storage; !st.ObjectStore() || st.S3.Endpoint != "minio:9000" || st.S3.Bucket != "apilens" || !st.S3.Insecure || !st.S3.PathStyle {
		t.Fatalf("replay.storage = %+v", st)
	}

	for _, tt := range []struct {
		name string
		env  []string
		want string
	}{
		{"unknown backend", []string{"APILENS_REPLAY__STORAGE__BACKEND=gcs"}, "replay.storage.backend"},
		{"s3 without endpoint", []string{"APILENS_REPLAY__STORAGE__BACKEND=s3", "APILENS_REPLAY__STORAGE__S3__BUCKET=b"}, "replay.storage.s3.endpoint is required"},
		{"s3 without bucket", []string{"APILENS_REPLAY__STORAGE__BACKEND=s3", "APILENS_REPLAY__STORAGE__S3__ENDPOINT=h"}, "replay.storage.s3.bucket is required"},
		{"endpoint with scheme", append(s3[1:], "APILENS_REPLAY__STORAGE__S3__ENDPOINT=https://s3.amazonaws.com"), "no scheme"},
		{"key without secret", append(s3[1:], "APILENS_REPLAY__STORAGE__S3__ACCESS_KEY_ID=k"), "must be set together"},
		{"absolute prefix", append(s3[1:], "APILENS_REPLAY__STORAGE__S3__PREFIX=/replays"), "replay.storage.s3.prefix"},
	} {
		_, err := Load("", append([]string{kekEnv}, tt.env...), nil)
		if err == nil || !strings.Contains(err.Error(), tt.want) {
			t.Errorf("%s: err = %v, want one naming %q", tt.name, err, tt.want)
		}
	}
	// The S3 settings are not checked while the backend is ClickHouse.
	if _, err := Load("", []string{kekEnv, "APILENS_REPLAY__STORAGE__S3__ACCESS_KEY_ID=k"}, nil); err != nil {
		t.Errorf("s3 settings with the clickhouse backend: %v", err)
	}
}
