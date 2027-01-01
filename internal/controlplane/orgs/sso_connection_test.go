package orgs

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestValidSSOIssuer(t *testing.T) {
	for _, s := range []string{"https://idp.example.com", "https://login.example.com/tenant/v2.0", "https://idp.example.com/"} {
		if !ValidSSOIssuer(s, false) || !ValidSSOIssuer(s, true) {
			t.Errorf("%q is not valid", s)
		}
	}
	// http on loopback is for local development only.
	for _, s := range []string{"http://localhost:8080", "http://127.0.0.1:5556/dex", "http://[::1]:9000"} {
		if !ValidSSOIssuer(s, true) {
			t.Errorf("%q is not valid in local development", s)
		}
		if ValidSSOIssuer(s, false) {
			t.Errorf("%q is valid outside local development", s)
		}
	}
	for _, s := range []string{
		"", "idp.example.com", "http://idp.example.com", "ftp://idp.example.com", "https://", "https://u:p@idp.example.com",
		"https://idp.example.com/?a=b", "https://idp.example.com/#x", " https://idp.example.com", "http://10.0.0.1",
		"https://" + strings.Repeat("a", MaxSSOIssuerLen) + ".com",
	} {
		if ValidSSOIssuer(s, true) {
			t.Errorf("%q is valid", s)
		}
	}
}

func TestValidateSSO(t *testing.T) {
	ok := SSOSettings{Issuer: "https://idp.example.com", ClientID: "c", Domains: []string{"acme.com", "acme.io", "acme.com"}, DefaultRole: "member"}
	domains, err := validateSSO(ok, false)
	if err != nil || len(domains) != 2 {
		t.Fatalf("validateSSO = %v, %v", domains, err)
	}
	empty := ""
	for name, mut := range map[string]func(*SSOSettings){
		"no domains":    func(s *SSOSettings) { s.Domains = nil },
		"owner role":    func(s *SSOSettings) { s.DefaultRole = RoleOwner },
		"unknown role":  func(s *SSOSettings) { s.DefaultRole = "guest" },
		"blank client":  func(s *SSOSettings) { s.ClientID = "" },
		"padded client": func(s *SSOSettings) { s.ClientID = " c" },
		"empty secret":  func(s *SSOSettings) { s.ClientSecret = &empty },
		"bad issuer":    func(s *SSOSettings) { s.Issuer = "http://idp.example.com" },
		"bad domain":    func(s *SSOSettings) { s.Domains = []string{"Acme.com"} },
	} {
		s := ok
		mut(&s)
		if _, err := validateSSO(s, false); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	s := ok
	s.Domains = []string{"gmail.com"}
	var notAllowed *DomainNotAllowedError
	if _, err := validateSSO(s, false); !errors.As(err, &notAllowed) || notAllowed.Domain != "gmail.com" {
		t.Errorf("public domain: err = %v", err)
	}
}

func TestSSOTestDiscoveryGuard(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path == "/moved/.well-known/openid-configuration" {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)

	// Outside local development a non-public address is refused before
	// anything is sent, and answers unreachable like a closed port, not
	// bad_status: a test cannot tell what listens on the server's network.
	guarded := NewSSOConnections(nil, nil, nil, false)
	if res := guarded.discover(t.Context(), srv.URL); res.OK || res.Error != SSOTestUnreachable || res.HTTPStatus != 0 {
		t.Fatalf("loopback = %+v, want unreachable", res)
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("guarded test reached the server %d times", n)
	}

	// A redirect is not followed.
	local := NewSSOConnections(nil, nil, nil, true)
	if res := local.discover(t.Context(), srv.URL+"/moved"); res.OK || res.Error != SSOTestBadStatus || res.HTTPStatus != http.StatusFound {
		t.Fatalf("redirect = %+v, want bad_status 302", res)
	}
}
