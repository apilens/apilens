package query

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity"
	"github.com/apilens/apilens/internal/identity/audit"
	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// AI pricing settings (plan P9.1, spec C1, C5, C6): the price catalog to
// search and a project's own price overrides. Everyone who can view the
// project (and its read key) reads them; project admins (manage_capture:
// project admins, organization owners and admins) add, change and remove
// overrides. Overrides apply at read time in the single pricing path
// (llmPricer), so every surface agrees, and to past calls too.

// The AI pricing operations' paths.
const (
	PriceOverridesPath = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/ai/price-overrides"
	PriceOverridePath  = PriceOverridesPath + "/{id}"
	PriceCatalogPath   = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/ai/price-catalog"
)

// Limits of the price overrides.
const (
	maxPriceOverrides = 200
	maxRatePerMillion = 1_000_000.0 // USD per million tokens (or per unit)
	maxUnitKinds      = 10
)

// priceOverrideStore is the control-plane subset the AI pricing operations
// use; *db.Queries satisfies it. The Service's Catalog must implement it,
// or the operations answer 503.
type priceOverrideStore interface {
	priceOverrideReader
	CountLlmPriceOverrides(ctx context.Context, projectID uuid.UUID) (int64, error)
	LockLlmPriceOverrides(ctx context.Context, lockKey string) error
	GetLlmPriceOverride(ctx context.Context, arg db.GetLlmPriceOverrideParams) (db.LlmPriceOverride, error)
	CreateLlmPriceOverride(ctx context.Context, arg db.CreateLlmPriceOverrideParams) (db.LlmPriceOverride, error)
	UpdateLlmPriceOverride(ctx context.Context, arg db.UpdateLlmPriceOverrideParams) (db.LlmPriceOverride, error)
	DeleteLlmPriceOverride(ctx context.Context, arg db.DeleteLlmPriceOverrideParams) (int64, error)
}

// PriceRates are per-bucket prices, USD per million tokens; units are USD
// per unit by unit kind. An omitted bucket falls back as list prices do.
type PriceRates struct {
	Input        *float64           `json:"input,omitempty" minimum:"0" maximum:"1000000" doc:"Uncached input tokens."`
	CacheRead    *float64           `json:"cache_read,omitempty" minimum:"0" maximum:"1000000" doc:"Input tokens read from the prompt cache; omitted bills as input."`
	CacheWrite5m *float64           `json:"cache_write_5m,omitempty" minimum:"0" maximum:"1000000" doc:"Input tokens written to a 5-minute cache; omitted bills as input."`
	CacheWrite1h *float64           `json:"cache_write_1h,omitempty" minimum:"0" maximum:"1000000" doc:"Input tokens written to a 1-hour cache; omitted bills as a 5-minute write."`
	Output       *float64           `json:"output,omitempty" minimum:"0" maximum:"1000000" doc:"Output tokens, excluding reasoning."`
	Reasoning    *float64           `json:"reasoning,omitempty" minimum:"0" maximum:"1000000" doc:"Reasoning tokens; omitted bills as output."`
	AudioIn      *float64           `json:"audio_in,omitempty" minimum:"0" maximum:"1000000" doc:"Audio input tokens; omitted bills as input."`
	AudioOut     *float64           `json:"audio_out,omitempty" minimum:"0" maximum:"1000000" doc:"Audio output tokens; omitted bills as output."`
	ImageIn      *float64           `json:"image_in,omitempty" minimum:"0" maximum:"1000000" doc:"Image input tokens; omitted bills as input."`
	Units        map[string]float64 `json:"units,omitempty" doc:"USD per unit by unit kind (image, second, web_search_call, ...), at most 10."`
}

func (r PriceRates) toRates() llmprice.Rates {
	return llmprice.Rates{Input: r.Input, CacheRead: r.CacheRead, CacheWrite5m: r.CacheWrite5m, CacheWrite1h: r.CacheWrite1h,
		Output: r.Output, Reasoning: r.Reasoning, AudioIn: r.AudioIn, AudioOut: r.AudioOut, ImageIn: r.ImageIn, Units: r.Units}
}

func priceRatesOf(r llmprice.Rates) PriceRates {
	return PriceRates{Input: r.Input, CacheRead: r.CacheRead, CacheWrite5m: r.CacheWrite5m, CacheWrite1h: r.CacheWrite1h,
		Output: r.Output, Reasoning: r.Reasoning, AudioIn: r.AudioIn, AudioOut: r.AudioOut, ImageIn: r.ImageIn, Units: r.Units}
}

// LLMPriceOverride is one of a project's AI price overrides.
type LLMPriceOverride struct {
	ID            string      `json:"id" format:"uuid"`
	Provider      string      `json:"provider" doc:"Provider as the SDKs send it (openai, anthropic, selfhosted, ...)."`
	Model         string      `json:"model" doc:"Model it applies to; empty means every model of the provider (discounts only)."`
	Operation     string      `json:"operation" doc:"Operation it applies to (chat, embeddings, ...); empty means any."`
	Kind          string      `json:"kind" enum:"discount,price" doc:"discount: a percent off the list price; price: the project's own rates, which also price models the catalog does not know."`
	DiscountPct   *float64    `json:"discount_pct" required:"true" nullable:"true" doc:"Percent off the list price (0 to 100) of a discount; null for a price."`
	Rates         *PriceRates `json:"rates,omitempty" required:"false" doc:"The rates of a price; omitted for a discount."`
	EffectiveFrom *string     `json:"effective_from" required:"true" nullable:"true" doc:"First UTC day (YYYY-MM-DD) it applies to; null means all history."`
	Note          string      `json:"note" doc:"Why the override exists (a contract, a GPU cost estimate)."`
	CreatedBy     *string     `json:"created_by" required:"true" nullable:"true" format:"uuid"`
	CreatedAt     time.Time   `json:"created_at"`
	UpdatedAt     time.Time   `json:"updated_at"`
}

// LLMPriceOverrideBody is the editable part of an override. Exported so
// Huma reads its fields in the request schemas.
type LLMPriceOverrideBody struct {
	Provider      string      `json:"provider" minLength:"1" maxLength:"64" doc:"Provider as the SDKs send it; matched case-insensitively."`
	Model         string      `json:"model,omitempty" maxLength:"256" doc:"Model it applies to, matched case-insensitively against the model that answered and the one asked for; omitted means every model of the provider (discounts only)."`
	Operation     string      `json:"operation,omitempty" maxLength:"64" doc:"Operation it applies to (chat, embeddings, ...); omitted means any."`
	Kind          string      `json:"kind" enum:"discount,price" doc:"discount needs discount_pct; price needs a model and rates."`
	DiscountPct   *float64    `json:"discount_pct,omitempty" required:"false" doc:"Percent off the list price, more than 0 and at most 100 (100 is free). A discount leaves a model without a list price unpriced."`
	Rates         *PriceRates `json:"rates,omitempty" required:"false" doc:"The rates of a price, with at least one bucket."`
	EffectiveFrom string      `json:"effective_from,omitempty" pattern:"^([0-9]{4}-[0-9]{2}-[0-9]{2})?$" doc:"First UTC day it applies to (YYYY-MM-DD); omitted means all history."`
	Note          string      `json:"note,omitempty" maxLength:"200"`
}

type priceOverrideIDInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	ID      string `path:"id" format:"uuid"`
}

type createPriceOverrideInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Body    LLMPriceOverrideBody
}

type updatePriceOverrideInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	ID      string `path:"id" format:"uuid"`
	Body    LLMPriceOverrideBody
}

type priceOverrideOutput struct{ Body LLMPriceOverride }

type priceOverridesOutput struct {
	Body struct {
		Overrides []LLMPriceOverride `json:"overrides" doc:"The project's overrides by provider, model, operation and effective day."`
	}
}

type priceCatalogInput struct {
	Project  string `path:"project" maxLength:"63" doc:"Project slug."`
	Q        string `query:"q" maxLength:"128" doc:"Words the provider, model or operation must all contain (case-insensitive); empty lists every model."`
	Provider string `query:"provider" maxLength:"64" doc:"Only this provider's models."`
	Limit    int    `query:"limit" minimum:"1" maximum:"100" default:"25"`
}

// CatalogPrice is one model of the price catalog.
type CatalogPrice struct {
	Provider     string     `json:"provider"`
	Model        string     `json:"model"`
	Operation    string     `json:"operation"`
	Standard     PriceRates `json:"standard" doc:"The standard price sheet, USD per million tokens (per unit for units)."`
	ServiceTiers []string   `json:"service_tiers" doc:"Other service tiers with their own sheet: batch, flex, priority."`
	ContextTiers []string   `json:"context_tiers" doc:"Context-length tiers with their own sheet (above_200k, ...)."`
}

type priceCatalogOutput struct {
	Body struct {
		Source    string         `json:"source" doc:"Where the catalog was converted from (LiteLLM's price map at a commit)."`
		Generated string         `json:"generated" doc:"When the catalog was converted."`
		Matches   int            `json:"matches" doc:"Models matching the search, across the limit."`
		Models    []CatalogPrice `json:"models" doc:"Matching models by provider and model, at most limit."`
	}
}

func registerPriceOverrides(api huma.API, s *Service, guard *authz.Guard) {
	view := huma.Middlewares{guard.RequireProject(api, authz.ProjectView)}
	manage := huma.Middlewares{guard.RequireProject(api, authz.ProjectManageCapture)}
	session := []map[string][]string{{authn.SchemeSession: {}}}
	readers := []map[string][]string{{authn.SchemeSession: {}}, {SchemeReadKey: {}}}
	guarded := []identity.ErrCode{identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable}
	writeGuarded := append([]identity.ErrCode{identity.CodeForbidden}, guarded...)
	readable := " Open to a session that can view the project or to the project's read key."
	admins := " Needs a user session with manage_capture on the project (project admins, organization owners and admins); 403 for other members. " +
		"Every read that prices LLM calls applies the change at once on this server and within 30 seconds on the others."
	op := func(id, method, path, summary, desc string, write bool, status int, errs ...int) huma.Operation {
		o := huma.Operation{
			OperationID: id, Method: method, Path: path, Summary: summary,
			Tags: []string{server.TagProjects}, DefaultStatus: status, Errors: errs,
			Description: desc + readable, Security: readers, Middlewares: view,
		}
		if !write {
			return identity.Operation(api, o, guarded...)
		}
		o.Description, o.Security, o.Middlewares = desc+admins, session, manage
		return identity.Operation(api, o, writeGuarded...)
	}
	huma.Register(api, op("list-llm-price-overrides", http.MethodGet, PriceOverridesPath, "List the AI price overrides of a project",
		"The project's own LLM prices: discounts off the list price and absolute per-bucket prices, each from a UTC day.", false, 0), s.listPriceOverrides)
	huma.Register(api, op("create-llm-price-override", http.MethodPost, PriceOverridesPath, "Add an AI price override",
		"Adds a discount off the list price or the project's own per-bucket prices for a provider's model (custom and self-hosted models too). "+
			"The same provider, model, operation and effective day twice answers 409, as does a project that already has 200; a body that breaks a rule answers 422.",
		true, http.StatusCreated, http.StatusConflict, http.StatusUnprocessableEntity), s.createPriceOverride)
	huma.Register(api, op("update-llm-price-override", http.MethodPut, PriceOverridePath, "Replace an AI price override",
		"Replaces every field of an override. Another override's provider, model, operation and effective day answers 409; a body that breaks a rule answers 422.",
		true, 0, http.StatusConflict, http.StatusUnprocessableEntity), s.updatePriceOverride)
	huma.Register(api, op("delete-llm-price-override", http.MethodDelete, PriceOverridePath, "Remove an AI price override",
		"Removes an override; calls price at the list price again.", true, http.StatusNoContent), s.deletePriceOverride)
	huma.Register(api, op("search-llm-price-catalog", http.MethodGet, PriceCatalogPath, "Search the AI price catalog",
		"The list prices LLM calls are priced with when no override applies (ADR 0011).", false, 0), s.searchPriceCatalog)
}

// priceWrite runs write in one transaction, so the cap's lock and count
// and the insert hold together whatever is wired: through audited (which
// also records the event) when audit is on, else on the alerts pool. With
// neither there is no transaction to run in, and writes answer 503.
func (s *Service) priceWrite(ctx context.Context, t authz.Target, store priceOverrideStore, write func(priceOverrideStore) (*audit.Event, error)) error {
	if s.audit != nil {
		return audited(ctx, s, t, store, func(q *db.Queries) priceOverrideStore { return q }, write)
	}
	if s.alerts == nil || s.alerts.pool == nil {
		return huma.Error503ServiceUnavailable("AI pricing writes unavailable")
	}
	tx, err := s.alerts.pool.Begin(ctx)
	if err != nil {
		return internalError("begin", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := write(db.New(tx)); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return internalError("commit", err)
	}
	return nil
}

// priceScope is the project the guard authorized and the overrides store.
func (s *Service) priceScope(ctx context.Context) (priceOverrideStore, authz.Target, error) {
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, t, identity.Err(identity.CodeUnauthenticated)
	}
	store, ok := s.catalog.(priceOverrideStore)
	if !ok {
		return nil, t, huma.Error503ServiceUnavailable("AI pricing unavailable")
	}
	return store, t, nil
}

func (s *Service) listPriceOverrides(ctx context.Context, _ *projectPathInput) (*priceOverridesOutput, error) {
	store, t, err := s.priceScope(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := store.ListLlmPriceOverrides(ctx, t.ProjectID)
	if err != nil {
		return nil, internalError("list price overrides", err)
	}
	out := &priceOverridesOutput{}
	out.Body.Overrides = make([]LLMPriceOverride, 0, len(rows))
	for _, r := range rows {
		o, err := toPriceOverride(r)
		if err != nil {
			return nil, internalError("price override", err)
		}
		out.Body.Overrides = append(out.Body.Overrides, o)
	}
	return out, nil
}

func (s *Service) createPriceOverride(ctx context.Context, in *createPriceOverrideInput) (*priceOverrideOutput, error) {
	store, t, err := s.priceScope(ctx)
	if err != nil {
		return nil, err
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	v, err := checkPriceOverride(in.Body)
	if err != nil {
		return nil, err
	}
	var row db.LlmPriceOverride
	if err := s.priceWrite(ctx, t, store, func(store priceOverrideStore) (*audit.Event, error) {
		// Held to the end of the transaction, so concurrent creates count one after another.
		if err := store.LockLlmPriceOverrides(ctx, "llm_price_overrides:"+t.ProjectID.String()); err != nil {
			return nil, internalError("lock price overrides", err)
		}
		n, err := store.CountLlmPriceOverrides(ctx, t.ProjectID)
		if err != nil {
			return nil, internalError("count price overrides", err)
		}
		if n >= maxPriceOverrides {
			return nil, huma.Error409Conflict(fmt.Sprintf("the project already has %d price overrides, the most allowed; remove one first", maxPriceOverrides))
		}
		row, err = store.CreateLlmPriceOverride(ctx, db.CreateLlmPriceOverrideParams{
			ProjectID: t.ProjectID, Provider: v.provider, Model: v.model, Operation: v.operation, Kind: v.kind,
			DiscountPct: v.discount, Rates: v.rates, EffectiveFrom: v.from, Note: v.note, CreatedBy: user,
		})
		if isUniqueViolation(err) {
			return nil, huma.Error409Conflict("the project already has an override for this provider, model, operation and day")
		}
		if err != nil {
			return nil, internalError("create price override", err)
		}
		return &audit.Event{Kind: audit.LLMPriceOverrideCreated, Target: priceOverrideTarget(row), Changes: audit.Diff(nil, priceOverrideValues(row))}, nil
	}); err != nil {
		return nil, err
	}
	s.priceOverrides.invalidate(t.ProjectID)
	o, err := toPriceOverride(row)
	if err != nil {
		return nil, internalError("price override", err)
	}
	return &priceOverrideOutput{Body: o}, nil
}

func (s *Service) updatePriceOverride(ctx context.Context, in *updatePriceOverrideInput) (*priceOverrideOutput, error) {
	store, t, err := s.priceScope(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := alertUser(ctx); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.ID)
	if err != nil {
		return nil, huma.Error404NotFound("price override not found")
	}
	v, err := checkPriceOverride(in.Body)
	if err != nil {
		return nil, err
	}
	var row db.LlmPriceOverride
	if err := s.priceWrite(ctx, t, store, func(store priceOverrideStore) (*audit.Event, error) {
		cur, err := store.GetLlmPriceOverride(ctx, db.GetLlmPriceOverrideParams{ID: id, ProjectID: t.ProjectID})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, huma.Error404NotFound("price override not found")
		}
		if err != nil {
			return nil, internalError("price override", err)
		}
		row, err = store.UpdateLlmPriceOverride(ctx, db.UpdateLlmPriceOverrideParams{
			ID: id, ProjectID: t.ProjectID, Provider: v.provider, Model: v.model, Operation: v.operation, Kind: v.kind,
			DiscountPct: v.discount, Rates: v.rates, EffectiveFrom: v.from, Note: v.note,
		})
		switch {
		case isUniqueViolation(err):
			return nil, huma.Error409Conflict("the project already has an override for this provider, model, operation and day")
		case errors.Is(err, pgx.ErrNoRows):
			return nil, huma.Error404NotFound("price override not found")
		case err != nil:
			return nil, internalError("update price override", err)
		}
		changes := audit.Diff(priceOverrideValues(cur), priceOverrideValues(row))
		if changes == nil {
			return nil, nil
		}
		return &audit.Event{Kind: audit.LLMPriceOverrideUpdated, Target: priceOverrideTarget(row), Changes: changes}, nil
	}); err != nil {
		return nil, err
	}
	s.priceOverrides.invalidate(t.ProjectID)
	o, err := toPriceOverride(row)
	if err != nil {
		return nil, internalError("price override", err)
	}
	return &priceOverrideOutput{Body: o}, nil
}

func (s *Service) deletePriceOverride(ctx context.Context, in *priceOverrideIDInput) (*struct{}, error) {
	store, t, err := s.priceScope(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := alertUser(ctx); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.ID)
	if err != nil {
		return nil, huma.Error404NotFound("price override not found")
	}
	if err := s.priceWrite(ctx, t, store, func(store priceOverrideStore) (*audit.Event, error) {
		cur, err := store.GetLlmPriceOverride(ctx, db.GetLlmPriceOverrideParams{ID: id, ProjectID: t.ProjectID})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, huma.Error404NotFound("price override not found")
		}
		if err != nil {
			return nil, internalError("price override", err)
		}
		n, err := store.DeleteLlmPriceOverride(ctx, db.DeleteLlmPriceOverrideParams{ID: id, ProjectID: t.ProjectID})
		if err != nil {
			return nil, internalError("delete price override", err)
		}
		if n == 0 {
			return nil, huma.Error404NotFound("price override not found")
		}
		return &audit.Event{Kind: audit.LLMPriceOverrideDeleted, Target: priceOverrideTarget(cur), Changes: audit.Diff(priceOverrideValues(cur), nil)}, nil
	}); err != nil {
		return nil, err
	}
	s.priceOverrides.invalidate(t.ProjectID)
	return nil, nil
}

func (s *Service) searchPriceCatalog(ctx context.Context, in *priceCatalogInput) (*priceCatalogOutput, error) {
	if _, ok := authz.TargetFromContext(ctx); !ok {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	out := &priceCatalogOutput{}
	out.Body.Models = []CatalogPrice{}
	cat := priceCatalog()
	if cat == nil {
		return out, nil
	}
	out.Body.Source, out.Body.Generated = cat.Source, cat.Generated
	all := cat.Search(in.Q, in.Provider, 0)
	out.Body.Matches = len(all)
	limit := in.Limit
	if limit <= 0 {
		limit = 25
	}
	for _, m := range all[:min(len(all), limit)] {
		p := CatalogPrice{Provider: m.Provider, Model: m.Model, Operation: m.Operation, Standard: priceRatesOf(m.Rates[""]),
			ServiceTiers: []string{}, ContextTiers: []string{}}
		for _, st := range []string{"batch", "flex", "priority"} {
			if _, ok := m.Rates[st]; ok {
				p.ServiceTiers = append(p.ServiceTiers, st)
			}
		}
		for _, t := range m.Tiers {
			p.ContextTiers = append(p.ContextTiers, t.Name)
		}
		out.Body.Models = append(out.Body.Models, p)
	}
	return out, nil
}

// checkedOverride is a validated override body, as stored.
type checkedOverride struct {
	provider, model, operation, kind, note string
	discount                               *float64
	rates                                  []byte
	from                                   pgtype.Date
}

var unitKindPattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)

// allHistory is the stored effective_from of an override without one.
var allHistory = time.Date(1970, 1, 1, 0, 0, 0, 0, time.UTC)

// checkPriceOverride validates and normalizes an override body: the model
// without a "provider/" prefix and the operation folded as matching folds it
// (responses and text_completion are chat), so the unique key and matching
// agree.
func checkPriceOverride(b LLMPriceOverrideBody) (checkedOverride, error) {
	v := checkedOverride{
		provider:  strings.ToLower(strings.TrimSpace(b.Provider)),
		model:     llmprice.NormalizeOverrideModel(b.Provider, b.Model),
		operation: llmprice.NormalizeOverrideOperation(b.Operation),
		kind:      b.Kind,
		note:      strings.TrimSpace(b.Note),
		from:      pgtype.Date{Time: allHistory, Valid: true},
	}
	bad := huma.Error422UnprocessableEntity
	if v.provider == "" {
		return v, bad("provider is required")
	}
	switch llmprice.OverrideKind(v.kind) {
	case llmprice.KindDiscount:
		if b.Rates != nil {
			return v, bad("a discount takes discount_pct, not rates")
		}
		if b.DiscountPct == nil || math.IsNaN(*b.DiscountPct) || *b.DiscountPct <= 0 || *b.DiscountPct > 100 {
			return v, bad("discount_pct must be more than 0 and at most 100")
		}
		pct := *b.DiscountPct
		v.discount = &pct
	case llmprice.KindPrice:
		if b.DiscountPct != nil {
			return v, bad("a price takes rates, not discount_pct")
		}
		if v.model == "" {
			return v, bad("a price needs a model")
		}
		if b.Rates == nil {
			return v, bad("a price needs rates")
		}
		if err := checkRates(*b.Rates); err != nil {
			return v, err
		}
		raw, err := json.Marshal(b.Rates.toRates())
		if err != nil {
			return v, internalError("rates", err)
		}
		v.rates = raw
	default:
		return v, bad("kind must be discount or price")
	}
	if b.EffectiveFrom != "" {
		d, err := time.Parse(time.DateOnly, b.EffectiveFrom)
		if err != nil || d.Year() < 2000 || d.Year() > 2100 {
			return v, bad("effective_from must be a day (YYYY-MM-DD) from 2000 to 2100")
		}
		v.from = pgtype.Date{Time: d, Valid: true}
	}
	return v, nil
}

func checkRates(r PriceRates) error {
	bad := huma.Error422UnprocessableEntity
	set := 0
	for name, p := range map[string]*float64{
		"input": r.Input, "cache_read": r.CacheRead, "cache_write_5m": r.CacheWrite5m, "cache_write_1h": r.CacheWrite1h,
		"output": r.Output, "reasoning": r.Reasoning, "audio_in": r.AudioIn, "audio_out": r.AudioOut, "image_in": r.ImageIn,
	} {
		if p == nil {
			continue
		}
		if math.IsNaN(*p) || *p < 0 || *p > maxRatePerMillion {
			return bad(fmt.Sprintf("rates.%s must be from 0 to %g USD per million tokens", name, maxRatePerMillion))
		}
		set++
	}
	if len(r.Units) > maxUnitKinds {
		return bad(fmt.Sprintf("rates.units has at most %d unit kinds", maxUnitKinds))
	}
	for k, p := range r.Units {
		if !unitKindPattern.MatchString(k) {
			return bad(fmt.Sprintf("rates.units: %q is not a unit kind (lower case letters, digits and _)", k))
		}
		if math.IsNaN(p) || p < 0 || p > maxRatePerMillion {
			return bad(fmt.Sprintf("rates.units.%s must be from 0 to %g USD per unit", k, maxRatePerMillion))
		}
		set++
	}
	if set == 0 {
		return bad("a price needs at least one rate")
	}
	return nil
}

func toPriceOverride(r db.LlmPriceOverride) (LLMPriceOverride, error) {
	o := LLMPriceOverride{
		ID: r.ID.String(), Provider: r.Provider, Model: r.Model, Operation: r.Operation, Kind: r.Kind,
		DiscountPct: r.DiscountPct, Note: r.Note, CreatedAt: r.CreatedAt.UTC(), UpdatedAt: r.UpdatedAt.UTC(),
	}
	if r.Rates != nil {
		var rates llmprice.Rates
		if err := json.Unmarshal(r.Rates, &rates); err != nil {
			return o, err
		}
		pr := priceRatesOf(rates)
		o.Rates = &pr
	}
	if r.EffectiveFrom.Valid && r.EffectiveFrom.Time.After(allHistory) {
		d := r.EffectiveFrom.Time.Format(time.DateOnly)
		o.EffectiveFrom = &d
	}
	if r.CreatedBy != nil {
		u := r.CreatedBy.String()
		o.CreatedBy = &u
	}
	return o, nil
}

// priceOverrideTarget names an override in the audit log.
func priceOverrideTarget(r db.LlmPriceOverride) audit.Target {
	label := r.Provider + "/" + r.Model
	if r.Model == "" {
		label = r.Provider + " (every model)"
	}
	return audit.Target{Type: "llm_price_override", ID: r.ID.String(), Label: label}
}

// priceOverrideValues are an override as its audit changes record it.
func priceOverrideValues(r db.LlmPriceOverride) map[string]any {
	o, _ := toPriceOverride(r)
	return map[string]any{
		"provider": o.Provider, "model": o.Model, "operation": o.Operation, "kind": o.Kind,
		"discount_pct": o.DiscountPct, "rates": o.Rates, "effective_from": o.EffectiveFrom, "note": o.Note,
	}
}
