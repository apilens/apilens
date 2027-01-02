package ingest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/valkey-io/valkey-go"

	"github.com/apilens/apilens/internal/controlplane/apikeys"
	"github.com/apilens/apilens/internal/platform/config"
)

// Rejection reasons, the `reason` label of apilens_ingest_rejected_total.
const (
	ReasonRecordsPerMinute = "records_per_minute"
	ReasonBytesPerDay      = "bytes_per_day"
	// ReasonKeyRecordsPerMinute is the API key's own rate limit
	// (api_keys.rate_limit_per_minute, or ingest.rum.key_events_per_minute
	// for a browser key without one).
	ReasonKeyRecordsPerMinute = "key_records_per_minute"
	// ReasonIPRecordsPerMinute is the per client IP limit of browser data
	// (ingest.rum.events_per_ip_per_minute).
	ReasonIPRecordsPerMinute = "ip_records_per_minute"
)

// Charge is one batch to admit: its records and decompressed bytes, charged
// to the project and, when the key has a rate limit, to the key, and when
// a client limit is set, to the client IP.
type Charge struct {
	ProjectID uuid.UUID
	// ProjectRecordsPerMinute and ProjectBytesPerDay are the project's own
	// limits (apikeys.Principal.Quota*); nil uses the quota's default, 0
	// means unlimited.
	ProjectRecordsPerMinute, ProjectBytesPerDay *int64
	// KeyID and KeyRecordsPerMinute are the API key's rate limit; 0 means
	// the key has none.
	KeyID               uuid.UUID
	KeyRecordsPerMinute int64
	// IP and IPRecordsPerMinute are the client's rate limit (browser data);
	// 0 means none. IP is stored hashed.
	IP                 string
	IPRecordsPerMinute int64
	Records, Bytes     int64
}

// Quota admits a batch against a project's ingest limits and its API key's
// rate limit.
type Quota interface {
	// Admit charges the batch to every limit that applies. When it does not
	// fit, nothing is charged and the decision says which limit refused it
	// and when it would fit.
	Admit(ctx context.Context, c Charge) (QuotaDecision, error)
}

// QuotaDecision is the outcome of one Admit call.
type QuotaDecision struct {
	Allowed bool
	// Reason is the refusing limit (ReasonRecordsPerMinute, ReasonBytesPerDay,
	// ReasonKeyRecordsPerMinute).
	Reason string
	// RetryAfter is how long until the batch would fit; zero when Allowed.
	RetryAfter time.Duration
}

const quotaKeyPrefix = "apilens:ingest:quota:"

// tokenBuckets charges ARGV-described costs to every bucket in KEYS, all or
// nothing. Per key ARGV holds capacity, refill period (ms, the time to refill
// from empty) and cost. A bucket starts full and refills linearly at
// capacity/period. A cost above capacity (one OTLP export larger than the
// whole budget) is charged as the full bucket, so it waits for a full refill
// instead of never fitting. Returns {1, 0, 0} when admitted, otherwise
// {0, index of the bucket with the longest wait (1-based), wait in ms}.
// Valkey's clock is used so replicas share one timeline.
var tokenBuckets = valkey.NewLuaScript(`
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local tokens = {}
local wait, reason = 0, 0
for i = 1, #KEYS do
  local cap = tonumber(ARGV[i*3-2])
  local period = tonumber(ARGV[i*3-1])
  local cost = math.min(tonumber(ARGV[i*3]), cap)
  local h = redis.call('HMGET', KEYS[i], 'tokens', 'ts')
  local tok, ts = tonumber(h[1]), tonumber(h[2])
  if tok == nil or ts == nil then tok, ts = cap, now end
  if now > ts then tok = math.min(cap, tok + (now - ts) * cap / period) end
  tokens[i] = tok
  if tok < cost then
    local w = math.ceil((cost - tok) * period / cap)
    if w > wait then wait, reason = w, i end
  end
end
if reason > 0 then return {0, reason, wait} end
for i = 1, #KEYS do
  local period = tonumber(ARGV[i*3-1])
  local cost = math.min(tonumber(ARGV[i*3]), tonumber(ARGV[i*3-2]))
  redis.call('HSET', KEYS[i], 'tokens', string.format('%.6f', tokens[i] - cost), 'ts', string.format('%d', now))
  redis.call('PEXPIRE', KEYS[i], string.format('%d', period))
end
return {1, 0, 0}
`)

// bucket is one limit: Capacity units refilled over Period.
type bucket struct {
	reason   string
	capacity int64
	period   time.Duration
}

// ValkeyQuota enforces config.QuotaConfig, each project's own limits and
// per-key rate limits with token buckets in Valkey, so every edge replica
// shares one budget per project and per key.
type ValkeyQuota struct {
	client   valkey.Client
	defaults config.QuotaConfig
}

// NewValkeyQuota returns a quota over client whose project limits default to
// cfg. A limit of zero is not enforced.
func NewValkeyQuota(client valkey.Client, cfg config.QuotaConfig) *ValkeyQuota {
	return &ValkeyQuota{client: client, defaults: cfg}
}

// chargeBuckets returns the limits that apply to c: the project's limits
// (its own where set, else the defaults), the key's rate limit and, for
// browser data, the client IP's limit. A
// project's bucket keeps its Valkey key when its limit changes, so the
// tokens it holds carry over (capped at the new capacity).
func chargeBuckets(defaults config.QuotaConfig, c Charge) []bucket {
	limits := defaults.ForProject(c.ProjectRecordsPerMinute, c.ProjectBytesPerDay)
	var buckets []bucket
	if limits.RecordsPerMinute > 0 {
		buckets = append(buckets, bucket{ReasonRecordsPerMinute, limits.RecordsPerMinute, time.Minute})
	}
	if limits.BytesPerDay > 0 {
		buckets = append(buckets, bucket{ReasonBytesPerDay, limits.BytesPerDay, 24 * time.Hour})
	}
	if c.KeyRecordsPerMinute > 0 {
		buckets = append(buckets, bucket{ReasonKeyRecordsPerMinute, c.KeyRecordsPerMinute, time.Minute})
	}
	if c.IPRecordsPerMinute > 0 && c.IP != "" {
		buckets = append(buckets, bucket{ReasonIPRecordsPerMinute, c.IPRecordsPerMinute, time.Minute})
	}
	return buckets
}

// Admit implements Quota. The project, key and client buckets are charged
// in one script, all or nothing.
func (q *ValkeyQuota) Admit(ctx context.Context, c Charge) (QuotaDecision, error) {
	buckets := chargeBuckets(q.defaults, c)
	if len(buckets) == 0 {
		return QuotaDecision{Allowed: true}, nil
	}
	keys := make([]string, len(buckets))
	args := make([]string, 0, 3*len(buckets))
	for i, b := range buckets {
		cost, owner := c.Records, c.ProjectID.String()
		switch b.reason {
		case ReasonBytesPerDay:
			cost = c.Bytes
		case ReasonKeyRecordsPerMinute:
			owner = c.KeyID.String()
		case ReasonIPRecordsPerMinute:
			sum := sha256.Sum256([]byte(c.IP))
			owner = hex.EncodeToString(sum[:])
		}
		keys[i] = quotaKeyPrefix + b.reason + ":" + owner
		args = append(args, strconv.FormatInt(b.capacity, 10), strconv.FormatInt(b.period.Milliseconds(), 10), strconv.FormatInt(cost, 10))
	}
	v, err := tokenBuckets.Exec(ctx, q.client, keys, args).AsIntSlice()
	if err != nil {
		return QuotaDecision{}, fmt.Errorf("ingest quota: %w", err)
	}
	if len(v) != 3 {
		return QuotaDecision{}, fmt.Errorf("ingest quota: unexpected script reply %v", v)
	}
	if v[0] == 1 {
		return QuotaDecision{Allowed: true}, nil
	}
	i := int(v[1]) - 1
	if i < 0 || i >= len(buckets) {
		return QuotaDecision{}, fmt.Errorf("ingest quota: unexpected bucket index %d", v[1])
	}
	return QuotaDecision{Reason: buckets[i].reason, RetryAfter: time.Duration(v[2]) * time.Millisecond}, nil
}

// quotaLogEvery bounds how often an unavailable quota backend is logged.
const quotaLogEvery = time.Minute

// admit checks the project's quota and the key's rate limit for a batch and
// records the outcome in t (the admitted bytes, or the refusing limit). It
// fails open: when the quota backend does not answer the batch is accepted,
// so a Valkey outage never drops telemetry, and the outage is logged at most
// once a minute.
func (e *Edge) admit(ctx context.Context, p apikeys.Principal, records, bytes int, t tally) *apiError {
	return e.admitCharge(ctx, p, Charge{
		ProjectID:               p.ProjectID,
		ProjectRecordsPerMinute: p.QuotaRecordsPerMinute, ProjectBytesPerDay: p.QuotaBytesPerDay,
		KeyID: p.KeyID, KeyRecordsPerMinute: int64(p.RateLimitPerMinute),
		Records: int64(records), Bytes: int64(bytes),
	}, t)
}

// admitRum is admit for browser data, whose key is public: a key without a
// rate limit of its own gets ingest.rum.key_events_per_minute, and every
// client IP is held to ingest.rum.events_per_ip_per_minute, so a copied key
// cannot burn the project's quota from one machine.
func (e *Edge) admitRum(r *http.Request, p apikeys.Principal, records, bytes int, t tally) *apiError {
	keyLimit := int64(p.RateLimitPerMinute)
	if keyLimit <= 0 {
		keyLimit = e.cfg.RUM.KeyEventsPerMinute
	}
	c := Charge{
		ProjectID:               p.ProjectID,
		ProjectRecordsPerMinute: p.QuotaRecordsPerMinute, ProjectBytesPerDay: p.QuotaBytesPerDay,
		KeyID: p.KeyID, KeyRecordsPerMinute: keyLimit,
		IPRecordsPerMinute: e.cfg.RUM.EventsPerIPPerMinute,
		Records:            int64(records), Bytes: int64(bytes),
	}
	if c.IPRecordsPerMinute > 0 {
		c.IP = ipBucketKey(e.clientIP(r))
	}
	return e.admitCharge(r.Context(), p, c, t)
}

func (e *Edge) admitCharge(ctx context.Context, p apikeys.Principal, c Charge, t tally) *apiError {
	bytes := int(c.Bytes)
	if e.quota == nil {
		t.charge(p.ProjectID, bytes)
		return nil
	}
	d, err := e.quota.Admit(ctx, c)
	if err != nil {
		e.logQuotaUnavailable(err)
		t.charge(p.ProjectID, bytes)
		return nil
	}
	if d.Allowed {
		t.charge(p.ProjectID, bytes)
		return nil
	}
	t.refuse(p.ProjectID, d.Reason)
	e.rejected.WithLabelValues(d.Reason).Inc()
	detail := fmt.Sprintf("Project ingest quota exceeded (%s), retry later", d.Reason)
	switch d.Reason {
	case ReasonKeyRecordsPerMinute:
		detail = fmt.Sprintf("API key rate limit exceeded (%s), retry later", d.Reason)
	case ReasonIPRecordsPerMinute:
		detail = fmt.Sprintf("Too many events from this address (%s), retry later", d.Reason)
	}
	return &apiError{
		status:     http.StatusTooManyRequests,
		Code:       "quota_exceeded",
		Detail:     detail,
		retryAfter: max(d.RetryAfter, time.Second),
	}
}

func (e *Edge) logQuotaUnavailable(err error) {
	now := e.now().UnixNano()
	last := e.quotaLog.Load()
	if last != 0 && now-last < int64(quotaLogEvery) {
		return
	}
	if e.quotaLog.CompareAndSwap(last, now) {
		e.logger.Error("ingest quota unavailable; admitting batches unchecked (fail open)", "error", err)
	}
}

// retryAfterSeconds renders d as whole seconds, rounded up, at least 1.
func retryAfterSeconds(d time.Duration) string {
	return strconv.FormatInt(max(int64(math.Ceil(d.Seconds())), 1), 10)
}
