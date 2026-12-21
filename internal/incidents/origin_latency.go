package incidents

// latencyOnly is whether the Failure is only a slow response, as for an
// Incident raised by latency rules.
func (f Failure) latencyOnly() bool { return f.StatusFrom == 0 && f.SlowerThanMs > 0 }

// slowOrigin is where the time of a slow request is spent. It steps into the
// outbound call holding most of the request's time, and stops at the hop
// whose own work holds it: no call holds most of the time, or the call went
// to a host that is not an app of the project.
func (g traceGraph) slowOrigin(r walkRequest, depth int) originRef {
	if depth >= maxOriginDepth {
		return originRef{App: r.App}
	}
	var longest call
	for _, c := range g.calls(r) {
		if c.Out.DurationMs > longest.Out.DurationMs {
			longest = c
		}
	}
	if longest.Out.DurationMs*2 <= r.DurationMs {
		return originRef{App: r.App}
	}
	if longest.Callee == nil {
		return dependencyOrigin(r, longest)
	}
	return g.slowOrigin(*longest.Callee, depth+1)
}
