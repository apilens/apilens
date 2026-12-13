package ingest

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestEachArrayElement(t *testing.T) {
	for doc, want := range map[string][]string{
		`[]`:    nil,
		` [ ] `: nil,
		`[1]`:   {`1`},
		`[1, "a,]b\"[", {"k":[1,{"x":"}"}]}, [2,3] ,null]`: {`1`, `"a,]b\"["`, `{"k":[1,{"x":"}"}]}`, `[2,3]`, `null`},
		"[\n {\"a\":1},\n {\"b\":\"\\\\\"}\n]":             {`{"a":1}`, `{"b":"\\"}`},
	} {
		var got []string
		eachArrayElement([]byte(doc), func(raw []byte) bool { got = append(got, string(raw)); return true })
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("%s: got %q, want %q", doc, got, want)
		}
	}
	n := 0
	eachArrayElement([]byte(`[1,2,3]`), func([]byte) bool { n++; return n < 2 })
	if n != 2 {
		t.Errorf("stopped after %d elements, want 2", n)
	}
}

func TestReplayIndex(t *testing.T) {
	events := `[{"type":4,"data":{"href":"https://app.example.com/"},"timestamp":1792670340000},` +
		// A DOM text that only looks like a click event is not one.
		`{"type":3,"data":{"source":0,"texts":[{"id":4,"value":"apilens.click \"apilens.console"}]},"timestamp":1792670340100},` +
		`{"type":5,"data":{"tag":"apilens.click","payload":{"selector":"button#pay.btn.primary","tag":"button","id":"pay","text":" Pay now "}},"timestamp":1792670341000},` +
		`{"type":5,"data":{"tag":"apilens.click","payload":{"selector":"a.nav","label":"Orders"}},"timestamp":1792670342000},` +
		`{"type":5,"data":{"tag":"apilens.click","payload":{"selector":"div.card"}},"timestamp":1792670342500},` +
		`{"type":5,"data":{"tag":"apilens.console","payload":{"level":"error","message":"payment declined: card_expired"}},"timestamp":1792670343000},` +
		`{"type":5,"data":{"tag":"apilens.console","payload":{"level":"trace","message":"odd level"}},"timestamp":1792670343500},` +
		// Ignored: another tag, a payload of the wrong shape, no selector, no time.
		`{"type":5,"data":{"tag":"apilens.network","payload":{"method":"GET","url":"https://api.example.com/apilens.click"}},"timestamp":1792670344000},` +
		`{"type":5,"data":{"tag":"apilens.click","payload":{"selector":7}},"timestamp":1792670344100},` +
		`{"type":5,"data":{"tag":"apilens.click","payload":{"text":"no element"}},"timestamp":1792670344200},` +
		`{"type":5,"data":{"tag":"apilens.console","payload":{"level":"log","message":"no time"}}},` +
		`{"type":5,"data":{"tag":"apilens.console","payload":{"level":"warn","message":"` + strings.Repeat("é", 600) + `"}},"timestamp":1792670345000}]`
	clicks, lines := replayIndex([]byte(events))
	at := func(ms int64) time.Time { return time.UnixMilli(ms).UTC() }
	if len(clicks) != 3 ||
		clicks[0].Target != "button#pay.btn.primary" || clicks[0].Text != "Pay now" || !clicks[0].At.Equal(at(1792670341000)) ||
		clicks[1].Target != "a.nav" || clicks[1].Text != "Orders" ||
		clicks[2].Target != "div.card" || clicks[2].Text != "" {
		t.Errorf("clicks = %+v", clicks)
	}
	if len(lines) != 3 ||
		lines[0].Level != "error" || lines[0].Message != "payment declined: card_expired" || !lines[0].At.Equal(at(1792670343000)) ||
		lines[1].Level != "log" || lines[1].Message != "odd level" ||
		lines[2].Level != "warn" || len([]rune(lines[2].Message)) > maxReplayConsoleChars+1 {
		t.Errorf("console = %+v", lines)
	}

	if c, l := replayIndex([]byte(`[{"type":2,"data":{}},{"type":3}]`)); c != nil || l != nil {
		t.Errorf("a segment without tagged events: %v, %v", c, l)
	}

	// The caps hold whatever a page sends.
	var b strings.Builder
	b.WriteString("[")
	for i := 0; i < 500; i++ {
		fmt.Fprintf(&b, `{"type":5,"data":{"tag":"apilens.click","payload":{"selector":"b.n%d"}},"timestamp":%d},`, i, 1792670340000+i)
		fmt.Fprintf(&b, `{"type":5,"data":{"tag":"apilens.console","payload":{"level":"log","message":"line %d"}},"timestamp":%d},`, i, 1792670340000+i)
	}
	b.WriteString(`{"type":3}]`)
	clicks, lines = replayIndex([]byte(b.String()))
	if len(clicks) != maxReplayIndexClicks || len(lines) != maxReplayIndexConsole || clicks[199].Target != "b.n199" {
		t.Errorf("capped at %d clicks and %d lines", len(clicks), len(lines))
	}
}
