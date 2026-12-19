package fingerprint

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"regexp"
	"strings"
)

// Fingerprints of error responses (ADR 0017, Incidents ticket 13): a response
// with status 400 or above groups by its status plus its normalised response
// message, so faults that raise no exception become Issues too. sql.go holds
// the same rules as ClickHouse SQL for rows stored before they were stamped.

// MaxResponseMessageChars cuts the first line of a body that is not JSON.
const MaxResponseMessageChars = 200

var (
	firstLine     = regexp.MustCompile(`^ *([^\r\n]*)`)
	emailPattern  = `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`
	quotedPattern = `"[^"]*"|'[^']*'`
	emailRe       = regexp.MustCompile(emailPattern)
	quotedRe      = regexp.MustCompile(quotedPattern)
)

// serverCausedKeywords mark a 4xx message as suggested server-caused.
var serverCausedKeywords = []string{"disk", "database", "connection refused", "timeout", "out of memory", "unavailable", "internal"}

// ResponseMessage is the message of an error response body: for a JSON object
// the first non-empty string of message, error.message, error (a string),
// detail, title and errors[0].message; for any other body its first line, up
// to MaxResponseMessageChars characters. A body without one gives "".
func ResponseMessage(body string) string {
	var obj map[string]json.RawMessage
	if json.Unmarshal([]byte(body), &obj) == nil && obj != nil {
		return jsonMessage(obj)
	}
	line := []rune(firstLine.FindStringSubmatch(body)[1])
	if len(line) > MaxResponseMessageChars {
		line = line[:MaxResponseMessageChars]
	}
	return string(line)
}

func jsonMessage(obj map[string]json.RawMessage) string {
	str := func(raw json.RawMessage) string {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return ""
		}
		return s
	}
	field := func(raw json.RawMessage, key string) string {
		var inner map[string]json.RawMessage
		if json.Unmarshal(raw, &inner) != nil {
			return ""
		}
		return str(inner[key])
	}
	var first json.RawMessage
	var list []json.RawMessage
	if json.Unmarshal(obj["errors"], &list) == nil && len(list) > 0 {
		first = list[0]
	}
	for _, m := range []string{
		str(obj["message"]), field(obj["error"], "message"), str(obj["error"]), str(obj["detail"]), str(obj["title"]), field(first, "message"),
	} {
		if m != "" {
			return m
		}
	}
	return ""
}

var (
	htmlPage  = regexp.MustCompile(`(?i)^\s*(<!doctype html|<html)`)
	htmlBreak = regexp.MustCompile(`(?i)<br\s*/?>`)
	htmlTag   = regexp.MustCompile(`(?s)<[^>]*>`)
	// htmlBlocks are the elements an error page states its error in, the
	// most specific first.
	htmlBlocks = []*regexp.Regexp{
		regexp.MustCompile(`(?is)<h1[^>]*>(.*?)</h1>`),
		regexp.MustCompile(`(?is)<pre[^>]*>(.*?)</pre>`),
		regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`),
	}
)

// ResponseLabel is the message shown for an error response: ResponseMessage,
// except that an HTML page gives the first line of its first h1, pre or title
// with any text, else "HTML error page". Fingerprints keep ResponseMessage, so
// a better label never splits an Issue.
func ResponseLabel(body string) string {
	if !htmlPage.MatchString(body) {
		return ResponseMessage(body)
	}
	for _, re := range htmlBlocks {
		m := re.FindStringSubmatch(body)
		if m == nil {
			continue
		}
		text := html.UnescapeString(htmlTag.ReplaceAllString(htmlBreak.ReplaceAllString(m[1], "\n"), ""))
		if line := strings.TrimSpace(ResponseMessage(strings.TrimLeft(text, " \t\r\n"))); line != "" {
			return line
		}
	}
	return "HTML error page"
}

// NormalizeMessage replaces what varies between occurrences of one message:
// emails, quoted values, uuids, hex ids and numbers.
func NormalizeMessage(s string) string {
	s = emailRe.ReplaceAllString(s, "<email>")
	s = quotedRe.ReplaceAllString(s, "<value>")
	return Normalize(s)
}

// Response is the Fingerprint of an error response: its status and the
// normalised message of its body.
func Response(status uint16, body string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("v%d|response|%d|%s", Version, status, NormalizeMessage(ResponseMessage(body)))))
	return hex.EncodeToString(sum[:])[:16]
}

// ServerCaused reports whether a message reads like a fault of the server
// whatever the status says: the built-in keyword list.
func ServerCaused(message string) bool {
	m := strings.ToLower(message)
	for _, k := range serverCausedKeywords {
		if strings.Contains(m, k) {
			return true
		}
	}
	return false
}
