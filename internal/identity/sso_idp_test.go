package identity

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// fakeIdP is an OIDC issuer for the SSO callback tests: discovery, JWKS and a
// token endpoint that signs id_tokens. A test grants an authorization code
// with Grant; the token endpoint redeems it once, checking the PKCE verifier
// against the challenge the start redirect carried.
type fakeIdP struct {
	srv *httptest.Server
	key *rsa.PrivateKey

	mu         sync.Mutex
	grants     map[string]idpGrant // by authorization code
	tokenCalls int
}

// idpGrant is what one authorization code yields: the id_token claims. iss,
// aud, iat and exp default to valid values.
type idpGrant struct {
	// challenge is the PKCE S256 challenge the code was issued for.
	challenge string
	claims    map[string]any
}

const idpKID = "test-key"

func newFakeIdP(t *testing.T) *fakeIdP {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeIdP{key: key, grants: map[string]idpGrant{}}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"issuer":                                f.srv.URL,
			"authorization_endpoint":                f.srv.URL + "/authorize",
			"token_endpoint":                        f.srv.URL + "/token",
			"jwks_uri":                              f.srv.URL + "/certs",
			"id_token_signing_alg_values_supported": []string{"RS256"},
		})
	})
	mux.HandleFunc("GET /certs", func(w http.ResponseWriter, _ *http.Request) {
		pub := f.key.PublicKey
		writeJSON(w, http.StatusOK, map[string]any{"keys": []map[string]any{{
			"kty": "RSA", "kid": idpKID, "use": "sig", "alg": "RS256",
			"n": base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(pub.E)).Bytes()),
		}}})
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) { f.token(t, w, r) })
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

// Grant issues an authorization code for g.
func (f *fakeIdP) Grant(code string, g idpGrant) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.grants[code] = g
}

func (f *fakeIdP) calls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.tokenCalls
}

func (f *fakeIdP) token(t *testing.T, w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_request"})
		return
	}
	f.mu.Lock()
	f.tokenCalls++
	code := r.PostForm.Get("code")
	g, ok := f.grants[code]
	delete(f.grants, code)
	f.mu.Unlock()
	if !ok || r.PostForm.Get("grant_type") != "authorization_code" || s256(r.PostForm.Get("code_verifier")) != g.challenge {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_grant"})
		return
	}
	now := time.Now()
	claims := jwt.MapClaims{"iss": f.srv.URL, "aud": "g-id", "iat": now.Unix(), "exp": now.Add(time.Hour).Unix()}
	for k, v := range g.claims {
		claims[k] = v
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	tok.Header["kid"] = idpKID
	raw, err := tok.SignedString(f.key)
	if err != nil {
		t.Error(err)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"access_token": "at-" + code, "token_type": "Bearer", "expires_in": 3600, "id_token": raw,
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// startedFlow is what the start redirect handed the provider.
type startedFlow struct {
	state, challenge, nonce string
}

func s256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func mustLocation(t *testing.T, resp *httptest.ResponseRecorder) *url.URL {
	t.Helper()
	if resp.Code != http.StatusFound {
		t.Fatalf("status = %d: %s", resp.Code, resp.Body)
	}
	u, err := url.Parse(resp.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	return u
}
