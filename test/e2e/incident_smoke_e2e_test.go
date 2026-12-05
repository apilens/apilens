//go:build e2e

package e2e

import (
	"context"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// TestIncidentSmoke is the one black-box check of the Incidents feature: the
// example apps send a burst of failures through the real ingest and an
// Incident appears through the API. Needs the stack with the Detectors on
// (APILENS_SECTIONS__DETECTORS=true; `task test:e2e:incidents` does this) and
//
//	APILENS_E2E_EXAMPLES=http://127.0.0.1:18001,...  (`task examples:up`)
//	APILENS_E2E_MAILPIT_URL=http://127.0.0.1:8025    (signs in the seeded owner)
//	APILENS_E2E_PROJECT=dev, APILENS_E2E_OWNER_EMAIL=dev@example.com  (defaults)
func TestIncidentSmoke(t *testing.T) {
	if os.Getenv("APILENS_E2E_INCIDENTS") == "" {
		t.Skip("APILENS_E2E_INCIDENTS not set; run `task test:e2e:incidents`")
	}
	e := loadEnv(t)
	bases := splitList(os.Getenv("APILENS_E2E_EXAMPLES"))
	if len(bases) == 0 {
		t.Fatal("APILENS_E2E_EXAMPLES not set; list the example app URLs (`task examples:up`)")
	}
	mailpit := strings.TrimRight(os.Getenv("APILENS_E2E_MAILPIT_URL"), "/")
	if mailpit == "" {
		t.Fatal("APILENS_E2E_MAILPIT_URL not set; the test signs in the project owner to read Incidents")
	}
	project := envOr("APILENS_E2E_PROJECT", "dev")
	c := authClient{t: t, base: strings.TrimRight(e.base, "/")}
	tok := signIn(t, c, mailpit, envOr("APILENS_E2E_OWNER_EMAIL", "dev@example.com"))
	listPath := "/api/v1/projects/" + url.PathEscape(project) + "/incidents"

	type list struct {
		Incidents []struct {
			Ref   int    `json:"ref"`
			Title string `json:"title"`
			State string `json:"state"`
		} `json:"incidents"`
	}
	var before list
	c.mustJSON(http.MethodGet, listPath, tok, nil, http.StatusOK, &before)

	client := &http.Client{Timeout: 15 * time.Second}
	for _, base := range bases {
		for range 60 {
			req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, base+"/boom", nil)
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("GET %s/boom: %v", base, err)
			}
			_ = resp.Body.Close()
		}
	}

	deadline := time.Now().Add(5 * time.Minute)
	for {
		var after list
		c.mustJSON(http.MethodGet, listPath, tok, nil, http.StatusOK, &after)
		if len(after.Incidents) > len(before.Incidents) {
			t.Logf("Incident appeared: INC-%d %q (%s)", after.Incidents[0].Ref, after.Incidents[0].Title, after.Incidents[0].State)
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("no Incident after the burst: %d before, %d after", len(before.Incidents), len(after.Incidents))
		}
		time.Sleep(5 * time.Second)
	}
}
