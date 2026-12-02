package piiaudit

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
)

// ScanFields are the api_requests columns that carry captured values.
var ScanFields = []string{"raw_path", "request_headers", "response_headers", "request_payload", "response_payload"}

// csvSkip are export columns that never hold captured values: identifiers,
// timings and sizes. Every other column is scanned.
var csvSkip = []string{
	"method", "path", "timestamp", "status_code", "response_time_ms", "request_size", "response_size",
	"project_id", "app_id", "environment", "trace_id", "span_id", "release", "commit", "base_url",
}

// ScanCSV scans an export with a header row. The endpoint is built from the
// method and path columns (raw_path when there is no path); every other
// column except identifiers, timings and sizes is scanned.
func ScanCSV(r io.Reader, s *Scanner) error {
	cr := csv.NewReader(r)
	cr.FieldsPerRecord = -1
	header, err := cr.Read()
	if errors.Is(err, io.EOF) {
		return errors.New("csv: empty file")
	}
	if err != nil {
		return fmt.Errorf("csv: %w", err)
	}
	names := make([]string, len(header))
	col := map[string]int{}
	for i, h := range header {
		names[i] = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(h, "\ufeff")))
		col[names[i]] = i
	}
	pathCol, ok := col["path"]
	if !ok {
		pathCol, ok = col["raw_path"]
	}
	if !ok {
		return errors.New("csv: need a path or raw_path column")
	}
	methodCol, hasMethod := col["method"]
	var scan []int
	for i, name := range names {
		if !slices.Contains(csvSkip, name) {
			scan = append(scan, i)
		}
	}
	for {
		row, err := cr.Read()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("csv: %w", err)
		}
		get := func(i int) string {
			if i < len(row) {
				return row[i]
			}
			return ""
		}
		endpoint := get(pathCol)
		if hasMethod {
			endpoint = get(methodCol) + " " + endpoint
		}
		rec := Record{Endpoint: endpoint}
		for _, i := range scan {
			if v := get(i); v != "" {
				rec.Fields = append(rec.Fields, Field{Name: names[i], Value: v})
			}
		}
		s.Scan(rec)
	}
}

// Sample selects the ClickHouse rows to scan.
type Sample struct {
	ProjectID uuid.UUID
	Since     time.Duration
	Limit     int
}

// ScanClickHouse scans the newest captured requests of one project.
func ScanClickHouse(ctx context.Context, conn driver.Conn, q Sample, s *Scanner) error {
	if q.Since <= 0 {
		return errors.New("since must be positive")
	}
	if q.Limit <= 0 {
		return errors.New("limit must be positive")
	}
	rows, err := conn.Query(ctx, `
		SELECT method, path, `+strings.Join(ScanFields, ", ")+`
		FROM api_requests
		WHERE project_id = ? AND timestamp >= now64(3) - toIntervalMillisecond(?)
		ORDER BY timestamp DESC
		LIMIT ?`, q.ProjectID, q.Since.Milliseconds(), q.Limit)
	if err != nil {
		return fmt.Errorf("clickhouse: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var method, path string
		values := make([]string, len(ScanFields))
		dest := []any{&method, &path}
		for i := range values {
			dest = append(dest, &values[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return fmt.Errorf("clickhouse: %w", err)
		}
		rec := Record{Endpoint: method + " " + path}
		for i, v := range values {
			if v != "" {
				rec.Fields = append(rec.Fields, Field{Name: ScanFields[i], Value: v})
			}
		}
		s.Scan(rec)
	}
	return rows.Err()
}

// ContentFieldPrefix names the fields of LLM call content in findings:
// llm_content.<role> for a message's text and llm_content.tool_arguments for
// the arguments of the tools it asked for.
const ContentFieldPrefix = "llm_content."

// contentBlobChunk bounds the hashes of one blob read.
const contentBlobChunk = 1000

// ScanLlmContent scans the prompt and reply content of the newest LLM calls
// of one project (api_llm_content and its message blobs, plan P8.5). Each
// call is a record named by the endpoint whose request made it ("AI call
// outside a request" otherwise); a message shared by many calls (a system
// prompt) is scanned once, with the first call that names it.
func ScanLlmContent(ctx context.Context, conn driver.Conn, q Sample, s *Scanner) error {
	if q.Since <= 0 {
		return errors.New("since must be positive")
	}
	if q.Limit <= 0 {
		return errors.New("limit must be positive")
	}
	rows, err := conn.Query(ctx, `
		SELECT method, path, message_hashes, reply_hash
		FROM api_llm_content
		WHERE project_id = ? AND timestamp >= now64(3) - toIntervalMillisecond(?)
		ORDER BY timestamp DESC
		LIMIT ?`, q.ProjectID, q.Since.Milliseconds(), q.Limit)
	if err != nil {
		return fmt.Errorf("clickhouse: %w", err)
	}
	type call struct {
		endpoint string
		hashes   []string
	}
	var calls []call
	seen := map[string]bool{}
	for rows.Next() {
		var (
			method, path, reply string
			hs                  []string
		)
		if err := rows.Scan(&method, &path, &hs, &reply); err != nil {
			_ = rows.Close()
			return fmt.Errorf("clickhouse: %w", err)
		}
		if reply != "" {
			hs = append(hs, reply)
		}
		c := call{endpoint: "AI call outside a request"}
		if path != "" {
			c.endpoint = method + " " + path
		}
		for _, h := range hs {
			if !seen[h] {
				seen[h] = true
				c.hashes = append(c.hashes, h)
			}
		}
		calls = append(calls, c)
	}
	err = rows.Err()
	_ = rows.Close()
	if err != nil {
		return fmt.Errorf("clickhouse: %w", err)
	}
	// Calls are scanned a group at a time, each group's messages read in one
	// chunk of at most contentBlobChunk hashes and dropped after: memory stays
	// bounded by one chunk of messages, however many calls are sampled.
	for len(calls) > 0 {
		n, group := 0, []string{}
		for n < len(calls) && (n == 0 || len(group)+len(calls[n].hashes) <= contentBlobChunk) {
			group = append(group, calls[n].hashes...)
			n++
		}
		messages, err := readBlobs(ctx, conn, q.ProjectID, group)
		if err != nil {
			return err
		}
		for _, c := range calls[:n] {
			rec := Record{Endpoint: c.endpoint}
			for _, h := range c.hashes {
				rec.Fields = append(rec.Fields, contentFields(messages[h])...)
			}
			s.Scan(rec)
		}
		calls = calls[n:]
	}
	return nil
}

// readBlobs reads the messages of hashes, contentBlobChunk at a time.
func readBlobs(ctx context.Context, conn driver.Conn, project uuid.UUID, hashes []string) (map[string]string, error) {
	messages := make(map[string]string, len(hashes))
	for len(hashes) > 0 {
		chunk := hashes[:min(contentBlobChunk, len(hashes))]
		hashes = hashes[len(chunk):]
		rows, err := conn.Query(ctx, `SELECT hash, any(message) FROM api_llm_content_blobs
			WHERE project_id = ? AND hash IN ? GROUP BY hash`, project, chunk)
		if err != nil {
			return nil, fmt.Errorf("clickhouse: %w", err)
		}
		for rows.Next() {
			var h, m string
			if err := rows.Scan(&h, &m); err != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("clickhouse: %w", err)
			}
			messages[h] = m
		}
		err = rows.Err()
		_ = rows.Close()
		if err != nil {
			return nil, fmt.Errorf("clickhouse: %w", err)
		}
	}
	return messages, nil
}

// contentFields are the scanned values of one stored message (its canonical JSON).
func contentFields(raw string) []Field {
	var m struct {
		Role      string `json:"role"`
		Text      string `json:"text"`
		ToolCalls []struct {
			Arguments string `json:"arguments"`
		} `json:"tool_calls"`
	}
	if raw == "" || json.Unmarshal([]byte(raw), &m) != nil {
		return nil
	}
	var out []Field
	if m.Text != "" {
		out = append(out, Field{Name: ContentFieldPrefix + m.Role, Value: m.Text})
	}
	for _, tc := range m.ToolCalls {
		if tc.Arguments != "" {
			out = append(out, Field{Name: ContentFieldPrefix + "tool_arguments", Value: tc.Arguments})
		}
	}
	return out
}
