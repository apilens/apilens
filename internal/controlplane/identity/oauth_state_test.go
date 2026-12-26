package identity

import (
	"context"
	"errors"
	"sync"
	"time"
)

// memStates is an in-memory OAuthStateStore for the SSO sign-in tests.
type memStates struct {
	mu   sync.Mutex
	m    map[string]OAuthState
	ttls map[string]time.Duration
	err  error
}

func newMemStates() *memStates {
	return &memStates{m: map[string]OAuthState{}, ttls: map[string]time.Duration{}}
}

func (s *memStates) Put(_ context.Context, state string, st OAuthState, ttl time.Duration) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	if _, ok := s.m[state]; ok {
		return errors.New("collision")
	}
	s.m[state], s.ttls[state] = st, ttl
	return nil
}

func (s *memStates) Take(_ context.Context, state string) (OAuthState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, ok := s.m[state]
	if !ok {
		return OAuthState{}, ErrOAuthStateNotFound
	}
	delete(s.m, state)
	return st, nil
}
