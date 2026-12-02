package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRetentionKeysDeployed keeps the self-host deployments in step with the
// retention keys: every retention.* key has its APILENS_RETENTION__* entry,
// with the binary's range, in the Helm values schema, a row in deploy/README.md,
// and its default in compose.yaml, .env.example and the Helm values.
func TestRetentionKeysDeployed(t *testing.T) {
	root := filepath.Join("..", "..", "..")
	read := func(p string) string {
		b, err := os.ReadFile(filepath.Join(root, p))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	var schema struct {
		Properties struct {
			Config struct {
				Properties map[string]struct {
					Minimum *int `json:"minimum"`
					Maximum *int `json:"maximum"`
				} `json:"properties"`
			} `json:"config"`
		} `json:"properties"`
	}
	if err := json.Unmarshal([]byte(read("deploy/helm/apilens/values.schema.json")), &schema); err != nil {
		t.Fatal(err)
	}
	readme, compose, env, values := read("deploy/README.md"), read("deploy/compose/compose.yaml"), read("deploy/compose/.env.example"), read("deploy/helm/apilens/values.yaml")
	for _, b := range RetentionBounds {
		name := "APILENS_RETENTION__" + strings.ToUpper(b.Key)
		p, ok := schema.Properties.Config.Properties[name]
		switch {
		case !ok:
			t.Errorf("%s: not in values.schema.json", name)
		case b.Key != "bodies" && (p.Minimum == nil || p.Maximum == nil || *p.Minimum != b.Min || *p.Maximum != b.Max):
			t.Errorf("%s: schema range %v..%v, want %d..%d", name, p.Minimum, p.Maximum, b.Min, b.Max)
		}
		if !strings.Contains(readme, "| `"+name+"` | `retention."+b.Key+"` |") {
			t.Errorf("%s: no row in deploy/README.md", name)
		}
		if b.Key == "bodies" {
			continue // unset by default: it follows requests
		}
		for file, text := range map[string]string{"compose.yaml": compose, ".env.example": env, "values.yaml": values} {
			if !strings.Contains(text, name) {
				t.Errorf("%s: not in %s", name, file)
			}
		}
	}
}
