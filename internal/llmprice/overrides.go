package llmprice

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// Overrides (plan P9.1, spec C1, C5, C6): a project's own prices, applied
// at read time ahead of the catalog, so every surface that prices calls
// agrees and past calls reprice when an override is added or changed.

// OverrideKind is what an override does.
type OverrideKind string

const (
	// KindDiscount takes a percent off the list price (a negotiated
	// discount, credits, a free tier). It leaves an unpriced model unpriced.
	KindDiscount OverrideKind = "discount"
	// KindPrice replaces the price with the project's own per-bucket rates,
	// so it also prices models the catalog does not know (custom and
	// self-hosted models).
	KindPrice OverrideKind = "price"
)

// Override is one project price override.
type Override struct {
	ID string
	// Provider is required, as the SDKs send it (openai, anthropic, ...).
	Provider string
	// Model is the model it applies to; empty means every model of the
	// provider (discounts only).
	Model string
	// Operation is the operation it applies to (chat, embeddings, ...);
	// empty means any.
	Operation string
	Kind      OverrideKind
	// DiscountPct is the percent taken off the list price, 0 < pct <= 100.
	DiscountPct float64
	// Rates are the kind price rates, USD per million tokens (per unit for
	// Units); missing buckets fall back as Model.Cost documents.
	Rates Rates
	// EffectiveFrom is the first UTC day the override applies to; the zero
	// time means all history.
	EffectiveFrom time.Time
	// UpdatedAt breaks a tie between overrides alike in every other way:
	// the latest change wins.
	UpdatedAt time.Time
}

// Source is where a computed cost came from.
type Source string

// The sources Pricer.Quote returns. A gateway-reported cost ("provider") is
// decided by the caller before pricing.
const (
	SourceCatalog     Source = "catalog"
	SourceApproximate Source = "approximate"
	SourceOverride    Source = "override"
	// SourceFailed: a failed call that reported no usage; providers charge
	// nothing for it, so it costs $0 whatever its model.
	SourceFailed   Source = "failed"
	SourceUnpriced Source = "unpriced"
)

// Reason says why a call is unpriced.
type Reason string

const (
	// ReasonUnknownModel: neither the catalog nor an override prices the model.
	ReasonUnknownModel Reason = "unknown_model"
	// ReasonNoRate: a bucket in use has no rate, or the model has no sheet
	// for the call's tier (Quoted.Missing names which).
	ReasonNoRate Reason = "no_rate"
	// ReasonNoUsage: a successful call reported no usage at all, so its
	// cost is unknown, not $0.
	ReasonNoUsage Reason = "no_usage"
)

// Call is what pricing one call (or a sum of calls with one price key)
// depends on.
type Call struct {
	Provider, RequestModel, ResponseModel, Operation string
	PricingTier, ServiceTier                         string
	Usage                                            Usage
	// At is when the call was made; it picks the overrides in effect.
	At time.Time
	// Failed: the provider answered the call with an error (ProviderAnswered
	// of its error type). Such a call with no usage costs nothing; any other
	// call with no usage, a client-side failure included, is unpriced.
	Failed bool
}

// Quoted is a priced call.
type Quoted struct {
	NUSD   uint64
	Source Source
	OK     bool
	// Reason and Missing say why a call is unpriced. Missing names the
	// bucket in use with no rate ("output", "unit:image"), or the tier with
	// no sheet ("tier:above_200k/batch", base and standard when empty).
	Reason  Reason
	Missing string
	// Approximate: the cost rests on the list price of the same model at
	// its first-party provider (always so for source approximate; for an
	// override, when the discount or a bucket it leaves unset used one).
	Approximate bool
}

// Pricer prices calls from the catalog and a project's overrides. A nil
// Catalog prices nothing from list prices; price overrides still apply.
type Pricer struct {
	Catalog   *Catalog
	Overrides []Override
	// Degraded: some or all of the project's overrides could not be read,
	// so some calls may be priced at list price. Reads say so.
	Degraded bool
}

// Price is the call's cost in nano-USD and its source; ok is false (source
// unpriced) when no price is known.
func (p *Pricer) Price(c Call) (uint64, Source, bool) {
	q := p.Quote(c)
	return q.NUSD, q.Source, q.OK
}

// Quote prices a call. In order:
//   - a failed call with no usage costs $0 (source failed), whatever its
//     model, and a successful one with no usage is unpriced (never $0);
//   - the override in effect applies: a discount on top of the list price
//     the call would have had (its context and service tier kept); an own
//     price, for a model the catalog lists, bucket by bucket over the list
//     sheet of the call's tier: a bucket the override leaves unset bills at
//     the rate the list sets for it, else falls back as list prices do to
//     the merged input or output (reasoning bills at the override's output);
//     for a model the catalog does not list, the override alone, its empty
//     buckets inheriting from its own input and output. An own price is the
//     same in every tier and reads as exact unless an unset bucket in use
//     took an approximate list rate;
//   - else the list price; else unpriced.
func (p *Pricer) Quote(c Call) Quoted {
	unpriced := func(r Reason, missing string) Quoted {
		return Quoted{Source: SourceUnpriced, Reason: r, Missing: missing}
	}
	if c.Usage.zero() {
		if c.Failed {
			return Quoted{Source: SourceFailed, OK: true}
		}
		return unpriced(ReasonNoUsage, "")
	}
	if p == nil {
		return unpriced(ReasonUnknownModel, "")
	}
	match, listed := p.lookup(c)
	if o := p.find(c); o != nil {
		switch o.Kind {
		case KindPrice:
			if !listed {
				nusd, missing := o.Rates.cost(c.Usage, nil)
				if missing != "" {
					return unpriced(ReasonNoRate, missing)
				}
				return Quoted{NUSD: nusd, Source: SourceOverride, OK: true}
			}
			sheet, ok := match.Model.rates(c.PricingTier, c.ServiceTier)
			if !ok {
				sheet = Rates{}
			}
			merged, usedList := overlay(sheet, o.Rates, c.Usage)
			nusd, missing := merged.cost(c.Usage, match.Model.Rates[""].Units)
			if missing != "" {
				return unpriced(ReasonNoRate, missing)
			}
			return Quoted{NUSD: nusd, Source: SourceOverride, OK: true, Approximate: usedList && !match.Exact}
		case KindDiscount:
			list := p.listQuote(c, match, listed)
			if !list.OK {
				return list
			}
			return Quoted{NUSD: Discount(list.NUSD, o.DiscountPct), Source: SourceOverride, OK: true, Approximate: list.Approximate}
		}
	}
	return p.listQuote(c, match, listed)
}

// overlay is the tier's list sheet as listed (not resolved) with every
// rate the override sets put in its place. A bucket the list prices
// explicitly (Anthropic's cache rates) keeps its list rate; one it leaves
// to a fallback (reasoning and audio out as output, cache and audio and
// image in as input) falls back through Rates.cost to the merged input or
// output, so an override's own output also prices its reasoning. usedList
// is whether a bucket in use took a rate the list sets.
func overlay(sheet, o Rates, u Usage) (Rates, bool) {
	out := sheet
	usedList := false
	for _, f := range []struct {
		dst **float64
		v   *float64
		n   uint64
	}{
		{&out.Input, o.Input, u.Input}, {&out.CacheRead, o.CacheRead, u.CacheRead}, {&out.CacheWrite5m, o.CacheWrite5m, u.CacheWrite5m},
		{&out.CacheWrite1h, o.CacheWrite1h, u.CacheWrite1h}, {&out.Output, o.Output, u.Output}, {&out.Reasoning, o.Reasoning, u.Reasoning},
		{&out.AudioIn, o.AudioIn, u.AudioIn}, {&out.AudioOut, o.AudioOut, u.AudioOut}, {&out.ImageIn, o.ImageIn, u.ImageIn},
	} {
		if f.v != nil {
			*f.dst = f.v
		} else if f.n > 0 && *f.dst != nil {
			usedList = true
		}
	}
	if len(o.Units) > 0 {
		out.Units = make(map[string]float64, len(sheet.Units)+len(o.Units))
		for k, v := range sheet.Units {
			out.Units[k] = v
		}
		for k, v := range o.Units {
			out.Units[k] = v
		}
	}
	if u.Units > 0 {
		if _, ok := o.Units[u.UnitKind]; !ok {
			usedList = true
		}
	}
	return out, usedList
}

func (u Usage) zero() bool {
	return u.Input == 0 && u.CacheRead == 0 && u.CacheWrite5m == 0 && u.CacheWrite1h == 0 && u.Output == 0 &&
		u.Reasoning == 0 && u.AudioIn == 0 && u.AudioOut == 0 && u.ImageIn == 0 && u.Units == 0
}

// Discount takes pct percent off nusd, rounded to the nearest nano-USD.
func Discount(nusd uint64, pct float64) uint64 {
	pct = min(max(pct, 0), 100)
	return uint64(math.Round(float64(nusd) * (100 - pct) / 100))
}

// lookup finds the catalog entry of the call's answering model (the
// requested one when none was reported), as every surface prices it: the
// rollups keep only the answering model, so the requested one never takes
// part. A dated snapshot the catalog lacks prices as its undated alias at
// the same provider, exactly.
func (p *Pricer) lookup(c Call) (Match, bool) {
	cat := p.Catalog
	if cat == nil {
		return Match{}, false
	}
	model := c.ResponseModel
	if model == "" {
		model = c.RequestModel
	}
	match, ok := cat.Lookup(c.Provider, model, c.Operation)
	if !ok || !match.Exact {
		if base := undated(NormalizeOverrideModel(c.Provider, model)); base != "" {
			if alias, aliasOK := cat.Lookup(c.Provider, base, c.Operation); aliasOK && alias.Exact {
				return alias, true
			}
		}
	}
	return match, ok
}

// listQuote is the call's list price.
func (p *Pricer) listQuote(c Call, match Match, listed bool) Quoted {
	if !listed {
		return Quoted{Source: SourceUnpriced, Reason: ReasonUnknownModel}
	}
	r, ok := match.Model.rates(c.PricingTier, c.ServiceTier)
	if !ok {
		return Quoted{Source: SourceUnpriced, Reason: ReasonNoRate, Missing: TierMissing(c.PricingTier, c.ServiceTier)}
	}
	nusd, missing := r.cost(c.Usage, match.Model.Rates[""].Units)
	if missing != "" {
		return Quoted{Source: SourceUnpriced, Reason: ReasonNoRate, Missing: missing}
	}
	if !match.Exact {
		return Quoted{NUSD: nusd, Source: SourceApproximate, OK: true, Approximate: true}
	}
	return Quoted{NUSD: nusd, Source: SourceCatalog, OK: true}
}

// TierMissing is Quoted.Missing for a model without a sheet for a tier:
// "tier:<pricing tier>/<service tier>", base and standard when empty.
func TierMissing(pricingTier, serviceTier string) string {
	if pricingTier == "" {
		pricingTier = "base"
	}
	serviceTier = ServiceTier(serviceTier)
	if serviceTier == "" {
		serviceTier = "standard"
	}
	return "tier:" + pricingTier + "/" + serviceTier
}

// NormalizeOverrideModel is an override's model as stored and matched:
// lower case, without a leading "<provider>/" (only the override's own
// provider: "accounts/acme/models/x" keeps every segment).
func NormalizeOverrideModel(provider, model string) string {
	m := normalizeModel(model)
	prefix := strings.ToLower(strings.TrimSpace(provider)) + "/"
	if prefix != "/" && strings.HasPrefix(m, prefix) && len(m) > len(prefix) {
		m = m[len(prefix):]
	}
	return m
}

// NormalizeOverrideOperation is an override's operation as stored and
// matched: "" (any) stays "", the operations that share a chat price fold
// to chat.
func NormalizeOverrideOperation(op string) string {
	if strings.TrimSpace(op) == "" {
		return ""
	}
	return priceOperation(op)
}

// How closely an override's model matches a call's answering model.
const (
	rankProvider = iota // the override names no model
	rankAlias           // the answering model's undated alias
	rankStripped        // the answering model without its "<provider>/" prefix
	rankExact           // the answering model as reported
)

// find is the override in effect for c: among those matching its provider,
// answering model and operation and in effect at c.At, the closest model
// match (exact, then without the provider prefix, then the undated alias,
// then provider-wide), then an operation-specific one before "any", then
// the latest effective_from, then the latest change.
//
// Overrides match the model that answered (the requested one when none is
// reported), never another model the app asked for. The undated alias
// ("gpt-4o" for "gpt-4o-2024-08-06") matches a discount always, and an own
// price only when the catalog has no price of its own for the snapshot:
// a listed snapshot keeps its list price under an alias's own price.
func (p *Pricer) find(c Call) *Override {
	if len(p.Overrides) == 0 {
		return nil
	}
	provider := strings.ToLower(strings.TrimSpace(c.Provider))
	op := priceOperation(c.Operation)
	answering := c.ResponseModel
	if answering == "" {
		answering = c.RequestModel
	}
	exact := normalizeModel(answering)
	stripped := NormalizeOverrideModel(provider, answering)
	alias := undated(stripped)
	snapshotListed := -1 // unknown until an alias match needs it
	var (
		best     *Override
		bestRank int
	)
	for i := range p.Overrides {
		o := &p.Overrides[i]
		if strings.ToLower(strings.TrimSpace(o.Provider)) != provider {
			continue
		}
		if o.Operation != "" && priceOperation(o.Operation) != op {
			continue
		}
		if !o.EffectiveFrom.IsZero() && c.At.Before(o.EffectiveFrom) {
			continue
		}
		rank := rankProvider
		if o.Model != "" {
			m := NormalizeOverrideModel(provider, o.Model)
			switch {
			case m == exact:
				rank = rankExact
			case m == stripped:
				rank = rankStripped
			case alias != "" && m == alias:
				if o.Kind == KindPrice {
					if snapshotListed < 0 {
						snapshotListed = 0
						if p.Catalog != nil {
							if lm, ok := p.Catalog.Lookup(provider, answering, c.Operation); ok && lm.Exact {
								snapshotListed = 1
							}
						}
					}
					if snapshotListed == 1 {
						continue
					}
				}
				rank = rankAlias
			default:
				continue
			}
		}
		if best == nil || rank > bestRank || (rank == bestRank && better(o, best)) {
			best, bestRank = o, rank
		}
	}
	return best
}

func better(a, b *Override) bool {
	if (a.Operation != "") != (b.Operation != "") {
		return a.Operation != ""
	}
	if !a.EffectiveFrom.Equal(b.EffectiveFrom) {
		return a.EffectiveFrom.After(b.EffectiveFrom)
	}
	if !a.UpdatedAt.Equal(b.UpdatedAt) {
		return a.UpdatedAt.After(b.UpdatedAt)
	}
	return a.ID < b.ID
}

// Boundaries are the distinct effective_from days of the overrides, oldest
// first: a sum of calls spanning one of them must be split there to be
// priced right.
func (p *Pricer) Boundaries() []time.Time {
	if p == nil {
		return nil
	}
	var out []time.Time
	for _, o := range p.Overrides {
		if !o.EffectiveFrom.IsZero() && !slices.ContainsFunc(out, o.EffectiveFrom.Equal) {
			out = append(out, o.EffectiveFrom)
		}
	}
	slices.SortFunc(out, func(a, b time.Time) int { return a.Compare(b) })
	return out
}

// Search lists catalog models whose provider or model name contains every
// word of q (case-insensitive), by provider then model, at most limit.
func (c *Catalog) Search(q, provider string, limit int) []Model {
	if c == nil {
		return nil
	}
	words := strings.Fields(strings.ToLower(q))
	provider = strings.ToLower(strings.TrimSpace(provider))
	var out []Model
	for _, m := range c.Models {
		if provider != "" && m.Provider != provider {
			continue
		}
		hay := strings.ToLower(m.Provider + " " + m.Model + " " + m.Operation)
		ok := true
		for _, w := range words {
			if !strings.Contains(hay, w) {
				ok = false
				break
			}
		}
		if ok {
			out = append(out, m)
		}
	}
	slices.SortFunc(out, func(a, b Model) int {
		return strings.Compare(a.Provider+"\x00"+a.Model+"\x00"+a.Operation, b.Provider+"\x00"+b.Model+"\x00"+b.Operation)
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// OverrideFromStore builds an override from its stored form: rates is the
// JSON of a Rates (price overrides), effectiveFrom a UTC day where the epoch
// (or the zero time) means all history.
func OverrideFromStore(id, provider, model, operation, kind string, discountPct *float64, rates []byte, effectiveFrom, updatedAt time.Time) (Override, error) {
	o := Override{ID: id, Provider: provider, Model: model, Operation: operation, Kind: OverrideKind(kind), UpdatedAt: updatedAt}
	switch o.Kind {
	case KindDiscount:
		if discountPct == nil {
			return o, fmt.Errorf("llmprice: discount override %s has no percent", id)
		}
		o.DiscountPct = *discountPct
	case KindPrice:
		if err := json.Unmarshal(rates, &o.Rates); err != nil {
			return o, fmt.Errorf("llmprice: price override %s: %w", id, err)
		}
	default:
		return o, fmt.Errorf("llmprice: override %s has unknown kind %q", id, kind)
	}
	if effectiveFrom.After(time.Unix(0, 0)) {
		o.EffectiveFrom = time.Date(effectiveFrom.Year(), effectiveFrom.Month(), effectiveFrom.Day(), 0, 0, 0, 0, time.UTC)
	}
	return o, nil
}

// StoredOverride is an override row as the control plane keeps it.
type StoredOverride struct {
	ID, Provider, Model, Operation, Kind string
	DiscountPct                          *float64
	Rates                                []byte
	EffectiveFrom, UpdatedAt             time.Time
}

// BadOverride is a stored override that cannot be read, and why.
type BadOverride struct {
	ID  string
	Err error
}

// LoadOverrides reads stored overrides, skipping (and returning) the ones
// that cannot be read, so one bad row never stops the others from pricing.
func LoadOverrides(rows []StoredOverride) ([]Override, []BadOverride) {
	list := make([]Override, 0, len(rows))
	var bad []BadOverride
	for _, r := range rows {
		o, err := OverrideFromStore(r.ID, r.Provider, r.Model, r.Operation, r.Kind, r.DiscountPct, r.Rates, r.EffectiveFrom, r.UpdatedAt)
		if err != nil {
			bad = append(bad, BadOverride{ID: r.ID, Err: err})
			continue
		}
		list = append(list, o)
	}
	return list, bad
}

var reportedBad sync.Map

// FirstReport reports whether a bad override row is seen for the first
// time in this process, so it is logged once, not on every read.
func FirstReport(id string) bool {
	_, seen := reportedBad.LoadOrStore(id, struct{}{})
	return !seen
}

// Which recorded error types mean the provider answered the call with an
// error. The SDKs record a provider's own error code when it answered, and
// the class name of the exception (APITimeoutError, AbortError,
// ReadTimeout, ConnectException) when the call failed on the client side.
// A provider code is one of:
//   - lower case (OpenAI, Anthropic, Mistral, the SDKs' http_<status> and
//     stream_error): rate_limit_error, http_502;
//   - SCREAMING_SNAKE (Gemini and Vertex error.status): RESOURCE_EXHAUSTED;
//   - a known AWS (Bedrock) or Azure OpenAI error code, any case (Bedrock's
//     event streams spell them throttlingException): providerCodes.
//
// Lower-case names a client-side failure is recorded with (Python's socket
// timeout and gaierror, the Java SDK's old client_error fallback, connection
// errors) never count: clientCodes.
var (
	lowerCode     = regexp.MustCompile(`^[a-z0-9_.:-]+$`)
	screamingCode = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)
)

// providerCodes are AWS service errors Bedrock answers with, and Azure
// OpenAI's documented error codes, lower case.
var providerCodes = []string{
	// Bedrock runtime (InvokeModel, Converse and their streams).
	"accessdeniedexception", "internalserverexception", "modelerrorexception", "modelnotreadyexception",
	"modelstreamerrorexception", "modeltimeoutexception", "resourcenotfoundexception", "servicequotaexceededexception",
	"serviceunavailableexception", "throttlingexception", "validationexception", "conflictexception",
	"unrecognizedclientexception", "expiredtokenexception", "requestlimitexceeded",
	// Azure OpenAI.
	"deploymentnotfound", "operationnotsupported", "invalidpayload", "invalidrequest", "unauthorized",
	"toomanyrequests", "contentfilter", "quotaexceeded", "internalservererror", "serviceunavailable",
}

// clientCodes are lower-case names of client-side failures.
var clientCodes = []string{
	"timeout", "gaierror", "herror", "client_error", "clienterror", "connection_error", "connection_reset", "connection_refused",
	"connection_aborted", "connect_timeout", "read_timeout", "cancelled", "canceled", "aborted", "econnreset",
	"econnrefused", "etimedout", "enotfound", "eai_again", "socket_error",
}

// ProviderAnswered reports whether a failed call's error type says the
// provider answered with an error status. Only then does a failed call with
// no usage cost $0: after a client-side failure the provider may still have
// billed the work, so the call stays unpriced.
func ProviderAnswered(errorType string) bool {
	lower := strings.ToLower(errorType)
	if errorType == "" || slices.Contains(clientCodes, lower) {
		return false
	}
	return lowerCode.MatchString(errorType) || screamingCode.MatchString(errorType) || slices.Contains(providerCodes, lower)
}

// ProviderAnsweredSQL is ProviderAnswered as a ClickHouse condition on the
// column col (a fixed column name, never input; the lists are constants).
func ProviderAnsweredSQL(col string) string {
	quote := func(list []string) string {
		q := make([]string, len(list))
		for i, s := range list {
			q[i] = "'" + s + "'"
		}
		return "(" + strings.Join(q, ", ") + ")"
	}
	lower := "lower(" + col + ")"
	return "(" + col + " != '' AND " + lower + " NOT IN " + quote(clientCodes) + " AND (match(" + col + ", '" + lowerCode.String() +
		"') OR match(" + col + ", '" + screamingCode.String() + "') OR " + lower + " IN " + quote(providerCodes) + "))"
}
