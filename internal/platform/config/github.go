package config

import (
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
)

// GitHubAppConfig is the GitHub App this server acts as
// (integrations.github_app.*), registered by whoever runs the server: on a
// self-hosted install, their own App. It is optional. Unset (no app_id), the
// GitHub connection is off: Project settings says so, suspect commits come
// from the commits CI sends, and nothing calls GitHub.
//
// The App needs the repository permissions Contents: read and Metadata: read,
// "Request user authorization (OAuth) during installation" switched on, and
// its Callback URL (and Setup URL) set to
// <public API URL>/api/v1/integrations/github/callback. The OAuth step is how
// the server checks that the person connecting can see the installation they
// connect.
type GitHubAppConfig struct {
	// AppID is the App's numeric id; 0 leaves the connection off.
	AppID int64 `koanf:"app_id"`
	// Slug is the App's URL name (github.com/apps/<slug>).
	Slug string `koanf:"slug"`
	// ClientID and ClientSecret are the App's OAuth credentials.
	ClientID     string `koanf:"client_id"`
	ClientSecret string `koanf:"client_secret"`
	// PrivateKey is the App's private key (PEM); PrivateKeyFile names a
	// file holding it instead. Exactly one is set.
	PrivateKey     string `koanf:"private_key"`
	PrivateKeyFile string `koanf:"private_key_file"`
	// APIURL is the REST API root: https://api.github.com, or
	// https://<host>/api/v3 on GitHub Enterprise Server.
	APIURL string `koanf:"api_url"`
	// WebURL is where people install the App: https://github.com, or the
	// Enterprise Server's own origin.
	WebURL string `koanf:"web_url"`
}

// Enabled reports whether the GitHub connection is on.
func (g GitHubAppConfig) Enabled() bool { return g.AppID != 0 }

// Key returns the App's private key PEM, read from PrivateKeyFile when that
// is set.
func (g GitHubAppConfig) Key() ([]byte, error) {
	if g.PrivateKeyFile != "" {
		b, err := os.ReadFile(g.PrivateKeyFile)
		if err != nil {
			return nil, fmt.Errorf("integrations.github_app.private_key_file: %w", err)
		}
		return b, nil
	}
	return []byte(g.PrivateKey), nil
}

func githubDefaults(m map[string]any) {
	m["integrations.github_app.app_id"] = 0
	m["integrations.github_app.slug"] = ""
	m["integrations.github_app.client_id"] = ""
	m["integrations.github_app.client_secret"] = ""
	m["integrations.github_app.private_key"] = ""
	m["integrations.github_app.private_key_file"] = ""
	m["integrations.github_app.api_url"] = "https://api.github.com"
	m["integrations.github_app.web_url"] = "https://github.com"
}

// slugChars is what a GitHub App slug is made of.
const slugChars = "abcdefghijklmnopqrstuvwxyz0123456789-"

func (c *Config) validateGitHub() []error {
	g := c.Integrations.GitHubApp
	if !g.Enabled() {
		return nil
	}
	const p = "integrations.github_app."
	var errs []error
	if g.AppID < 0 {
		errs = append(errs, errors.New(p+"app_id must be > 0"))
	}
	if g.Slug == "" || strings.Trim(strings.ToLower(g.Slug), slugChars) != "" {
		errs = append(errs, fmt.Errorf(p+"slug %q: want the App's URL name (letters, digits and dashes)", g.Slug))
	}
	if g.ClientID == "" || g.ClientSecret == "" {
		errs = append(errs, errors.New(p+"client_id and client_secret are required: the connection checks who installed the App"))
	}
	if (g.PrivateKey == "") == (g.PrivateKeyFile == "") {
		errs = append(errs, errors.New(p+"set exactly one of private_key and private_key_file"))
	} else if key, err := g.Key(); err != nil {
		errs = append(errs, err)
	} else if err := checkRSAKey(key); err != nil {
		errs = append(errs, fmt.Errorf(p+"private key: %w", err))
	}
	for name, v := range map[string]string{"api_url": g.APIURL, "web_url": g.WebURL} {
		if u, err := url.Parse(v); err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			errs = append(errs, fmt.Errorf(p+"%s %q: want an absolute http(s) URL", name, v))
		}
	}
	return errs
}

// checkRSAKey checks that key is a PEM RSA private key (PKCS#1, as GitHub
// issues them, or PKCS#8).
func checkRSAKey(key []byte) error {
	block, _ := pem.Decode(key)
	if block == nil {
		return errors.New("not PEM")
	}
	if _, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return nil
	}
	if _, err := x509.ParsePKCS8PrivateKey(block.Bytes); err != nil {
		return errors.New("not an RSA private key")
	}
	return nil
}
