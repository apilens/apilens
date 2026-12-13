package config

import (
	"strings"
	"testing"
)

func TestReplayScrub(t *testing.T) {
	cfg, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if sc := cfg.Replay.Scrub; !sc.Enabled || len(sc.PatternList()) != 0 {
		t.Fatalf("default replay.scrub = %+v, want enabled with no patterns", sc)
	}

	// A comma inside a pattern survives the environment.
	cfg, err = Load("", []string{kekEnv, `APILENS_REPLAY__SCRUB__PATTERNS=cust_[0-9]{8,12}  tok-\w+`}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Replay.Scrub.PatternList(); len(got) != 2 || got[0] != "cust_[0-9]{8,12}" || got[1] != `tok-\w+` {
		t.Fatalf("patterns = %q", got)
	}

	for _, tt := range []struct {
		name string
		env  []string
		want string
	}{
		{"does not compile", []string{"APILENS_REPLAY__SCRUB__PATTERNS=cust_[0-9"}, "replay.scrub.patterns"},
		{"matches the empty string", []string{"APILENS_REPLAY__SCRUB__PATTERNS=[0-9]*"}, "matches the empty string"},
		{"patterns while off", []string{"APILENS_REPLAY__SCRUB__ENABLED=false", "APILENS_REPLAY__SCRUB__PATTERNS=tok-[a-z]+"}, "would not be applied"},
	} {
		if _, err := Load("", append([]string{kekEnv}, tt.env...), nil); err == nil || !strings.Contains(err.Error(), tt.want) {
			t.Errorf("%s: err = %v, want it to mention %q", tt.name, err, tt.want)
		}
	}
	if cfg, err := Load("", []string{kekEnv, "APILENS_REPLAY__SCRUB__ENABLED=false"}, nil); err != nil || cfg.Replay.Scrub.Enabled {
		t.Errorf("scrub off: %v, %+v", err, cfg.Replay.Scrub)
	}
}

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
	// With the ClickHouse backend the S3 settings count only once they name
	// a bucket: it is then still read from.
	if _, err := Load("", []string{kekEnv, "APILENS_REPLAY__STORAGE__S3__ACCESS_KEY_ID=k"}, nil); err != nil {
		t.Errorf("a stray s3 setting with the clickhouse backend: %v", err)
	}
	back := append([]string{kekEnv, "APILENS_REPLAY__STORAGE__BACKEND=clickhouse"}, s3[2:]...)
	cfg, err = Load("", back, nil)
	if err != nil || cfg.Replay.Storage.ObjectStore() || !cfg.Replay.Storage.S3.Configured() {
		t.Errorf("clickhouse backend with a bucket kept: %+v, %v", cfg.Replay.Storage, err)
	}
	if _, err := Load("", append(back, "APILENS_REPLAY__STORAGE__S3__ACCESS_KEY_ID=k"), nil); err == nil {
		t.Error("a bucket kept for reading with a key and no secret was accepted")
	}
}
