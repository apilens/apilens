package fingerprint

import (
	"regexp"
	"testing"
)

const pythonTrace = `Traceback (most recent call last):
  File "/app/main.py", line 10, in handler
    order = load(order_id)
  File "/app/orders.py", line 42, in load
    raise KeyError(order_id)
  File "/usr/lib/python3.12/site-packages/lib.py", line 5, in helper
KeyError: 'x'`

const javaTrace = `java.lang.IllegalStateException: boom
	at java.base/java.util.Objects.requireNonNull(Objects.java:233)
	at com.shop.orders.OrderService.load(OrderService.java:42)
	at com.shop.web.Controller.get(Controller.java:10)`

const nodeTrace = `Error: boom
    at Object.<anonymous> (/app/node_modules/express/lib/router.js:10:5)
    at loadOrder (/app/src/orders.js:42:11)`

func TestFrame(t *testing.T) {
	for name, tc := range map[string]struct{ payload, want string }{
		"python takes the last frame outside libraries": {pythonTrace, "/app/orders.py:load"},
		"java takes the first non-library frame":        {javaTrace, "com.shop.orders.OrderService.load"},
		"node skips node_modules":                       {nodeTrace, "/app/src/orders.js:loadOrder"},
		"no frame":                                      {"just text", ""},
	} {
		t.Run(name, func(t *testing.T) {
			if got := Frame(tc.payload); got != tc.want {
				t.Fatalf("Frame = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestExceptionIgnoresIdsInTheMessageWhenThereIsNoFrame(t *testing.T) {
	a := Exception("KeyError", "", "order 123 not found")
	b := Exception("KeyError", "", "order 98765 not found")
	if a != b {
		t.Fatalf("messages differing in ids got %s and %s", a, b)
	}
	if c := Exception("KeyError", "", "user 1 not found"); c == a {
		t.Fatalf("different messages share %s", a)
	}
	if !regexp.MustCompile("^[0-9a-f]{16}$").MatchString(a) {
		t.Fatalf("fingerprint %q is not 16 hex digits", a)
	}
}

func TestExceptionSeparatesFramesAndTypes(t *testing.T) {
	if Exception("KeyError", "a.py:f", "m") == Exception("KeyError", "b.py:f", "m") {
		t.Fatal("different top frames share a fingerprint")
	}
	if Exception("KeyError", "a.py:f", "m") != Exception("KeyError", "a.py:f", "other message") {
		t.Fatal("with an in-app frame the message must not matter")
	}
	if Exception("KeyError", "a.py:f", "m") == Exception("ValueError", "a.py:f", "m") {
		t.Fatal("different types share a fingerprint")
	}
}

func TestOfLogUsesTypeAttributeThenMessagePrefix(t *testing.T) {
	withAttr := OfLog("order 1 failed", pythonTrace, "KeyError")
	fromMessage := OfLog("KeyError: order 2 failed", pythonTrace, "")
	if withAttr != fromMessage {
		t.Fatalf("attribute %s vs message prefix %s: same type and frame must group", withAttr, fromMessage)
	}
	if OfLog("KeyError: a", javaTrace, "") == fromMessage {
		t.Fatal("different top frames share a fingerprint")
	}
}

func TestNormalizeReplacesIds(t *testing.T) {
	got := Normalize("order 123 id 3f2b8c1e-0a4d-4e1b-9c3d-123456789abc ptr 0xdeadbeef")
	want := "order <n> id <uuid> ptr <hex>"
	if got != want {
		t.Fatalf("Normalize = %q, want %q", got, want)
	}
}

func TestInAppIsFalseForLibraryAndRuntimeFrames(t *testing.T) {
	for name, tc := range map[string]struct {
		runtime Runtime
		frame   string
		want    bool
	}{
		"python app file":          {Python, "/app/orders.py", true},
		"python site-packages":     {Python, "/usr/lib/python3.12/site-packages/lib.py", false},
		"python frozen":            {Python, "<frozen importlib._bootstrap>", false},
		"node app file":            {Node, "/app/src/orders.js", true},
		"node node_modules":        {Node, "/app/node_modules/express/lib/router.js", false},
		"node internal":            {Node, "node:internal/process", false},
		"java app method":          {Java, "com.shop.orders.OrderService.load", true},
		"java runtime":             {Java, "java.util.Objects.requireNonNull", false},
		"java spring":              {Java, "org.springframework.web.Servlet.service", false},
		"unknown runtime is never": {"cobol", "ORDERS", false},
	} {
		t.Run(name, func(t *testing.T) {
			if got := InApp(tc.runtime, tc.frame); got != tc.want {
				t.Fatalf("InApp(%s, %q) = %v, want %v", tc.runtime, tc.frame, got, tc.want)
			}
		})
	}
}
