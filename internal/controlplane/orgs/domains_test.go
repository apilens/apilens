package orgs

import (
	"context"
	"errors"
	"testing"
)

// fakeResolver answers TXT lookups from a map and records what it was asked.
type fakeResolver struct {
	records map[string][]string
	err     error
	asked   []string
	// deadline reports whether the lookup context carried a deadline.
	deadline bool
}

func (f *fakeResolver) LookupTXT(ctx context.Context, name string) ([]string, error) {
	f.asked = append(f.asked, name)
	_, f.deadline = ctx.Deadline()
	if f.err != nil {
		return nil, f.err
	}
	return f.records[name], nil
}

func TestDomainTXTRecord(t *testing.T) {
	if got := (DomainStatus{Domain: "acme.com", Token: "abc"}).TXTRecord(); got != "apilens-verification=abc" {
		t.Fatalf("TXTRecord = %q", got)
	}
	if a, b := newDomainToken(), newDomainToken(); len(a) != 32 || a == b {
		t.Fatalf("tokens %q, %q: want 32 random hex characters", a, b)
	}
}

func TestHasTXT(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef"
	for _, tc := range []struct {
		name    string
		records []string
		err     error
		want    bool
	}{
		{"matching record among others", []string{"v=spf1 -all", "apilens-verification=" + token}, nil, true},
		{"surrounding spaces", []string{"  apilens-verification=" + token + " "}, nil, true},
		{"another organization's token", []string{"apilens-verification=ffffffffffffffffffffffffffffffff"}, nil, false},
		{"prefix only", []string{"apilens-verification="}, nil, false},
		{"token without prefix", []string{token}, nil, false},
		{"no records", nil, nil, false},
		{"lookup fails", nil, errors.New("timeout"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := &fakeResolver{records: map[string][]string{"acme.com": tc.records}, err: tc.err}
			s := (&Service{}).WithResolver(r)
			if got := s.hasTXT(context.Background(), "acme.com", token); got != tc.want {
				t.Fatalf("hasTXT = %v, want %v", got, tc.want)
			}
			if len(r.asked) != 1 || r.asked[0] != "acme.com" || !r.deadline {
				t.Fatalf("asked %v (deadline %v), want one bounded lookup of the domain itself", r.asked, r.deadline)
			}
		})
	}
}
