package alerts

// SetForceRawAI makes every AI alert read use the raw calls instead of the
// minute rollup, so tests can check that the two paths agree.
func SetForceRawAI(raw bool) { forceRawAI = raw }
