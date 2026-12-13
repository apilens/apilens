package alerts

// SetForceRawDeps makes every dependency alert read use the request rows
// instead of the minute rollup, so tests can check that the two paths agree.
func SetForceRawDeps(raw bool) { forceRawDeps = raw }
