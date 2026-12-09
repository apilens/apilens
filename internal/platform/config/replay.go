package config

import (
	"errors"
	"fmt"
	"strings"
)

// Where the payloads of session replay segments are kept (ADR 0021).
const (
	// ReplayBackendClickHouse keeps the payload in rum_replay_segments.
	ReplayBackendClickHouse = "clickhouse"
	// ReplayBackendS3 keeps it in a bucket of an S3-compatible object store.
	ReplayBackendS3 = "s3"
)

// ReplayConfig configures session replay (ADR 0020).
type ReplayConfig struct {
	Storage ReplayStorageConfig `koanf:"storage"`
}

// ReplayStorageConfig says where the recorder events of a replay segment are
// kept. The segment's metadata row is in ClickHouse either way.
type ReplayStorageConfig struct {
	// Backend is clickhouse (the default) or s3.
	Backend string         `koanf:"backend"`
	S3      ReplayS3Config `koanf:"s3"`
}

// ReplayS3Config names a bucket of an S3-compatible object store: Amazon S3,
// Google Cloud Storage (its interoperability endpoint), Cloudflare R2, MinIO.
type ReplayS3Config struct {
	// Endpoint is the host, with a port when it is not the scheme's own:
	// s3.amazonaws.com, storage.googleapis.com, minio:9000. No scheme.
	Endpoint string `koanf:"endpoint"`
	Region   string `koanf:"region"`
	Bucket   string `koanf:"bucket"`
	// Prefix is put before every object key, so one bucket can be shared.
	Prefix string `koanf:"prefix"`
	// AccessKeyID and SecretAccessKey are static credentials. Both empty
	// means the credentials of the environment: the AWS_* variables, then
	// the instance or workload role.
	AccessKeyID     string `koanf:"access_key_id"`
	SecretAccessKey string `koanf:"secret_access_key"`
	// Insecure talks plain HTTP: a MinIO on the same network.
	Insecure bool `koanf:"insecure"`
	// PathStyle addresses the bucket in the path, not in the host name;
	// MinIO and most self-hosted stores need it.
	PathStyle bool `koanf:"path_style"`
}

// ObjectStore reports whether replay payloads go to an object store.
func (r ReplayStorageConfig) ObjectStore() bool { return r.Backend == ReplayBackendS3 }

func (c *Config) validateReplay() []error {
	var errs []error
	st := c.Replay.Storage
	switch st.Backend {
	case ReplayBackendClickHouse:
		return nil
	case ReplayBackendS3:
	default:
		return []error{fmt.Errorf("replay.storage.backend %q: want clickhouse|s3", st.Backend)}
	}
	s3 := st.S3
	if s3.Endpoint == "" {
		errs = append(errs, errors.New("replay.storage.s3.endpoint is required when replay.storage.backend is s3 (set APILENS_REPLAY__STORAGE__S3__ENDPOINT)"))
	}
	if strings.Contains(s3.Endpoint, "://") || strings.Contains(s3.Endpoint, "/") {
		errs = append(errs, fmt.Errorf("replay.storage.s3.endpoint %q: want a host with an optional port, no scheme and no path", s3.Endpoint))
	}
	if s3.Bucket == "" {
		errs = append(errs, errors.New("replay.storage.s3.bucket is required when replay.storage.backend is s3 (set APILENS_REPLAY__STORAGE__S3__BUCKET)"))
	}
	if (s3.AccessKeyID == "") != (s3.SecretAccessKey == "") {
		errs = append(errs, errors.New("replay.storage.s3.access_key_id and replay.storage.s3.secret_access_key must be set together, or both left empty"))
	}
	if p := s3.Prefix; strings.HasPrefix(p, "/") || strings.Contains(p, "//") || strings.Contains(p, "..") {
		errs = append(errs, fmt.Errorf("replay.storage.s3.prefix %q: want a relative path such as replays", p))
	}
	return errs
}
