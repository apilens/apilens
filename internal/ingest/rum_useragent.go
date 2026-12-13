package ingest

import "strings"

// reduceUserAgent keeps what a page's audience looks like and nothing that
// tells two visitors apart (ADR 0019): the browser family and its major
// version, the operating system and the device class. The header itself is
// not stored. It is a handful of substring checks on purpose: the long tail
// of user agents is "Other", not a parser dependency.
func reduceUserAgent(ua string) (browser, version, os, device string) {
	if strings.TrimSpace(ua) == "" {
		return "Other", "", "Other", "other"
	}
	lower := strings.ToLower(ua)
	has := func(s string) bool { return strings.Contains(ua, s) }

	switch {
	case has("Windows"):
		os = "Windows"
	case has("iPhone"), has("iPad"), has("iPod"):
		os = "iOS"
	case has("Android"):
		os = "Android"
	case has("CrOS"):
		os = "ChromeOS"
	case has("Macintosh"), has("Mac OS X"):
		os = "macOS"
	case has("Linux"), has("X11"):
		os = "Linux"
	default:
		os = "Other"
	}

	// Order matters: Edge, Opera and Samsung Internet also say Chrome, and
	// every Chromium browser also says Safari.
	for _, b := range []struct{ token, name string }{
		{"Edg/", "Edge"}, {"EdgA/", "Edge"}, {"EdgiOS/", "Edge"},
		{"OPR/", "Opera"}, {"SamsungBrowser/", "Samsung Internet"},
		{"Firefox/", "Firefox"}, {"FxiOS/", "Firefox"},
		{"Chrome/", "Chrome"}, {"CriOS/", "Chrome"},
	} {
		if v, ok := majorAfter(ua, b.token); ok {
			browser, version = b.name, v
			break
		}
	}
	if browser == "" {
		if has("Safari/") {
			browser = "Safari"
			version, _ = majorAfter(ua, "Version/")
		} else {
			browser = "Other"
		}
	}

	switch {
	case strings.Contains(lower, "bot"), strings.Contains(lower, "crawler"), strings.Contains(lower, "spider"), has("HeadlessChrome"), has("Lighthouse"):
		device = "bot"
	case has("iPad"), has("Tablet"), os == "Android" && !has("Mobile"):
		device = "tablet"
	case has("Mobi"), has("iPhone"), has("iPod"):
		device = "mobile"
	default:
		device = "desktop"
	}
	return browser, version, os, device
}

// majorAfter returns the digits that follow token in ua, at most four.
func majorAfter(ua, token string) (string, bool) {
	i := strings.Index(ua, token)
	if i < 0 {
		return "", false
	}
	rest := ua[i+len(token):]
	n := 0
	for n < len(rest) && n < 4 && rest[n] >= '0' && rest[n] <= '9' {
		n++
	}
	return rest[:n], true
}
