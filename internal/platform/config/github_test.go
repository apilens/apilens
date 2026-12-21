package config

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"strings"
	"testing"
)

func TestGitHubApp(t *testing.T) {
	off, err := Load("", []string{kekEnv}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if off.Integrations.GitHubApp.Enabled() || off.Integrations.GitHubApp.APIURL != "https://api.github.com" {
		t.Fatalf("default GitHub App = %+v, want off with the public API", off.Integrations.GitHubApp)
	}
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	key := string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(k)}))
	good := map[string]any{
		"integrations.github_app.app_id": 42, "integrations.github_app.slug": "acme-apilens",
		"integrations.github_app.client_id": "Iv1.x", "integrations.github_app.client_secret": "s",
		"integrations.github_app.private_key": key,
	}
	cfg, err := Load("", []string{kekEnv}, good)
	if err != nil || !cfg.Integrations.GitHubApp.Enabled() {
		t.Fatalf("a complete App: %v", err)
	}
	for name, change := range map[string]map[string]any{
		"no client": {"integrations.github_app.client_secret": ""},
		"no key":    {"integrations.github_app.private_key": ""},
		"two keys":  {"integrations.github_app.private_key_file": "/tmp/key.pem"},
		"bad key":   {"integrations.github_app.private_key": "not a key"},
		"bad slug":  {"integrations.github_app.slug": "Acme App!"},
		"bad api":   {"integrations.github_app.api_url": "api.github.com"},
	} {
		over := map[string]any{}
		for k, v := range good {
			over[k] = v
		}
		for k, v := range change {
			over[k] = v
		}
		if _, err := Load("", []string{kekEnv}, over); err == nil || !strings.Contains(err.Error(), "integrations.github_app") {
			t.Errorf("%s: err = %v, want an integrations.github_app error", name, err)
		}
	}
}
