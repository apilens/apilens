package incidents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/ingest/fingerprint"
)

// Breakdowns answer "what changed?" for an Incident: in each dimension the
// values are ranked by how over-represented they are among the Incident's
// failures compared with their share of Baseline traffic.

// Dimension is one way to slice an Incident's failures.
type Dimension string

// The dimensions of a Breakdown, in the order they are shown.
const (
	DimEndpoint Dimension = "endpoint"
	DimStatus   Dimension = "status"
	DimMessage  Dimension = "message"
	DimConsumer Dimension = "consumer"
	DimGroup    Dimension = "group"
	DimRelease  Dimension = "release"
	DimInstance Dimension = "instance"
)

var dimensions = []Dimension{DimEndpoint, DimStatus, DimMessage, DimConsumer, DimGroup, DimRelease, DimInstance}

const (
	// BaselineWindow is the traffic before an Incident that its failures are
	// compared with.
	BaselineWindow = 24 * time.Hour
	// HighlightLift is how many times its Baseline traffic share a value's
	// failure share must be for the console to highlight it.
	HighlightLift = 2.0
	// HighlightMinFailures is how many failures a value needs to be highlighted.
	HighlightMinFailures = 3
	// BreakdownValues is how many values of a dimension are kept.
	BreakdownValues = 10
	// minTrafficShare keeps the lift of a value with no Baseline traffic finite.
	minTrafficShare = 0.001
)

// BreakdownValue is one value of a dimension.
type BreakdownValue struct {
	Value string `json:"value"`
	Label string `json:"label"`
	// Failures is how many failed or degraded responses had the value.
	Failures int64 `json:"failures"`
	// FailureShare is the fraction, 0 to 1, of the Incident's failures that had it.
	FailureShare float64 `json:"failure_share"`
	// TrafficShare is the fraction, 0 to 1, of Baseline traffic that had it.
	TrafficShare float64 `json:"traffic_share"`
	// Lift is FailureShare over TrafficShare; above 1 is over-represented.
	Lift        float64 `json:"lift"`
	Highlighted bool    `json:"highlighted"`
	// The response message dimension also names what marks the message as
	// server-caused: its app, Fingerprint and status code.
	AppID        uuid.UUID `json:"app_id,omitzero"`
	Fingerprint  string    `json:"fingerprint,omitempty"`
	StatusCode   uint16    `json:"status_code,omitempty"`
	ServerCaused string    `json:"server_caused,omitempty"`
}

// BreakdownDimension is the ranked values of one dimension.
type BreakdownDimension struct {
	Dimension Dimension        `json:"dimension"`
	Values    []BreakdownValue `json:"values"`
}

// Breakdowns is every dimension of an Incident.
type Breakdowns struct {
	Dimensions []BreakdownDimension `json:"dimensions"`
}

var dimensionNames = map[Dimension]string{
	DimEndpoint: "endpoint", DimStatus: "status code", DimMessage: "response message", DimConsumer: "consumer",
	DimGroup: "consumer group", DimRelease: "release", DimInstance: "app instance",
}

// Top is the single most over-represented value across the dimensions, as a
// line for a notification, for example
// "release v2: 83% of failures, 10% of traffic". Empty when nothing stands out.
func (b Breakdowns) Top() string {
	var best *BreakdownValue
	var bestDim Dimension
	for _, d := range b.Dimensions {
		for i, v := range d.Values {
			if v.Highlighted && (best == nil || v.Lift > best.Lift) {
				best, bestDim = &d.Values[i], d.Dimension
			}
		}
	}
	if best == nil {
		return ""
	}
	return fmt.Sprintf("%s %s: %.0f%% of failures, %.0f%% of traffic", dimensionNames[bestDim], best.Label, best.FailureShare*100, best.TrafficShare*100)
}

// maxThrottled is how many Consumers a notification names.
const maxThrottled = 5

// Throttled names the Consumers a 429 burst throttled: the highlighted
// Consumers when 429 is the top status code. Nil for any other Incident.
func (b Breakdowns) Throttled() []string {
	var status, consumers []BreakdownValue
	for _, d := range b.Dimensions {
		switch d.Dimension {
		case DimStatus:
			status = d.Values
		case DimConsumer:
			consumers = d.Values
		}
	}
	if len(status) == 0 || status[0].Value != "429" {
		return nil
	}
	var names []string
	for _, c := range consumers {
		if c.Highlighted && len(names) < maxThrottled {
			names = append(names, c.Label)
		}
	}
	return names
}

type dimensionSQL struct {
	value, label, extra, where string
}

func dimensionQuery(d Dimension) dimensionSQL {
	none := dimensionSQL{extra: "toUUID('00000000-0000-0000-0000-000000000000'), toUInt16(0), ''"}
	switch d {
	case DimEndpoint:
		none.value, none.label = "concat(method, ' ', path)", "concat(method, ' ', path)"
	case DimStatus:
		none.value, none.label = "toString(status_code)", "toString(status_code)"
	case DimMessage:
		none.value, none.label = "fingerprint", "fingerprint"
		none.extra = "any(app_id), any(status_code), any(response_payload)"
		none.where = fmt.Sprintf("fingerprint != '' AND fingerprint_version = %d", fingerprint.Version)
	case DimConsumer:
		none.value, none.label, none.where = "consumer_id", "if(argMax(consumer_name, timestamp) = '', consumer_id, argMax(consumer_name, timestamp))", "consumer_id != ''"
	case DimGroup:
		none.value, none.label, none.where = "consumer_group", "consumer_group", "consumer_group != ''"
	case DimRelease:
		none.value, none.label, none.where = "release", "release", "release != ''"
	case DimInstance:
		none.value, none.label, none.where = "instance_id", "instance_id", "instance_id != ''"
	}
	return none
}

// Breakdowns ranks the values of every dimension for the scope: the failures
// of the window against the traffic of the BaselineWindow before it, or
// against the window's own traffic when there was none.
func (r *Reader) Breakdowns(ctx context.Context, s Scope) (Breakdowns, error) {
	failed := "(" + s.Failure.condition() + ")"
	where := `project_id = ? AND environment = ? AND app_id IN ? AND timestamp >= ? AND timestamp <= ?`
	args := []any{s.ProjectID, s.Environment, s.AppIDs, s.From.Add(-BaselineWindow).UTC(), s.To.UTC()}
	inWindow := []any{s.From.UTC(), s.From.UTC(), s.From.UTC()}

	var totalFailures, totalWindow, totalBaseline uint64
	if err := r.conn.QueryRow(ctx, `SELECT countIf(timestamp >= ? AND `+failed+`), countIf(timestamp >= ?), countIf(timestamp < ?)
		FROM api_requests WHERE `+where, append(slices.Clone(inWindow), args...)...).Scan(&totalFailures, &totalWindow, &totalBaseline); err != nil {
		return Breakdowns{}, fmt.Errorf("incidents: breakdown totals: %w", err)
	}

	out := Breakdowns{Dimensions: make([]BreakdownDimension, 0, len(dimensions))}
	for _, d := range dimensions {
		q := dimensionQuery(d)
		filter := ""
		if q.where != "" {
			filter = " AND " + q.where
		}
		rows, err := r.conn.Query(ctx, `SELECT `+q.value+` AS v, `+q.label+`, countIf(timestamp >= ? AND `+failed+`) AS f, countIf(timestamp >= ?), countIf(timestamp < ?), `+q.extra+`
			FROM api_requests WHERE `+where+filter+` GROUP BY v HAVING f > 0 ORDER BY f DESC, v LIMIT 1000`, append(slices.Clone(inWindow), args...)...)
		if err != nil {
			return Breakdowns{}, fmt.Errorf("incidents: %s breakdown: %w", d, err)
		}
		dim := BreakdownDimension{Dimension: d, Values: []BreakdownValue{}}
		for rows.Next() {
			var v BreakdownValue
			var failures, window, baseline uint64
			var sample string
			if err := rows.Scan(&v.Value, &v.Label, &failures, &window, &baseline, &v.AppID, &v.StatusCode, &sample); err != nil {
				_ = rows.Close()
				return Breakdowns{}, fmt.Errorf("incidents: scan %s breakdown: %w", d, err)
			}
			if d == DimMessage {
				v.Fingerprint = v.Value
				v.Label = fingerprint.ResponseMessage(sample)
				if v.Label == "" {
					v.Label = fmt.Sprintf("HTTP %d", v.StatusCode)
				}
			}
			v.Failures = int64(failures)
			v.FailureShare = share(failures, totalFailures)
			if totalBaseline > 0 {
				v.TrafficShare = share(baseline, totalBaseline)
			} else {
				v.TrafficShare = share(window, totalWindow)
			}
			v.Lift = v.FailureShare / max(v.TrafficShare, minTrafficShare)
			v.Highlighted = v.Lift >= HighlightLift && v.Failures >= HighlightMinFailures
			dim.Values = append(dim.Values, v)
		}
		if err := rows.Err(); err != nil {
			return Breakdowns{}, fmt.Errorf("incidents: %s breakdown: %w", d, err)
		}
		slices.SortStableFunc(dim.Values, func(a, b BreakdownValue) int {
			switch {
			case a.Lift > b.Lift:
				return -1
			case a.Lift < b.Lift:
				return 1
			case a.Failures > b.Failures:
				return -1
			case a.Failures < b.Failures:
				return 1
			}
			return strings.Compare(a.Label, b.Label)
		})
		if len(dim.Values) > BreakdownValues {
			dim.Values = dim.Values[:BreakdownValues]
		}
		out.Dimensions = append(out.Dimensions, dim)
	}
	return out, nil
}

func share(n, total uint64) float64 {
	if total == 0 {
		return 0
	}
	return float64(n) / float64(total)
}

// BreakdownsView is what the Breakdowns endpoint answers: the cached
// dimensions, none and not Computed before the first refresh.
type BreakdownsView struct {
	Computed   bool                 `json:"computed" required:"true" doc:"False until the Incident's Breakdowns were first computed."`
	Dimensions []BreakdownDimension `json:"dimensions" required:"true" doc:"Each dimension with its values ranked by how over-represented they are among the failures; empty until computed."`
}

// SaveBreakdowns caches the Breakdowns of an Incident until it is final.
func SaveBreakdowns(ctx context.Context, tx pgx.Tx, id uuid.UUID, b Breakdowns) error {
	raw, err := json.Marshal(b)
	if err != nil {
		return fmt.Errorf("incidents: marshal breakdowns: %w", err)
	}
	if _, err := tx.Exec(ctx, `UPDATE incidents SET breakdowns = $2 WHERE id = $1 AND NOT impact_final`, id, raw); err != nil {
		return fmt.Errorf("incidents: save breakdowns: %w", err)
	}
	return nil
}

type queryRower interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// LoadBreakdowns reads the cached Breakdowns of an Incident; nil before they
// are first computed.
func LoadBreakdowns(ctx context.Context, q queryRower, id uuid.UUID) (*Breakdowns, error) {
	var raw []byte
	err := q.QueryRow(ctx, `SELECT breakdowns FROM incidents WHERE id = $1`, id).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && raw == nil) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("incidents: load breakdowns: %w", err)
	}
	var b Breakdowns
	if err := json.Unmarshal(raw, &b); err != nil {
		return nil, fmt.Errorf("incidents: decode breakdowns: %w", err)
	}
	return &b, nil
}
