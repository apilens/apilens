package pipeline

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/fields"
)

// ClickHouseInserters returns native-protocol, column-oriented batch
// inserters for every telemetry table.
func ClickHouseInserters(conn driver.Conn) Inserters {
	return Inserters{
		Requests: func(ctx context.Context, rows []RequestRow) error {
			return insertBatch(ctx, conn, insertRequests, rows, func(b driver.Batch, r RequestRow) error {
				// The searchable fields (query., body., response.), from the stored (redacted) values.
				f := fields.Request(r.RawPath, r.RequestPayload, r.RequestHeaders, r.ResponsePayload, r.ResponseHeaders)
				d := dependencyColumns(r.Deps)
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Timestamp, r.Method, r.Path, r.RawPath,
					r.StatusCode, r.ResponseTimeMs, r.RequestSize, r.ResponseSize, r.IPAddress, r.UserAgent,
					r.ConsumerID, r.ConsumerName, r.ConsumerGroup, r.RequestPayload, r.ResponsePayload,
					r.RequestHeaders, r.ResponseHeaders, r.BaseURL, r.TraceID, r.SpanID, r.Release, r.Commit,
					boolUInt8(r.Sampled), nonNilMap(r.Attributes), validationErrorsJSON(r.ValidationErrors), r.InstanceID,
					nonNil(f.Keys), nonNil(f.Values), nonNil(f.Pairs), nonNil(f.NumberKeys), nonNil(f.NumberValues),
					r.Fingerprint, r.FingerprintVersion,
					d.kinds, d.systems, d.targets, d.operations, d.calls, d.totalMs, d.maxMs, d.errors)
			})
		},
		Logs: func(ctx context.Context, rows []LogRow) error {
			return insertBatch(ctx, conn, insertLogs, rows, func(b driver.Batch, r LogRow) error {
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Timestamp, r.Level, r.Message, r.LoggerName,
					r.EndpointMethod, r.EndpointPath, r.StatusCode, r.ConsumerID, r.ConsumerName, r.ConsumerGroup,
					r.TraceID, r.SpanID, r.Payload, nonNilMap(r.Attributes), r.Release, r.Commit,
					r.Fingerprint, r.FingerprintVersion, r.LogID, r.SeverityNumber, r.MessageTemplate, r.Origin,
					r.RequestSpanID, nonNilMap(r.AttrNumber), r.CodeFile, r.CodeLine, r.CodeFunction)
			})
		},
		Spans: func(ctx context.Context, rows []SpanRow) error {
			return insertBatch(ctx, conn, insertSpans, rows, func(b driver.Batch, r SpanRow) error {
				eventTimes, eventNames, eventAttrs := spanEventColumns(r.Events)
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Timestamp, r.TraceID, r.SpanID, r.ParentSpanID,
					r.Name, r.Kind, r.ServiceName, r.DurationMs, r.Status, r.StatusCode, nonNilMap(r.Attributes),
					r.Release, r.Commit, r.StatusMessage, eventTimes, eventNames, eventAttrs, nonNilLinks(r.Links),
					r.RootMethod, r.RootPath, r.ConsumerID, r.ConsumerGroup, r.Attribution,
					r.DepKind, r.DepSystem, r.DepTarget, r.DepOperation, StoredSamplingWeight(r.SamplingWeight))
			})
		},
		Deploys: func(ctx context.Context, rows []DeployRow) error {
			return insertBatch(ctx, conn, insertDeploys, rows, func(b driver.Batch, r DeployRow) error {
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Release, r.Commit, r.URL, r.DeployedAt)
			})
		},
		Resources: func(ctx context.Context, rows []ResourceRow) error {
			return insertBatch(ctx, conn, insertResources, rows, func(b driver.Batch, r ResourceRow) error {
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.InstanceID, r.Timestamp, r.WindowS, r.Samples,
					r.ContainerID, r.Hostname, r.PodName, r.Namespace, r.NodeName, r.Platform, r.LimitSource,
					r.SDKName, r.Runtime, r.Release, nonNilFloatMap(r.Metrics), nonNilStrings(r.Capabilities),
					nonNilStrings(r.Flags), r.Processes, r.Pools)
			})
		},
		LlmCalls: func(ctx context.Context, rows []LlmCallRow) error {
			return insertBatch(ctx, conn, insertLlmCalls, rows, func(b driver.Batch, r LlmCallRow) error {
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Timestamp, r.TraceID, r.SpanID, r.ResponseID,
					r.Attribution, r.Method, r.Path, r.ConsumerID, r.ConsumerName, r.ConsumerGroup, r.JobName,
					r.Provider, r.RequestModel, r.ResponseModel, r.Operation, r.PricingTier, r.ServiceTier,
					r.InputTokens, r.CacheRead, r.CacheWrite5m, r.CacheWrite1h, r.OutputTokens, r.ReasoningTokens,
					r.AudioIn, r.AudioOut, r.ImageIn, r.Units, r.UnitKind, r.ProviderCostNUSD, r.Status, r.ErrorType,
					r.FinishReason, r.Attempt, boolUInt8(r.Streaming), boolUInt8(r.UsageEstimated),
					boolUInt8(r.AfterResponse), r.DurationMs, r.TTFTMs, r.AgentName, r.ConversationID,
					nonNilStrings(r.ToolCalls), r.CaptureLayer, r.SDKName, r.Release, r.RootEndpoint)
			})
		},
		RumEvents: func(ctx context.Context, rows []RumEventRow) error {
			return insertBatch(ctx, conn, insertRumEvents, rows, func(b driver.Batch, r RumEventRow) error {
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Timestamp, r.Type, r.EventID, r.SessionID,
					r.ViewID, r.ViewName, r.ViewPath, r.NavigationType, r.ReferrerHost, r.VitalName, r.VitalValue,
					r.Method, r.URLHost, r.URLPath, r.StatusCode, r.DurationMs, r.TraceID, r.SpanID, r.ErrorType,
					r.Message, r.Stack, boolUInt8(r.Handled), nonNilMap(r.Attributes), r.Release, r.SDKName, r.Origin,
					r.BrowserName, r.BrowserVersion, r.OSName, r.DeviceType, StoredSamplingWeight(r.SamplingWeight))
			})
		},
		RumReplaySegments: func(ctx context.Context, rows []RumReplaySegmentRow) error {
			return insertBatch(ctx, conn, insertRumReplaySegments, rows, func(b driver.Batch, r RumReplaySegmentRow) error {
				clickAt, clickTarget, clickText := make([]time.Time, len(r.Clicks)), make([]string, len(r.Clicks)), make([]string, len(r.Clicks))
				for i, c := range r.Clicks {
					clickAt[i], clickTarget[i], clickText[i] = c.At, c.Target, c.Text
				}
				lineAt, lineLevel, lineMessage := make([]time.Time, len(r.Console)), make([]string, len(r.Console)), make([]string, len(r.Console))
				for i, l := range r.Console {
					lineAt[i], lineLevel[i], lineMessage[i] = l.At, l.Level, l.Message
				}
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.SessionID, r.SegmentID, r.FirstTimestamp,
					r.LastTimestamp, r.EventCount, r.SizeBytes, boolUInt8(r.HasFullSnapshot), r.ReplayType, r.Payload,
					r.PayloadKey, r.Release, r.SDKName, r.Origin, r.BrowserName, r.BrowserVersion, r.OSName, r.DeviceType,
					clickAt, clickTarget, clickText, lineAt, lineLevel, lineMessage)
			})
		},
		LlmPending: func(ctx context.Context, rows []LlmPendingRow) error {
			return insertBatch(ctx, conn, insertLlmPending, rows, func(b driver.Batch, r LlmPendingRow) error {
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Timestamp, r.TraceID, r.SpanID, r.ParentSpanID,
					r.ResponseID, r.Provider, r.RequestModel, r.ResponseModel, r.Operation, r.PricingTier, r.ServiceTier,
					r.InputTokens, r.CacheRead, r.CacheWrite5m, r.CacheWrite1h, r.OutputTokens, r.ReasoningTokens,
					r.AudioIn, r.AudioOut, r.ImageIn, r.Units, r.UnitKind, r.ProviderCostNUSD, r.Status, r.ErrorType,
					r.FinishReason, r.Attempt, boolUInt8(r.Streaming), boolUInt8(r.UsageEstimated), r.DurationMs, r.TTFTMs,
					r.AgentName, r.ConversationID, nonNilStrings(r.ToolCalls), r.CaptureLayer, r.SDKName, r.Release,
					r.ReceivedAt)
			})
		},
		LlmContent: func(ctx context.Context, rows []LlmContentRow) error {
			// Blobs first: a mapping row never names a message that was not written. A retried
			// batch writes blobs again (the table keeps one per hash) and mapping rows twice
			// (reads keep one per call).
			type blob struct {
				project uuid.UUID
				hash    string
			}
			seen := map[blob]bool{}
			var blobs []blobRow
			for _, r := range rows {
				for _, b := range r.Blobs {
					k := blob{r.ProjectID, b.Hash}
					if seen[k] {
						continue
					}
					seen[k] = true
					at := b.At
					if at.IsZero() {
						at = r.Timestamp
					}
					blobs = append(blobs, blobRow{r.ProjectID, b.Hash, at, b.Message})
				}
			}
			if len(blobs) > 0 {
				if err := insertBatch(ctx, conn, insertLlmContentBlobs, blobs, func(b driver.Batch, r blobRow) error {
					return b.Append(r.project, r.hash, r.at, r.message)
				}); err != nil {
					return fmt.Errorf("content blobs: %w", err)
				}
			}
			return insertBatch(ctx, conn, insertLlmContent, rows, func(b driver.Batch, r LlmContentRow) error {
				return b.Append(r.ProjectID, r.AppID, r.Environment, r.Timestamp, r.Attempt, r.TraceID, r.SpanID,
					r.RequestModel, r.ResponseID, r.ConversationID, r.Method, r.Path, nonNilStrings(r.Roles),
					nonNilStrings(r.Hashes), r.ReplyHash, boolUInt8(r.Truncated))
			})
		},
	}
}

// blobRow is one api_llm_content_blobs row.
type blobRow struct {
	project uuid.UUID
	hash    string
	at      time.Time
	message string
}

const (
	insertLlmContent = `INSERT INTO api_llm_content (project_id, app_id, environment, timestamp, attempt, trace_id, span_id,
		request_model, response_id, conversation_id, method, path, message_roles, message_hashes, reply_hash, truncated)`
	insertLlmContentBlobs = `INSERT INTO api_llm_content_blobs (project_id, hash, timestamp, message)`
	insertRequests        = `INSERT INTO api_requests (project_id, app_id, environment, timestamp, method, path, raw_path,
		status_code, response_time_ms, request_size, response_size, ip_address, user_agent, consumer_id,
		consumer_name, consumer_group, request_payload, response_payload, request_headers, response_headers,
		base_url, trace_id, span_id, release, commit, sampled, attributes, validation_errors, instance_id,
		field_keys, field_values, field_pairs, number_keys, number_values, fingerprint, fingerprint_version,
		dep_kinds, dep_systems, dep_targets, dep_operations, dep_calls, dep_total_ms, dep_max_ms, dep_errors)`
	insertLogs = `INSERT INTO api_logs (project_id, app_id, environment, timestamp, level, message, logger_name,
		endpoint_method, endpoint_path, status_code, consumer_id, consumer_name, consumer_group, trace_id, span_id,
		payload, attributes, release, commit, fingerprint, fingerprint_version, log_id, severity_number,
		message_template, origin, request_span_id, attr_number, code_file, code_line, code_function)`
	insertSpans = `INSERT INTO api_spans (project_id, app_id, environment, timestamp, trace_id, span_id,
		parent_span_id, name, kind, service_name, duration_ms, status, status_code, attributes, release, commit,
		status_message, events.time, events.name, events.attributes, links,
		root_method, root_path, consumer_id, consumer_group, attribution,
		dep_kind, dep_system, dep_target, dep_operation, sampling_weight)`
	insertDeploys   = `INSERT INTO api_deploys (project_id, app_id, environment, release, commit, url, deployed_at)`
	insertResources = `INSERT INTO app_instance_resources (project_id, app_id, environment, instance_id, ts, window_s,
		samples, container_id, hostname, pod_name, namespace, node_name, platform, limit_source, sdk_name, runtime,
		release, metrics, capabilities, flags, processes, pools)`
	insertLlmCalls = `INSERT INTO api_llm_calls (project_id, app_id, environment, timestamp, trace_id, span_id,
		response_id, attribution, method, path, consumer_id, consumer_name, consumer_group, job_name, provider,
		request_model, response_model, operation, pricing_tier, service_tier, input_tokens, cache_read_tokens,
		cache_write_5m_tokens, cache_write_1h_tokens, output_tokens, reasoning_tokens, audio_in_tokens,
		audio_out_tokens, image_in_tokens, units, unit_kind, provider_cost_nusd, status, error_type,
		finish_reason, attempt, streaming, usage_estimated, after_response, duration_ms, ttft_ms, agent_name,
		conversation_id, tool_calls, capture_layer, sdk_name, release, root_endpoint)`
	insertRumEvents = `INSERT INTO rum_events (project_id, app_id, environment, timestamp, type, event_id, session_id,
		view_id, view_name, view_path, navigation_type, referrer_host, vital_name, vital_value, method, url_host,
		url_path, status_code, duration_ms, trace_id, span_id, error_type, message, stack, handled, attributes,
		release, sdk_name, origin, browser_name, browser_version, os_name, device_type, sampling_weight)`
	insertRumReplaySegments = `INSERT INTO rum_replay_segments (project_id, app_id, environment, session_id, segment_id,
		first_timestamp, last_timestamp, event_count, size_bytes, has_full_snapshot, replay_type, payload, payload_key,
		release, sdk_name, origin, browser_name, browser_version, os_name, device_type, click_at, click_target,
		click_text, console_at, console_level, console_message)`
	insertLlmPending = `INSERT INTO api_llm_calls_pending (project_id, app_id, environment, timestamp, trace_id, span_id,
		parent_span_id, response_id, provider, request_model, response_model, operation, pricing_tier, service_tier,
		input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, output_tokens,
		reasoning_tokens, audio_in_tokens, audio_out_tokens, image_in_tokens, units, unit_kind, provider_cost_nusd,
		status, error_type, finish_reason, attempt, streaming, usage_estimated, duration_ms, ttft_ms, agent_name,
		conversation_id, tool_calls, capture_layer, sdk_name, release, received_at)`
)

func insertBatch[T any](ctx context.Context, conn driver.Conn, query string, rows []T, appendRow func(driver.Batch, T) error) error {
	batch, err := conn.PrepareBatch(ctx, query)
	if err != nil {
		return fmt.Errorf("prepare: %w", err)
	}
	for i := range rows {
		if err := appendRow(batch, rows[i]); err != nil {
			_ = batch.Abort()
			return fmt.Errorf("append row %d: %w", i, err)
		}
	}
	if err := batch.Send(); err != nil {
		return fmt.Errorf("send: %w", err)
	}
	return nil
}

func nonNil[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

func nonNilMap[V any](m map[string]V) map[string]V {
	if m == nil {
		return map[string]V{}
	}
	return m
}

// spanEventColumns splits span events into the parallel arrays of the
// Nested column api_spans.events.
func spanEventColumns(events []SpanEventRow) ([]time.Time, []string, []map[string]string) {
	times := make([]time.Time, len(events))
	names := make([]string, len(events))
	attrs := make([]map[string]string, len(events))
	for i, ev := range events {
		times[i], names[i], attrs[i] = ev.Time, ev.Name, nonNilMap(ev.Attributes)
	}
	return times, names, attrs
}

func nonNilFloatMap(m map[string]float64) map[string]float64 {
	if m == nil {
		return map[string]float64{}
	}
	return m
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func nonNilLinks(l []SpanLink) []SpanLink {
	if l == nil {
		return []SpanLink{}
	}
	return l
}

func boolUInt8(b bool) uint8 {
	if b {
		return 1
	}
	return 0
}

// validationErrorsJSON encodes validation errors as a JSON array, or "" when
// there are none (the column default).
func validationErrorsJSON(v []ValidationError) string {
	if len(v) == 0 {
		return ""
	}
	b, err := json.Marshal(v)
	if err != nil { // plain strings cannot fail to marshal
		return ""
	}
	return string(b)
}

// depColumns are a request's dependency summary as the parallel dep_*
// array columns of api_requests, one element per group.
type depColumns struct {
	kinds, systems, targets, operations []string
	calls, errors                       []uint32
	totalMs, maxMs                      []float64
}

// dependencyColumns unfolds deps into columns; the arrays are never nil
// and always the same length, which the rollup's ARRAY JOIN relies on.
func dependencyColumns(deps []Dependency) depColumns {
	n := len(deps)
	c := depColumns{
		kinds: make([]string, n), systems: make([]string, n), targets: make([]string, n), operations: make([]string, n),
		calls: make([]uint32, n), errors: make([]uint32, n), totalMs: make([]float64, n), maxMs: make([]float64, n),
	}
	for i, d := range deps {
		c.kinds[i], c.systems[i], c.targets[i], c.operations[i] = d.Kind, d.System, d.Target, d.Operation
		c.calls[i], c.errors[i], c.totalMs[i], c.maxMs[i] = d.Calls, d.Errors, d.TotalMs, d.MaxMs
	}
	return c
}
