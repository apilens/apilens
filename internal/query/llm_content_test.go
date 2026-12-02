package query

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/platform/authn"
)

type permAuthorizer struct {
	err  error
	seen []authz.Permission
}

func (a *permAuthorizer) AuthorizeProject(_ context.Context, _ authn.Principal, _ string, perm authz.Permission) (authz.Target, error) {
	a.seen = append(a.seen, perm)
	return authz.Target{}, a.err
}

// ai.content.read gates content: granted, denied (forbidden or hidden), and
// a check that cannot be answered costs only the content (unavailable); a
// read key asks nothing and never reads it.
func TestContentAccess(t *testing.T) {
	user := authn.Principal{Kind: authn.KindUser, UserID: uuid.New()}
	for name, tc := range map[string]struct {
		err  error
		want string
	}{
		"granted":     {nil, ""},
		"forbidden":   {authz.ErrForbidden, contentHidden},
		"not visible": {authz.ErrNoResource, contentHidden},
		"unavailable": {authz.ErrUnavailable, contentUnavailable},
	} {
		a := &permAuthorizer{err: tc.err}
		ctx := context.WithValue(context.Background(), principalKey{}, scope{ProjectID: uuid.New(), content: projectContentGate(a, user, "shop")})
		if got := contentAccess(ctx); got != tc.want {
			t.Errorf("%s: access = %q, want %q", name, got, tc.want)
		}
		if len(a.seen) != 1 || a.seen[0] != authz.ProjectReadAIContent {
			t.Errorf("%s: checked %v", name, a.seen)
		}
	}
	// A read key (no gate), or a key principal, never reads content and asks nothing.
	a := &permAuthorizer{}
	if g := projectContentGate(a, authn.Principal{Kind: authn.KindAPIKey}, "shop"); g != nil {
		t.Error("a key got a content gate")
	}
	ctx := context.WithValue(context.Background(), principalKey{}, scope{ProjectID: uuid.New()})
	if got := contentAccess(ctx); got != contentHidden {
		t.Errorf("read key: %q", got)
	}
}

func TestAssembleContent(t *testing.T) {
	r := contentRow{hashes: []string{"a", "gone", "b"}, reply: "c", truncated: true}
	out := assemble(r, map[string]string{
		"a": `{"role":"system","text":"Be brief."}`,
		"b": `{"role":"assistant","text":"","tool_calls":[{"id":"1","name":"lookup","arguments":"{}"}]}`,
		"c": `{"role":"assistant","text":"Done.","truncated":true}`,
	})
	if out.State != contentCaptured || len(out.Messages) != 2 || out.Expired != 1 || !out.Truncated || out.Reply == nil || !out.Reply.Truncated {
		t.Fatalf("assemble = %+v", out)
	}
	if out.Messages[0].ToolCalls == nil || len(out.Messages[1].ToolCalls) != 1 || out.Messages[1].ToolCalls[0].Name != "lookup" {
		t.Errorf("tool calls = %+v", out.Messages)
	}
	if out := assemble(contentRow{reply: "gone"}, nil); out.Reply != nil || out.Expired != 1 {
		t.Errorf("expired reply = %+v", out)
	}
}
