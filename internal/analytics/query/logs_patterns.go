package query

import (
	"context"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// Log patterns (ADR 0025): the filtered logs grouped by what wrote them.
// A log's pattern is its message template when the SDK sent one (the
// format string before its parameters were filled in), else its message
// with UUIDs, hex ids and numbers replaced, so "order 42 created" and
// "order 43 created" are one pattern. pattern:eq:<pattern> lists a
// pattern's logs.

// logPattern is the pattern of a row, as SQL.
const logPattern = `if(message_template != '', message_template,
	replaceRegexpAll(replaceRegexpAll(replaceRegexpAll(left(message, 512),
		'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', '<uuid>'),
		'\\b[0-9a-fA-F]{16,}\\b', '<hex>'),
		'\\d+', '<n>'))`

// maxLogPatterns bounds one read of the patterns.
const maxLogPatterns = 200

func registerLogPatterns(api huma.API, s *Service) {
	huma.Register(api, logsOp("list-log-patterns", "/api/v1/logs/patterns", "Log patterns: the filtered logs grouped by what wrote them",
		"The logs of the filtered list grouped by pattern, most logs first: the message template the SDK sent, else the "+
			"message with UUIDs, hex ids and numbers replaced (<uuid>, <hex>, <n>). Each pattern has its count, how many "+
			"of its logs are at warning and at error or above, when it was first and last seen in the window, and its "+
			"newest log as a sample. filter pattern:eq:<pattern> lists a pattern's logs. filter: "+logFilterDoc), s.logPatterns)
}

type logPatternsInput struct {
	LogsFilter
	Limit int `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Most patterns to list."`
}

type logPatternRow struct {
	Pattern     string    `json:"pattern" doc:"The pattern: the message template, or the message with ids and numbers replaced."`
	Templated   bool      `json:"templated" doc:"True when the pattern is the template the SDK sent."`
	Count       uint64    `json:"count" doc:"Logs with this pattern."`
	Warnings    uint64    `json:"warnings" doc:"Of them, logs at warning."`
	Errors      uint64    `json:"errors" doc:"Of them, logs at error or above."`
	FirstSeen   time.Time `json:"first_seen" doc:"The oldest of them in the window."`
	LastSeen    time.Time `json:"last_seen" doc:"The newest of them."`
	SampleID    string    `json:"sample_id" doc:"The newest log's id, for GET /logs/{id}."`
	SampleText  string    `json:"sample_message" doc:"The newest log's message."`
	SampleLevel string    `json:"sample_level" doc:"The newest log's level."`
}

type logPatternsOutput struct {
	Body struct {
		Patterns []logPatternRow `json:"patterns" doc:"Most logs first, then by pattern."`
		Total    uint64          `json:"total" doc:"Logs of the filtered list, every pattern."`
	}
}

func (s *Service) logPatterns(ctx context.Context, in *logPatternsInput) (*logPatternsOutput, error) {
	where, args, _, _, err := in.where(ctx, s.now(), in.Filter)
	if err != nil {
		return nil, err
	}
	limit := min(max(in.Limit, 1), maxLogPatterns)
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT pattern, any(message_template != ''), count() AS n,
		       countIf(level = 'WARNING'), countIf(`+logSeverity+` >= 17),
		       min(timestamp), max(timestamp),
		       argMax(log_id, (timestamp, log_id)), argMax(`+logHash+`, (timestamp, log_id)),
		       argMax(message, (timestamp, log_id)), argMax(level, (timestamp, log_id)),
		       sum(count()) OVER () AS total
		FROM (SELECT *, `+logPattern+` AS pattern FROM api_logs WHERE `+where+`)
		GROUP BY pattern ORDER BY n DESC, pattern LIMIT ?`, append(args, limit)...)
	if err != nil {
		return nil, internalError("log patterns", err)
	}
	defer func() { _ = rows.Close() }()
	out := &logPatternsOutput{}
	out.Body.Patterns = []logPatternRow{}
	for rows.Next() {
		var (
			p         logPatternRow
			templated uint8
			k         logKey
			total     uint64
		)
		if err := rows.Scan(&p.Pattern, &templated, &p.Count, &p.Warnings, &p.Errors, &p.FirstSeen, &p.LastSeen,
			&k.id, &k.hash, &p.SampleText, &p.SampleLevel, &total); err != nil {
			return nil, internalError("log patterns", err)
		}
		p.Templated = templated != 0
		// The sample is the newest log, so its time is the last seen.
		k.ms = p.LastSeen.UnixMilli()
		p.SampleID = k.encode()
		out.Body.Total = total
		out.Body.Patterns = append(out.Body.Patterns, p)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("log patterns", err)
	}
	return out, nil
}
