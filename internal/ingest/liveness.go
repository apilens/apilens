package ingest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// Liveness for senders that never send a heartbeat: OpenTelemetry exporters
// and the SDKs that predate POST /v1/heartbeat. Their accepted data stands in
// for one. Each export or batch records the sending process as an app
// instance, as a heartbeat would (identity from the OTLP resource, or from
// the old SDK's User-Agent), at most once per livenessEvery per instance, so
// the Apps page, app status and instance lists show them reporting instead of
// "Never reported" while their traffic flows. Nothing here sends resources or
// SDK counters: those stay empty (unknown), never zero.

// livenessEvery is how often data refreshes an instance: within the 2 minute
// reporting window with room for one missed export.
const livenessEvery = 30 * time.Second

// livenessKeys bounds the in-process throttle map; it is cleared when full.
const livenessKeys = 10000

// beatingWindow is how long after a real heartbeat for an app and
// environment its data records no instance: the heartbeating process (an SDK,
// or a sidecar beating for a process that cannot) already reports it.
const beatingWindow = 5 * time.Minute

// heartbeatSDKs is the first version of each SDK that sends heartbeats; older
// versions get an instance from their request batches instead.
var heartbeatSDKs = map[string]string{"apilenss": "0.5.0"}

// livenessInstance is the identity data gives a process.
type livenessInstance struct {
	instanceID, sdkName, sdkVersion, runtime, release, commit   string
	hostname, containerID, podName, podUID, namespace, nodeName string
	platform, region                                            string
	pid                                                         *int64
}

// livenessGate throttles instance writes per process and remembers which app
// and environment real heartbeats arrived for.
type livenessGate struct {
	mu    sync.Mutex
	last  map[string]time.Time
	beats map[string]time.Time
}

// beat records a real heartbeat for app in env.
func (g *livenessGate) beat(appID uuid.UUID, env string, now time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.beats == nil || len(g.beats) >= livenessKeys {
		g.beats = map[string]time.Time{}
	}
	g.beats[appID.String()+"|"+env] = now
}

// beating reports whether a real heartbeat for app in env arrived within beatingWindow.
func (g *livenessGate) beating(appID uuid.UUID, env string, now time.Time) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	t, ok := g.beats[appID.String()+"|"+env]
	return ok && now.Sub(t) < beatingWindow
}

func (g *livenessGate) due(key string, now time.Time) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.last == nil || len(g.last) >= livenessKeys {
		g.last = map[string]time.Time{}
	}
	if t, ok := g.last[key]; ok && now.Sub(t) < livenessEvery {
		return false
	}
	g.last[key] = now
	return true
}

func (g *livenessGate) forget(key string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.last, key)
}

// touchLiveness records li as a live instance of app in env. Failures are
// logged, never returned: the data itself was accepted.
func (e *Edge) touchLiveness(ctx context.Context, projectID, appID uuid.UUID, env string, li livenessInstance) {
	if e.heartbeats == nil || li.instanceID == "" || appID == uuid.Nil {
		return
	}
	key := appID.String() + "|" + env + "|" + li.instanceID
	now := e.now().UTC()
	if e.liveness.beating(appID, env, now) || !e.liveness.due(key, now) {
		return
	}
	err := e.heartbeats.UpsertAppInstance(ctx, db.UpsertAppInstanceParams{
		AppID:       appID,
		Environment: env,
		InstanceID:  truncate(li.instanceID, maxInstanceIDChars),
		ProjectID:   projectID,
		SdkName:     truncate(li.sdkName, maxSDKNameChars),
		SdkVersion:  version(li.sdkVersion),
		Runtime:     truncate(li.runtime, maxRuntimeChars),
		Release:     truncate(li.release, maxReleaseChars),
		Commit:      truncate(li.commit, maxCommitChars),
		Pid:         li.pid,
		Stats:       []byte("{}"),
		SeenAt:      now,
		Hostname:    truncate(li.hostname, 255),
		ContainerID: truncate(li.containerID, 128),
		PodName:     truncate(li.podName, 255),
		PodUid:      truncate(li.podUID, 64),
		Namespace:   truncate(li.namespace, 255),
		NodeName:    truncate(li.nodeName, 255),
		Platform:    li.platform,
		Region:      truncate(li.region, 64),
	})
	if err != nil {
		e.liveness.forget(key)
		e.logger.Warn("record instance from data", "app", appID, "error", err)
		return
	}
	if e.heartbeatCache != nil {
		if err := e.heartbeatCache.Touch(ctx, appID, env, now); err != nil {
			e.logger.Warn("heartbeat last-seen cache unavailable", "error", err)
		}
	}
}

// otlpInstance is the instance an OTLP resource describes (OpenTelemetry
// semantic conventions): service.instance.id, else host and process id, else
// host, else the service itself.
func otlpInstance(ri resourceInfo) livenessInstance {
	li := livenessInstance{
		sdkName:     "opentelemetry",
		sdkVersion:  ri.sdkVersion,
		runtime:     strings.TrimSpace(ri.runtimeName + " " + ri.runtimeVersion),
		release:     ri.release,
		commit:      ri.commit,
		hostname:    ri.host,
		containerID: ri.containerID,
		podName:     ri.podName,
		podUID:      ri.podUID,
		namespace:   ri.namespace,
		nodeName:    ri.nodeName,
		region:      ri.region,
	}
	if ri.sdkLanguage != "" {
		li.sdkName = "opentelemetry-" + ri.sdkLanguage
	}
	// The distribution (opentelemetry-java-instrumentation 2.x) says more than the SDK under it.
	if ri.distroName != "" {
		li.sdkName, li.sdkVersion = ri.distroName, ri.distroVersion
	}
	if n, err := strconv.ParseInt(ri.pid, 10, 64); err == nil && n > 0 {
		li.pid = &n
	}
	if ri.podName != "" || ri.namespace != "" {
		li.platform = "k8s"
	}
	switch {
	case ri.instanceID != "":
		li.instanceID = ri.instanceID
	case ri.host != "" && ri.pid != "":
		li.instanceID = "otel:" + ri.host + ":" + ri.pid
	case ri.host != "":
		li.instanceID = "otel:" + ri.host
	default:
		li.instanceID = "otel:" + ri.app
	}
	return li
}

// legacyInstance is the instance of a request batch from an SDK that sends
// no heartbeats (its first User-Agent product, e.g. "apilenss/0.3.0", older
// than heartbeatSDKs), or false for any other sender: a current SDK reports
// its own instances. One process per SDK and client address.
func legacyInstance(r *http.Request, appID uuid.UUID, env string) (livenessInstance, bool) {
	f := strings.Fields(r.UserAgent())
	if len(f) == 0 {
		return livenessInstance{}, false
	}
	name, ver, ok := strings.Cut(f[0], "/")
	first, known := heartbeatSDKs[strings.ToLower(name)]
	if !ok || !known {
		return livenessInstance{}, false
	}
	if !versionBefore(ver, first) {
		return livenessInstance{}, false
	}
	peer := peerIP(r.RemoteAddr).String()
	sum := sha256.Sum256([]byte(appID.String() + "|" + env + "|" + f[0] + "|" + peer))
	li := livenessInstance{
		instanceID: "sdk:" + hex.EncodeToString(sum[:8]),
		sdkName:    strings.ToLower(name),
		sdkVersion: ver,
	}
	if len(f) > 1 {
		li.runtime = strings.ReplaceAll(f[1], "/", " ")
	}
	return li, true
}

// versionBefore reports whether dotted version v (1.2.3, a leading v and a
// -suffix ignored) is older than first; false when v does not parse.
func versionBefore(v, first string) bool {
	parse := func(s string) ([]int, bool) {
		s, _, _ = strings.Cut(strings.TrimPrefix(strings.TrimSpace(s), "v"), "-")
		parts := strings.Split(s, ".")
		out := make([]int, len(parts))
		for i, p := range parts {
			n, err := strconv.Atoi(p)
			if err != nil || n < 0 {
				return nil, false
			}
			out[i] = n
		}
		return out, len(out) > 0
	}
	a, ok := parse(v)
	b, okb := parse(first)
	if !ok || !okb {
		return false
	}
	for i := 0; i < max(len(a), len(b)); i++ {
		x, y := 0, 0
		if i < len(a) {
			x = a[i]
		}
		if i < len(b) {
			y = b[i]
		}
		if x != y {
			return x < y
		}
	}
	return false
}
