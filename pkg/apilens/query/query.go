// Package query is the public extension API of the apiLens query engine: how
// a module (in this repository or outside it) adds a dataset that every
// query surface can read — the query API, saved views and MCP tools.
//
// A dataset declares its tenant column, its physical sources (one raw table,
// optional rollups), its fields with the fixed SQL each renders, and its
// named measures. Register it once at startup; the engine resolves, plans,
// guards and runs queries against it. The core requests dataset registers
// through this same API, so the public surface is the one the product uses.
package query

import (
	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// The registry types, re-exported.
type (
	Dataset      = schema.Dataset
	Source       = schema.Source
	Field        = schema.Field
	Facet        = schema.Facet
	Measure      = schema.Measure
	Pattern      = schema.Pattern
	Catalog      = schema.Catalog
	DynamicField = schema.DynamicField
	Op           = schema.Op
	Type         = schema.Type
	Match        = schema.Match
	Registry     = schema.Registry
)

// Operators, types and match kinds, re-exported.
const (
	OpEq        = schema.OpEq
	OpNeq       = schema.OpNeq
	OpContains  = schema.OpContains
	OpNContains = schema.OpNContains
	OpGt        = schema.OpGt
	OpGte       = schema.OpGte
	OpLt        = schema.OpLt
	OpLte       = schema.OpLte
	OpBetween   = schema.OpBetween
	OpExists    = schema.OpExists

	TypeString = schema.TypeString
	TypeNumber = schema.TypeNumber
	TypeUUID   = schema.TypeUUID
	TypeEnum   = schema.TypeEnum
	TypeBool   = schema.TypeBool
	TypeStatus = schema.TypeStatus
	TypeTime   = schema.TypeTime

	MatchText      = schema.MatchText
	MatchTextAny   = schema.MatchTextAny
	MatchRoute     = schema.MatchRoute
	MatchUpper     = schema.MatchUpper
	MatchUUID      = schema.MatchUUID
	MatchStatus    = schema.MatchStatus
	MatchLevel     = schema.MatchLevel
	MatchNumber    = schema.MatchNumber
	MatchBool      = schema.MatchBool
	MatchExtracted = schema.MatchExtracted
	MatchPayload   = schema.MatchPayload
	MatchAttribute = schema.MatchAttribute

	// The attribute convention every signal table follows.
	AttrPrefix       = schema.AttrPrefix
	AttrColumn       = schema.AttrColumn
	AttrNumberColumn = schema.AttrNumberColumn
)

// AttributePattern is the attr.<key> pattern of a dataset whose raw table
// follows the attribute convention (attributes and attr_number maps).
func AttributePattern(catalog Catalog) Pattern { return schema.AttributePattern(catalog) }

// Register adds d to the registry the binary serves. It fails on an invalid
// or duplicate dataset.
func Register(d Dataset) error { return schema.Default.Register(d) }

// Unregister removes a dataset (a module switched off).
func Unregister(name string) { schema.Default.Unregister(name) }

// Default is the registry the binary serves.
func Default() *Registry { return schema.Default }
