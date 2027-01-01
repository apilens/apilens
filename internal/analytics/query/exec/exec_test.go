package exec

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestSettingsCarryReadLimits(t *testing.T) {
	s := Settings(DefaultLimits[Interactive], "c")
	for k, want := range map[string]any{
		"readonly": 2, "read_overflow_mode": "throw", "max_rows_to_read": uint64(2_000_000_000),
		"max_bytes_to_read": uint64(200_000_000_000), "log_comment": "c",
	} {
		if s[k] != want {
			t.Errorf("%s = %v, want %v", k, s[k], want)
		}
	}
	if _, ok := Settings(Limits{MaxExecution: time.Second}, "")["max_bytes_to_read"]; ok {
		t.Error("max_bytes_to_read set without a limit")
	}
}

func TestLimiterCapsEachProject(t *testing.T) {
	l := NewLimiter(2)
	a, b := uuid.New(), uuid.New()
	r1, err := l.Acquire(context.Background(), a)
	if err != nil {
		t.Fatal(err)
	}
	r2, ok := l.TryAcquire(a)
	if !ok {
		t.Fatal("second slot refused")
	}
	if _, ok := l.TryAcquire(a); ok {
		t.Fatal("third slot granted")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := l.Acquire(ctx, a); !errors.Is(err, ErrBusy) {
		t.Fatalf("acquire on a full project = %v, want ErrBusy", err)
	}
	rb, ok := l.TryAcquire(b)
	if !ok {
		t.Fatal("another project is limited too")
	}
	rb()
	r1()
	r3, ok := l.TryAcquire(a)
	if !ok {
		t.Fatal("a released slot stayed taken")
	}
	r2()
	r3()
}
