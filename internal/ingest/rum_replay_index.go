package ingest

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// Search inside recordings (ADR 0024): the clicks and console lines of a
// segment are copied out of its recorder events into columns of its row. The
// SDK writes both as custom events with a tag (ADR 0022); every other event
// belongs to the recorder and is skipped as raw bytes.

const (
	replayClickTag   = "apilens.click"
	replayConsoleTag = "apilens.console"

	// A segment is five seconds; these only bound a page that misbehaves.
	maxReplayIndexClicks  = 200
	maxReplayIndexConsole = 200
	maxReplayClickChars   = 200
	maxReplayConsoleChars = 500
)

// replayTagMark is in every event worth decoding.
var replayTagMark = []byte(`"apilens.c`)

var replayConsoleLevels = map[string]bool{"log": true, "info": true, "warn": true, "error": true, "debug": true}

// replayCustomEvent is a recorder event of type 5 as the SDK writes it.
type replayCustomEvent struct {
	Type      int     `json:"type"`
	Timestamp float64 `json:"timestamp"`
	Data      struct {
		Tag     string `json:"tag"`
		Payload struct {
			Selector string `json:"selector"`
			Text     string `json:"text"`
			Label    string `json:"label"`
			Level    string `json:"level"`
			Message  string `json:"message"`
		} `json:"payload"`
	} `json:"data"`
}

// replayIndex returns the clicks and console lines in events, a valid JSON
// array of recorder events, in the order they were recorded.
func replayIndex(events []byte) (clicks []pipeline.RumReplayClick, lines []pipeline.RumReplayConsoleLine) {
	if !bytes.Contains(events, replayTagMark) {
		return nil, nil
	}
	eachArrayElement(events, func(raw []byte) bool {
		if !bytes.Contains(raw, replayTagMark) {
			return true
		}
		var ev replayCustomEvent
		if json.Unmarshal(raw, &ev) != nil || ev.Type != 5 || ev.Timestamp <= 0 {
			return true
		}
		at := time.UnixMilli(int64(ev.Timestamp)).UTC()
		p := ev.Data.Payload
		switch ev.Data.Tag {
		case replayClickTag:
			if len(clicks) < maxReplayIndexClicks && p.Selector != "" {
				text := strings.TrimSpace(p.Text)
				if text == "" {
					text = strings.TrimSpace(p.Label)
				}
				clicks = append(clicks, pipeline.RumReplayClick{At: at, Target: truncate(p.Selector, maxReplayClickChars), Text: truncate(text, maxReplayClickChars)})
			}
		case replayConsoleTag:
			if len(lines) < maxReplayIndexConsole && p.Message != "" {
				level := p.Level
				if !replayConsoleLevels[level] {
					level = "log"
				}
				lines = append(lines, pipeline.RumReplayConsoleLine{At: at, Level: level, Message: truncate(p.Message, maxReplayConsoleChars)})
			}
		}
		return len(clicks) < maxReplayIndexClicks || len(lines) < maxReplayIndexConsole
	})
	return clicks, lines
}

// eachArrayElement calls fn with the bytes of every element of the JSON
// array doc, in order, until fn returns false. doc must be valid JSON;
// nothing is decoded.
func eachArrayElement(doc []byte, fn func(raw []byte) bool) {
	depth, start := 0, -1
	for i := 0; i < len(doc); i++ {
		switch c := doc[i]; c {
		case '"':
			if depth == 1 && start < 0 {
				start = i
			}
			for i++; i < len(doc) && doc[i] != '"'; i++ {
				if doc[i] == '\\' {
					i++
				}
			}
		case '[', '{':
			if depth == 1 && start < 0 {
				start = i
			}
			depth++
		case ']', '}':
			depth--
			if depth == 0 {
				if start >= 0 {
					fn(bytes.TrimSpace(doc[start:i]))
				}
				return
			}
		case ',':
			if depth == 1 {
				if start >= 0 && !fn(bytes.TrimSpace(doc[start:i])) {
					return
				}
				start = -1
			}
		case ' ', '\t', '\n', '\r':
		default:
			if depth == 1 && start < 0 {
				start = i
			}
		}
	}
}
