package ingest

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
)

func TestVersionBefore(t *testing.T) {
	for _, tc := range []struct {
		v, first string
		want     bool
	}{
		{"0.3.0", "0.5.0", true},
		{"0.4.9", "0.5.0", true},
		{"v0.2", "0.5.0", true},
		{"0.5.0", "0.5.0", false},
		{"0.5.1-rc1", "0.5.0", false},
		{"1.0.0", "0.5.0", false},
		{"dev", "0.5.0", false},
		{"", "0.5.0", false},
	} {
		if got := versionBefore(tc.v, tc.first); got != tc.want {
			t.Errorf("versionBefore(%q, %q) = %v, want %v", tc.v, tc.first, got, tc.want)
		}
	}
}

func TestLegacyInstanceOnlyForSDKsWithoutHeartbeats(t *testing.T) {
	app := uuid.New()
	req := func(ua, addr string) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/v1/requests", nil)
		r.Header.Set("User-Agent", ua)
		r.RemoteAddr = addr
		return r
	}
	li, ok := legacyInstance(req("apilenss/0.3.0 python/3.12.4", "10.0.0.5:5123"), app, "production")
	if !ok || li.sdkName != "apilenss" || li.sdkVersion != "0.3.0" || li.runtime != "python 3.12.4" || !strings.HasPrefix(li.instanceID, "sdk:") {
		t.Fatalf("old SDK: %+v, %v", li, ok)
	}
	again, _ := legacyInstance(req("apilenss/0.3.0 python/3.12.4", "10.0.0.5:6000"), app, "production")
	if again.instanceID != li.instanceID {
		t.Errorf("same SDK and host must be one instance (port changes): %s vs %s", li.instanceID, again.instanceID)
	}
	other, _ := legacyInstance(req("apilenss/0.3.0", "10.0.0.6:5123"), app, "production")
	if other.instanceID == li.instanceID {
		t.Error("another host must be another instance")
	}
	for _, ua := range []string{"apilenss/0.5.0", "apilenss/1.2.0 python/3.13", "curl/8.1", "", "apilens-js-sdk/0.1.0"} {
		if _, ok := legacyInstance(req(ua, "10.0.0.5:1"), app, "production"); ok {
			t.Errorf("%q sends its own heartbeats (or is no SDK): no instance from data", ua)
		}
	}
}

func TestOldSDKRequestsRecordAnInstanceAtMostEvery30s(t *testing.T) {
	store, cache := &fakeHeartbeats{}, &fakeHeartbeatCache{}
	h := newHeartbeatEdge(t, store, cache, nil)
	old := map[string]string{"User-Agent": "apilenss/0.3.0 python/3.12.4"}
	for range 3 {
		if rec := post(t, h, "/v1/requests", validRequest, old); rec.Code != http.StatusOK {
			t.Fatalf("got %d %s", rec.Code, rec.Body)
		}
	}
	if len(store.rows) != 1 {
		t.Fatalf("%d instance writes, want 1 (throttled)", len(store.rows))
	}
	row := store.rows[0]
	if row.SdkName != "apilenss" || row.SdkVersion != "0.3.0" || row.Environment == "" || string(row.Stats) != "{}" || row.Final {
		t.Errorf("instance %+v", row)
	}
	if len(cache.touches) != 1 {
		t.Errorf("last-seen touches = %d, want 1", len(cache.touches))
	}

	current := &fakeHeartbeats{}
	h = newHeartbeatEdge(t, current, nil, nil)
	if rec := post(t, h, "/v1/requests", validRequest, map[string]string{"User-Agent": "apilenss/0.5.0"}); rec.Code != http.StatusOK {
		t.Fatalf("got %d", rec.Code)
	}
	if len(current.rows) != 0 {
		t.Errorf("an SDK with heartbeats got %d instances from data", len(current.rows))
	}
}

func TestOTLPInstanceFromResource(t *testing.T) {
	kv := func(k, v string) *commonpb.KeyValue {
		return &commonpb.KeyValue{Key: k, Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: v}}}
	}
	ri := readResource([]*commonpb.KeyValue{
		kv("service.name", "motadata-backend"), kv("apilens.app", "motadata-backend"),
		kv("deployment.environment.name", "production"), kv("service.version", "10.0.0"),
		kv("service.instance.id", "0f1e2d3c"), kv("host.name", "vm-186"), kv("process.pid", "4242"),
		kv("telemetry.sdk.language", "java"), kv("telemetry.sdk.version", "1.52.0"),
		kv("telemetry.distro.name", "opentelemetry-java-instrumentation"), kv("telemetry.distro.version", "2.18.0"),
		kv("process.runtime.name", "OpenJDK Runtime Environment"), kv("process.runtime.version", "21.0.5"),
	})
	li := otlpInstance(ri)
	if li.instanceID != "0f1e2d3c" || li.sdkName != "opentelemetry-java-instrumentation" || li.sdkVersion != "2.18.0" ||
		li.release != "10.0.0" || li.hostname != "vm-186" || li.pid == nil || *li.pid != 4242 || li.runtime != "OpenJDK Runtime Environment 21.0.5" {
		t.Errorf("instance %+v", li)
	}

	// Without service.instance.id: host and pid, then host, then the service.
	if got := otlpInstance(resourceInfo{app: "a", host: "h", pid: "7", sdkLanguage: "python", sdkVersion: "1.30.0"}); got.instanceID != "otel:h:7" || got.sdkName != "opentelemetry-python" {
		t.Errorf("host+pid: %+v", got)
	}
	if got := otlpInstance(resourceInfo{app: "a", host: "h"}); got.instanceID != "otel:h" {
		t.Errorf("host: %+v", got)
	}
	if got := otlpInstance(resourceInfo{app: "a", podName: "p-1", namespace: "ns"}); got.instanceID != "otel:a" || got.platform != "k8s" {
		t.Errorf("bare: %+v", got)
	}
}

func TestDataRecordsNoInstanceWhileHeartbeatsArrive(t *testing.T) {
	store := &fakeHeartbeats{}
	h := newHeartbeatEdge(t, store, nil, nil)
	beat := `{"project_slug":"shop","app_id":"storefront","environment":"","instance_id":"sidecar-1","sdk_name":"apilens-sidecar","sdk_version":"0.1.0"}`
	if rec := post(t, h, "/v1/heartbeat", beat, nil); rec.Code != http.StatusOK {
		t.Fatalf("heartbeat: %d %s", rec.Code, rec.Body)
	}
	if rec := post(t, h, "/v1/requests", validRequest, map[string]string{"User-Agent": "apilenss/0.3.0"}); rec.Code != http.StatusOK {
		t.Fatalf("requests: %d", rec.Code)
	}
	if len(store.rows) != 1 || store.rows[0].InstanceID != "sidecar-1" {
		t.Errorf("instances %+v: want only the heartbeating one", store.rows)
	}
}
