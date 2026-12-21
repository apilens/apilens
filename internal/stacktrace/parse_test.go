package stacktrace

import (
	"reflect"
	"strings"
	"testing"
)

const pythonChained = `Traceback (most recent call last):
  File "/app/orders.py", line 42, in load
    row = db.fetch(order_id)
  File "/usr/lib/python3.12/site-packages/db.py", line 7, in fetch
    raise LookupError(order_id)
LookupError: 77

The above exception was the direct cause of the following exception:

Traceback (most recent call last):
  File "/app/main.py", line 10, in handler
    order = load(order_id)
  File "/app/orders.py", line 44, in load
    raise KeyError(order_id)
KeyError: 'x'`

const nodeStack = `Error: boom
    at loadOrder (/app/src/orders.js:42:11)
    at /app/node_modules/express/lib/router.js:10:5
    at async handler (/app/src/server.js:7:3)
Caused by: TypeError: bad id
    at parse (/app/src/id.js:3:9)`

const javaStack = `java.lang.IllegalStateException: boom
	at java.base/java.util.Objects.requireNonNull(Objects.java:233)
	at com.shop.orders.OrderService.load(OrderService.java:42)
	at com.shop.web.Controller.get(Controller.java:10)
Caused by: java.sql.SQLException: down
	at com.shop.db.Pool.acquire(Pool.java:5)
	... 12 more`

func TestParse(t *testing.T) {
	for name, tc := range map[string]struct {
		payload string
		want    *Stack
	}{
		"python chain: raised first, frames innermost first, source kept": {
			pythonChained,
			&Stack{Runtime: "python", Exceptions: []Exception{
				{Relation: "raised", Type: "KeyError", Message: "'x'", Frames: []Frame{
					{Function: "load", File: "/app/orders.py", Line: 44, InApp: true, Source: "raise KeyError(order_id)"},
					{Function: "handler", File: "/app/main.py", Line: 10, InApp: true, Source: "order = load(order_id)"},
				}},
				{Relation: "cause", Type: "LookupError", Message: "77", Frames: []Frame{
					{Function: "fetch", File: "/usr/lib/python3.12/site-packages/db.py", Line: 7, InApp: false, Source: "raise LookupError(order_id)"},
					{Function: "load", File: "/app/orders.py", Line: 42, InApp: true, Source: "row = db.fetch(order_id)"},
				}},
			}},
		},
		"node: caused by, anonymous frame, no source line": {
			nodeStack,
			&Stack{Runtime: "node", Exceptions: []Exception{
				{Relation: "raised", Type: "Error", Message: "boom", Frames: []Frame{
					{Function: "loadOrder", File: "/app/src/orders.js", Line: 42, Column: 11, InApp: true},
					{File: "/app/node_modules/express/lib/router.js", Line: 10, Column: 5, InApp: false},
					{Function: "handler", File: "/app/src/server.js", Line: 7, Column: 3, InApp: true},
				}},
				{Relation: "cause", Type: "TypeError", Message: "bad id", Frames: []Frame{
					{Function: "parse", File: "/app/src/id.js", Line: 3, Column: 9, InApp: true},
				}},
			}},
		},
		"jvm: module is the class, library frames are not in-app, no source": {
			javaStack,
			&Stack{Runtime: "java", Exceptions: []Exception{
				{Relation: "raised", Type: "java.lang.IllegalStateException", Message: "boom", Frames: []Frame{
					{Function: "requireNonNull", Module: "java.util.Objects", File: "Objects.java", Line: 233, InApp: false},
					{Function: "load", Module: "com.shop.orders.OrderService", File: "OrderService.java", Line: 42, InApp: true},
					{Function: "get", Module: "com.shop.web.Controller", File: "Controller.java", Line: 10, InApp: true},
				}},
				{Relation: "cause", Type: "java.sql.SQLException", Message: "down", Frames: []Frame{
					{Function: "acquire", Module: "com.shop.db.Pool", File: "Pool.java", Line: 5, InApp: true},
				}},
			}},
		},
		"truncated text keeps the frames and reports the cut": {
			"Error: boom\n    at a (/app/a.js:1:2)\n…[300 chars truncated]…\n    at b (/app/b.js:3:4)",
			&Stack{Runtime: "node", Truncated: 300, Exceptions: []Exception{
				{Relation: "raised", Type: "Error", Message: "boom", Frames: []Frame{
					{Function: "a", File: "/app/a.js", Line: 1, Column: 2, InApp: true},
					{Function: "b", File: "/app/b.js", Line: 3, Column: 4, InApp: true},
				}},
			}},
		},
		"unknown runtime yields no stack": {"goroutine 1 [running]:\nmain.main()\n\t/app/main.go:10 +0x1d", nil},
		"plain text yields no stack":      {"just a message", nil},
		"empty yields no stack":           {"", nil},
	} {
		t.Run(name, func(t *testing.T) {
			got := Parse(tc.payload)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("Parse =\n%+v\nwant\n%+v", got, tc.want)
			}
		})
	}
}

func TestParseTellsDuringHandlingFromDirectCause(t *testing.T) {
	text := strings.Replace(pythonChained, "The above exception was the direct cause of the following exception:",
		"During handling of the above exception, another exception occurred:", 1)
	got := Parse(text)
	if got == nil || len(got.Exceptions) != 2 || got.Exceptions[1].Relation != "context" {
		t.Fatalf("Parse = %+v, want a context exception behind the raised one", got)
	}
}

func TestFramesHoldOnlyTheSourceLineNeverVariables(t *testing.T) {
	payload := "Traceback (most recent call last):\n  File \"/app/a.py\", line 1, in f\n    x = 1\n    password = 'hunter2'\nValueError: bad\n\nLocals:\n    password = 'hunter2'"
	frames := Parse(payload).Exceptions[0].Frames
	if len(frames) != 1 || frames[0].Source != "x = 1" {
		t.Fatalf("frames = %+v, want one frame with only its source line", frames)
	}
}

func TestTopInAppIsTheFirstInAppFrameOfTheRaisedExceptionElseItsCause(t *testing.T) {
	s := Parse(javaStack)
	if top := s.TopInApp(); top == nil || top.Module != "com.shop.orders.OrderService" {
		t.Fatalf("TopInApp = %+v", top)
	}
	onlyLibs := Parse("Traceback (most recent call last):\n  File \"/usr/lib/python3/site-packages/x.py\", line 1, in f\nValueError: bad\n")
	if onlyLibs.TopInApp() != nil {
		t.Fatalf("a stack of libraries has no in-app frame: %+v", onlyLibs.TopInApp())
	}
}
