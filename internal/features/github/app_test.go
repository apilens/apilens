package github

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/platform/config"
)

// testKey is one RSA key for the whole package's tests (generating is slow).
var testKey = func() *rsa.PrivateKey {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return k
}()

func testPEM() string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(testKey)}))
}

// newTestApp returns an App whose API and web origin are srv.
func newTestApp(t *testing.T, srv *httptest.Server) *App {
	t.Helper()
	a, err := New(config.GitHubAppConfig{AppID: 42, Slug: "apilens-test", ClientID: "cid", ClientSecret: "csecret", PrivateKey: testPEM(), APIURL: srv.URL, WebURL: srv.URL}, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestNewOff(t *testing.T) {
	a, err := New(config.GitHubAppConfig{}, nil)
	if a != nil || err != nil {
		t.Fatalf("New without app_id = %v, %v; want nil, nil", a, err)
	}
}

func TestJWT(t *testing.T) {
	_, srv := newFake(t)
	a := newTestApp(t, srv)
	now := time.Unix(1_700_000_000, 0)
	a.now = func() time.Time { return now }
	tok, err := a.JWT()
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("JWT has %d parts", len(parts))
	}
	sig, _ := b64.DecodeString(parts[2])
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(&testKey.PublicKey, crypto.SHA256, sum[:], sig); err != nil {
		t.Fatalf("signature: %v", err)
	}
	raw, _ := b64.DecodeString(parts[1])
	var claims struct {
		Iat, Exp int64
		Iss      string
	}
	if err := json.Unmarshal(raw, &claims); err != nil {
		t.Fatal(err)
	}
	if claims.Iss != "42" || claims.Iat != now.Unix()-60 || claims.Exp != now.Unix()+540 {
		t.Fatalf("claims = %+v", claims)
	}
}

func TestState(t *testing.T) {
	_, srv := newFake(t)
	a := newTestApp(t, srv)
	now := time.Now()
	a.now = func() time.Time { return now }
	project, user := uuid.New(), uuid.New()
	st, err := a.SignState(project, user)
	if err != nil {
		t.Fatal(err)
	}
	got, err := a.VerifyState(st)
	if err != nil || got.Project != project || got.User != user {
		t.Fatalf("VerifyState = %+v, %v", got, err)
	}
	// Tampered payload, tampered signature, garbage.
	payload, sig, _ := strings.Cut(st, ".")
	other, _ := a.SignState(uuid.New(), user)
	otherPayload, _, _ := strings.Cut(other, ".")
	for _, bad := range []string{otherPayload + "." + sig, payload + "." + sig[:len(sig)-2] + "AA", "nope", ""} {
		if _, err := a.VerifyState(bad); !errors.Is(err, ErrState) {
			t.Errorf("VerifyState(%q) = %v, want ErrState", bad, err)
		}
	}
	// An App with another key does not accept it.
	b := &App{stateKey: []byte("different"), now: a.now}
	if _, err := b.VerifyState(st); !errors.Is(err, ErrState) {
		t.Errorf("a state of another key verified: %v", err)
	}
	// Expired.
	a.now = func() time.Time { return now.Add(StateTTL + time.Second) }
	if _, err := a.VerifyState(st); !errors.Is(err, ErrState) {
		t.Errorf("expired state verified: %v", err)
	}
	if u := a.InstallURL(st); !strings.HasSuffix(strings.SplitN(u, "?", 2)[0], "/apps/apilens-test/installations/new") || !strings.Contains(u, "state=") {
		t.Errorf("InstallURL = %s", u)
	}
}

// fakeGitHub serves the parts of the GitHub API the App uses.
type fakeGitHub struct {
	tokens atomic.Int32
	mux    *http.ServeMux
}

func newFake(t *testing.T) (*fakeGitHub, *httptest.Server) {
	f := &fakeGitHub{mux: http.NewServeMux()}
	f.mux.HandleFunc("POST /app/installations/7/access_tokens", func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ey") {
			http.Error(w, `{"message":"no jwt"}`, http.StatusUnauthorized)
			return
		}
		f.tokens.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"token": "ghs_inst", "expires_at": time.Now().Add(time.Hour)})
	})
	srv := httptest.NewServer(f.mux)
	t.Cleanup(srv.Close)
	return f, srv
}

func needToken(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Authorization") != "Bearer ghs_inst" {
		http.Error(w, `{"message":"bad token"}`, http.StatusUnauthorized)
		return false
	}
	return true
}

func TestInstallationTokenCached(t *testing.T) {
	f, srv := newFake(t)
	a := newTestApp(t, srv)
	for range 3 {
		tok, err := a.InstallationToken(context.Background(), 7)
		if err != nil || tok != "ghs_inst" {
			t.Fatalf("InstallationToken = %q, %v", tok, err)
		}
	}
	if n := f.tokens.Load(); n != 1 {
		t.Fatalf("minted %d tokens, want 1 (cached)", n)
	}
	a.Forget(7)
	if _, err := a.InstallationToken(context.Background(), 7); err != nil || f.tokens.Load() != 2 {
		t.Fatalf("after Forget: %v, %d tokens", err, f.tokens.Load())
	}
	if _, err := a.InstallationToken(context.Background(), 8); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown installation: %v, want ErrNotFound", err)
	}
}

func TestCompare(t *testing.T) {
	f, srv := newFake(t)
	f.mux.HandleFunc("GET /repos/acme/shop/compare/{rng}", func(w http.ResponseWriter, r *http.Request) {
		if !needToken(w, r) {
			return
		}
		if r.PathValue("rng") != "aaa...ccc" {
			http.NotFound(w, r)
			return
		}
		// Oldest first, as GitHub lists them.
		_, _ = io.WriteString(w, `{"total_commits": 2, "commits": [
			{"sha": "BBB", "commit": {"message": "add lock", "author": {"name": "lee", "email": "lee@example.com", "date": "2026-12-13T10:00:00Z"}}},
			{"sha": "ccc", "commit": {"message": "moved the lock (#412)", "author": {"name": "dana", "email": "dana@example.com", "date": "2026-12-14T02:41:00Z"}}}]}`)
	})
	f.mux.HandleFunc("GET /repos/acme/shop/commits/{sha}", func(w http.ResponseWriter, r *http.Request) {
		if !needToken(w, r) {
			return
		}
		files := map[string]string{
			"ccc": `[{"filename": "inventory/reserve.py", "status": "modified"}, {"filename": "tests/test_reserve.py", "status": "added"}]`,
			"bbb": `[{"filename": "old.py", "status": "removed"}, {"filename": "new.py", "status": "renamed"}]`,
		}[r.PathValue("sha")]
		_, _ = io.WriteString(w, `{"sha": "`+r.PathValue("sha")+`", "files": `+files+`}`)
	})
	a := newTestApp(t, srv)
	commits, err := a.Compare(context.Background(), 7, "acme", "shop", "aaa", "ccc")
	if err != nil {
		t.Fatal(err)
	}
	if len(commits) != 2 || commits[0].SHA != "ccc" || commits[1].SHA != "bbb" {
		t.Fatalf("commits = %+v, want head first, lower-case", commits)
	}
	c := commits[0]
	if c.Repository != "acme/shop" || c.AuthorName != "dana" || c.Message != "moved the lock (#412)" || c.CommittedAt == nil ||
		len(c.Files) != 2 || c.Files[0] != (File{"inventory/reserve.py", "M"}) || c.Files[1].Change != "A" {
		t.Fatalf("head = %+v", c)
	}
	if got := commits[1].Files; len(got) != 2 || got[0].Change != "D" || got[1].Change != "R" {
		t.Fatalf("files = %+v", got)
	}
	if _, err := a.Compare(context.Background(), 7, "acme", "shop", "zzz", "ccc"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown range: %v, want ErrNotFound", err)
	}
}

func TestBlame(t *testing.T) {
	f, srv := newFake(t)
	f.mux.HandleFunc("POST /graphql", func(w http.ResponseWriter, r *http.Request) {
		if !needToken(w, r) {
			return
		}
		var req struct {
			Query     string
			Variables map[string]any
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if !strings.Contains(req.Query, "blame(path: $path)") || req.Variables["ref"] != "ccc" || req.Variables["owner"] != "acme" {
			http.Error(w, "bad query", http.StatusBadRequest)
			return
		}
		if req.Variables["path"] != "inventory/reserve.py" {
			_, _ = io.WriteString(w, `{"data": {"repository": {"object": {"blame": null}}}, "errors": [{"type": "NOT_FOUND", "message": "no file"}]}`)
			return
		}
		_, _ = io.WriteString(w, `{"data": {"repository": {"object": {"blame": {"ranges": [
			{"startingLine": 1, "endingLine": 80, "commit": {"oid": "AAA", "message": "init", "committedDate": "2025-01-01T00:00:00Z", "author": {"name": "kim", "email": "kim@example.com"}}},
			{"startingLine": 81, "endingLine": 90, "commit": {"oid": "CCC", "message": "moved the lock", "committedDate": "2026-12-14T02:41:00Z", "author": {"name": "dana", "email": "dana@example.com"}}}]}}}}}`)
	})
	a := newTestApp(t, srv)
	c, err := a.Blame(context.Background(), 7, "acme", "shop", "ccc", "inventory/reserve.py", 88)
	if err != nil || c.SHA != "ccc" || c.AuthorName != "dana" || c.Repository != "acme/shop" || c.CommittedAt == nil {
		t.Fatalf("Blame line 88 = %+v, %v", c, err)
	}
	if c, _ := a.Blame(context.Background(), 7, "acme", "shop", "ccc", "inventory/reserve.py", 3); c.SHA != "aaa" {
		t.Fatalf("Blame line 3 = %s, want aaa", c.SHA)
	}
	if _, err := a.Blame(context.Background(), 7, "acme", "shop", "ccc", "inventory/reserve.py", 500); !errors.Is(err, ErrNotFound) {
		t.Fatalf("line past the file: %v, want ErrNotFound", err)
	}
	if _, err := a.Blame(context.Background(), 7, "acme", "shop", "ccc", "nope.py", 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing file: %v, want ErrNotFound", err)
	}
}

func TestUserCanSeeInstallation(t *testing.T) {
	f, srv := newFake(t)
	f.mux.HandleFunc("POST /login/oauth/access_token", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		if r.Header.Get("Accept") != "application/json" || body["client_secret"] != "csecret" {
			http.Error(w, "bad", http.StatusBadRequest)
			return
		}
		if body["code"] != "good" {
			_, _ = io.WriteString(w, `{"error": "bad_verification_code"}`)
			return
		}
		_, _ = io.WriteString(w, `{"access_token": "ghu_user"}`)
	})
	f.mux.HandleFunc("GET /user/installations", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer ghu_user" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, `{"installations": [{"id": 3}, {"id": 7}]}`)
	})
	a := newTestApp(t, srv)
	if ok, err := a.UserCanSeeInstallation(context.Background(), "good", 7); !ok || err != nil {
		t.Fatalf("own installation: %v, %v", ok, err)
	}
	if ok, err := a.UserCanSeeInstallation(context.Background(), "good", 9); ok || err != nil {
		t.Fatalf("someone else's installation: %v, %v", ok, err)
	}
	if _, err := a.UserCanSeeInstallation(context.Background(), "bad", 7); err == nil {
		t.Fatal("a bad code was accepted")
	}
}

func TestRepositoryOf(t *testing.T) {
	s := func(v string) *string { return &v }
	cases := []struct {
		link *string
		want Repository
		ok   bool
	}{
		{s("https://github.com/acme/shop"), Repository{"acme", "shop"}, true},
		{s("https://GitHub.com/acme/shop.git"), Repository{"acme", "shop"}, true},
		{s("https://gitlab.com/acme/shop"), Repository{}, false},
		{s("https://github.com/acme"), Repository{}, false},
		{nil, Repository{}, false},
	}
	for _, c := range cases {
		got, ok := RepositoryOf(c.link, "https://github.com")
		if got != c.want || ok != c.ok {
			t.Errorf("RepositoryOf(%v) = %+v, %v", c.link, got, ok)
		}
	}
}

func TestGraphQLURL(t *testing.T) {
	if got := graphqlURL("https://api.github.com"); got != "https://api.github.com/graphql" {
		t.Error(got)
	}
	if got := graphqlURL("https://ghe.acme.test/api/v3"); got != "https://ghe.acme.test/api/graphql" {
		t.Error(got)
	}
}
