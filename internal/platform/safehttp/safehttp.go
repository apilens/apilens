// Package safehttp builds HTTP clients for requests to URLs a tenant
// configured (alert webhooks, health checks, SSO identity providers), so
// they cannot reach the server's own network.
package safehttp

import (
	"errors"
	"net"
	"net/http"
	"net/netip"
	"syscall"
	"time"
)

// ErrBlockedAddress is returned by the dialer of a guarded client for a
// non-public address.
var ErrBlockedAddress = errors.New("address not allowed")

// NewClient returns a client whose requests time out after timeout, that
// follows no redirects, uses no proxy and, unless allowPrivate, refuses to
// connect to a non-public address (ErrBlockedAddress). The address is
// checked when the connection is dialed, after DNS resolution, so a public
// name that resolves to a private address is refused too.
func NewClient(allowPrivate bool, timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	if !allowPrivate {
		dialer.Control = func(_, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil || !PublicAddr(ap.Addr()) {
				return ErrBlockedAddress
			}
			return nil
		}
	}
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           dialer.DialContext,
			TLSHandshakeTimeout:   5 * time.Second,
			ResponseHeaderTimeout: timeout,
			MaxIdleConnsPerHost:   2,
			IdleConnTimeout:       90 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// cgnat is carrier-grade NAT (100.64.0.0/10), not covered by IsPrivate.
var cgnat = netip.MustParsePrefix("100.64.0.0/10")

// PublicAddr reports whether a is a globally routable unicast address.
func PublicAddr(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsValid() || a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() ||
		a.IsInterfaceLocalMulticast() || a.IsMulticast() || a.IsUnspecified() {
		return false
	}
	return !(a.Is4() && cgnat.Contains(a))
}
