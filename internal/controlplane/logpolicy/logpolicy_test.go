package logpolicy

import (
	"errors"
	"strings"
	"testing"
)

func TestValidate(t *testing.T) {
	for _, level := range []string{"", "TRACE", "DEBUG", "INFO", "WARNING", "ERROR"} {
		if err := (Policy{MinLevel: level}).Validate(); err != nil {
			t.Errorf("min level %q refused: %v", level, err)
		}
	}
	for _, level := range []string{"CRITICAL", "warning", "FATAL", "NOTICE"} {
		err := (Policy{MinLevel: level}).Validate()
		if !errors.Is(err, ErrInvalid) {
			t.Errorf("min level %q: err = %v, want ErrInvalid", level, err)
		}
	}
}

func TestDrops(t *testing.T) {
	cases := []struct {
		min, level string
		want       bool
	}{
		{"", "TRACE", false},
		{"WARNING", "TRACE", true},
		{"WARNING", "DEBUG", true},
		{"WARNING", "INFO", true},
		{"WARNING", "WARNING", false},
		{"WARNING", "ERROR", false},
		{"WARNING", "CRITICAL", false},
		{"ERROR", "WARNING", true},
		{"ERROR", "ERROR", false},
		{"ERROR", "CRITICAL", false},
		{"WARNING", "UNKNOWN", false},
	}
	for _, c := range cases {
		if got := (Policy{MinLevel: c.min}).Drops(c.level, "app", "msg"); got != c.want {
			t.Errorf("min %q drops %q = %v, want %v", c.min, c.level, got, c.want)
		}
	}
}

func TestValidateRules(t *testing.T) {
	ok := []Rule{{Kind: KindLogger, Pattern: "urllib3"}, {Kind: KindMessageExact, Pattern: "x", MaxLevel: "WARNING"}, {Kind: KindMessageGlob, Pattern: "health *", MaxLevel: "INFO"}}
	if err := (Policy{Rules: ok}).Validate(); err != nil {
		t.Fatalf("valid rules refused: %v", err)
	}
	bad := map[string]Rule{
		"drops[0].kind":      {Kind: "regex", Pattern: "x"},
		"drops[0].pattern":   {Kind: KindLogger, Pattern: "  "},
		"drops[0].max_level": {Kind: KindLogger, Pattern: "x", MaxLevel: "ERROR"},
	}
	for field, r := range bad {
		var inv *InvalidError
		if err := (Policy{Rules: []Rule{r}}).Validate(); !errors.As(err, &inv) || inv.Field != field {
			t.Errorf("%+v: err = %v, want field %s", r, err, field)
		}
	}
	for _, level := range []string{"CRITICAL", "error", "FATAL"} {
		if err := (Policy{Rules: []Rule{{Kind: KindLogger, Pattern: "x", MaxLevel: level}}}).Validate(); !errors.Is(err, ErrInvalid) {
			t.Errorf("max_level %q accepted", level)
		}
	}
	long := Rule{Kind: KindMessageExact, Pattern: strings.Repeat("a", MaxPatternLen+1)}
	if err := (Policy{Rules: []Rule{long}}).Validate(); !errors.Is(err, ErrInvalid) {
		t.Error("overlong pattern accepted")
	}
	if err := (Policy{Rules: make([]Rule, MaxRules+1)}).Validate(); !errors.Is(err, ErrInvalid) {
		t.Error("51 rules accepted")
	}
}

func TestRuleDrops(t *testing.T) {
	p := Compile(Policy{Rules: []Rule{
		{Kind: KindLogger, Pattern: "urllib3"},
		{Kind: KindMessageExact, Pattern: "cache miss"},
		{Kind: KindMessageGlob, Pattern: "health check *"},
		{Kind: KindMessageGlob, Pattern: "a.b?[c]\\d"},
		{Kind: KindMessageExact, Pattern: "scoped", MaxLevel: "DEBUG"},
	}})
	cases := []struct {
		level, logger, msg string
		want               bool
	}{
		{"INFO", "urllib3", "x", true},
		{"INFO", "urllib3.connectionpool", "x", true},
		{"INFO", "urllib3x", "x", false},
		{"INFO", "myurllib3", "x", false},
		{"INFO", "app", "cache miss", true},
		{"INFO", "app", "cache miss now", false},
		{"INFO", "app", "health check /ping", true},
		{"INFO", "app", "health check ", true},
		{"INFO", "app", "the health check x", false},
		{"INFO", "app", "Health check x", false},
		{"INFO", "app", "a.b?[c]\\d", true},
		{"INFO", "app", "aXb?[c]\\d", false},
		{"INFO", "app", "a.bX[c]\\d", false},
		{"DEBUG", "app", "scoped", true},
		{"INFO", "app", "scoped", false},
		{"INFO", "app", "multi\nline", false},
	}
	for _, c := range cases {
		if got := p.Drops(c.level, c.logger, c.msg); got != c.want {
			t.Errorf("%s %q %q = %v, want %v", c.level, c.logger, c.msg, got, c.want)
		}
	}
}

func TestRulesNeverDropErrorAndAbove(t *testing.T) {
	p := Compile(Policy{MinLevel: "ERROR", Rules: []Rule{
		{Kind: KindLogger, Pattern: "urllib3"},
		{Kind: KindMessageExact, Pattern: "boom"},
		{Kind: KindMessageGlob, Pattern: "*"},
	}})
	for _, level := range []string{"ERROR", "CRITICAL"} {
		if p.Drops(level, "urllib3", "boom") {
			t.Errorf("%s line dropped", level)
		}
	}
	for _, level := range []string{"TRACE", "DEBUG", "INFO", "WARNING"} {
		if !p.Drops(level, "urllib3", "boom") {
			t.Errorf("%s line kept", level)
		}
	}
}

func TestDecode(t *testing.T) {
	p, err := Decode("INFO", encodeRules([]Rule{{Kind: KindLogger, Pattern: "x"}}))
	if err != nil || p.MinLevel != "INFO" || len(p.Rules) != 1 {
		t.Fatalf("Decode = %+v, %v", p, err)
	}
	if p, err = Decode("", []byte("[]")); err != nil || len(p.Rules) != 0 {
		t.Fatalf("empty = %+v, %v", p, err)
	}
	if _, err = Decode("", []byte("{")); err == nil {
		t.Error("garbage decoded")
	}
}
