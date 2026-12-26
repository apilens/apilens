package filter

import (
	"fmt"
	"strings"
	"unicode"

	"github.com/apilens/apilens/internal/query/schema"
)

// The where syntax, for what the legacy conditions cannot say (OR across
// fields, nesting):
//
//	expr    = or
//	or      = and { OR and }
//	and     = unary { [AND] unary }          a space is AND too
//	unary   = NOT unary | primary
//	primary = "(" expr ")" | condition | term
//	condition =
//	    field ( "=" | "!=" | ">" | ">=" | "<" | "<=" ) value
//	  | field [NOT] CONTAINS value
//	  | field [NOT] IN "(" value { "," value } ")"
//	  | field BETWEEN value AND value
//	  | field [NOT] EXISTS
//	term    = value                          a substring of the implicit field
//	value   = "quoted" | 'quoted' | word
//
// Keywords are case-insensitive. > and < are strict here; >= and <= are the
// legacy gt and lt. Field names are checked later, against the dataset.

type tokenKind int

const (
	tEOF tokenKind = iota
	tWord
	tString
	tLParen
	tRParen
	tComma
	tOp
)

type token struct {
	kind tokenKind
	text string
	pos  int
}

func lex(s string) ([]token, error) {
	var out []token
	i := 0
	for i < len(s) {
		c := s[i]
		switch c {
		case ' ', '\t', '\n', '\r':
			i++
		case '(':
			out = append(out, token{tLParen, "(", i})
			i++
		case ')':
			out = append(out, token{tRParen, ")", i})
			i++
		case ',':
			out = append(out, token{tComma, ",", i})
			i++
		case '=', '!', '<', '>':
			start := i
			i++
			if i < len(s) && s[i] == '=' {
				i++
			}
			op := s[start:i]
			if op == "!" {
				return nil, fmt.Errorf("position %d: ! must be followed by =", start)
			}
			if op == "==" {
				op = "="
			}
			out = append(out, token{tOp, op, start})
		case '"', '\'':
			start := i
			i++
			var b strings.Builder
			closed := false
			for i < len(s) {
				if s[i] == '\\' && i+1 < len(s) {
					b.WriteByte(s[i+1])
					i += 2
					continue
				}
				if s[i] == c {
					closed = true
					i++
					break
				}
				b.WriteByte(s[i])
				i++
			}
			if !closed {
				return nil, fmt.Errorf("position %d: unterminated quote", start)
			}
			out = append(out, token{tString, b.String(), start})
		default:
			start := i
			for i < len(s) && !strings.ContainsRune(" \t\r\n(),=!<>\"'", rune(s[i])) {
				i++
			}
			out = append(out, token{tWord, s[start:i], start})
		}
	}
	return append(out, token{tEOF, "", len(s)}), nil
}

type parser struct {
	toks  []token
	i     int
	depth int
	conds int
}

func (p *parser) peek() token { return p.toks[p.i] }
func (p *parser) peekAt(n int) token {
	if p.i+n < len(p.toks) {
		return p.toks[p.i+n]
	}
	return p.toks[len(p.toks)-1]
}
func (p *parser) next() token { t := p.toks[p.i]; p.i++; return t }

func (p *parser) keyword(t token, kw string) bool {
	return t.kind == tWord && strings.EqualFold(t.text, kw)
}

// ParseWhere reads a where expression. Field names are not checked here.
func ParseWhere(s string) (Expr, error) {
	if strings.TrimSpace(s) == "" {
		return And{}, nil
	}
	if len(s) > MaxWhere {
		return nil, fmt.Errorf("where is longer than %d bytes", MaxWhere)
	}
	toks, err := lex(s)
	if err != nil {
		return nil, fmt.Errorf("where: %w", err)
	}
	p := &parser{toks: toks}
	e, err := p.or()
	if err != nil {
		return nil, fmt.Errorf("where: %w", err)
	}
	if t := p.peek(); t.kind != tEOF {
		return nil, fmt.Errorf("where: position %d: unexpected %q", t.pos, t.text)
	}
	if p.conds > MaxConditions {
		return nil, fmt.Errorf("where: at most %d conditions", MaxConditions)
	}
	return e, nil
}

func (p *parser) or() (Expr, error) {
	first, err := p.and()
	if err != nil {
		return nil, err
	}
	terms := []Expr{first}
	for p.keyword(p.peek(), "or") {
		p.next()
		t, err := p.and()
		if err != nil {
			return nil, err
		}
		terms = append(terms, t)
	}
	if len(terms) == 1 {
		return first, nil
	}
	return Or{Terms: terms}, nil
}

func (p *parser) and() (Expr, error) {
	first, err := p.unary()
	if err != nil {
		return nil, err
	}
	terms := []Expr{first}
	for {
		t := p.peek()
		if p.keyword(t, "and") {
			p.next()
		} else if t.kind == tEOF || t.kind == tRParen || p.keyword(t, "or") {
			break
		}
		u, err := p.unary()
		if err != nil {
			return nil, err
		}
		terms = append(terms, u)
	}
	if len(terms) == 1 {
		return first, nil
	}
	return And{Terms: terms}, nil
}

func (p *parser) unary() (Expr, error) {
	if p.keyword(p.peek(), "not") {
		p.next()
		u, err := p.unary()
		if err != nil {
			return nil, err
		}
		return Not{Term: u}, nil
	}
	return p.primary()
}

func (p *parser) primary() (Expr, error) {
	t := p.peek()
	switch t.kind {
	case tLParen:
		p.depth++
		if p.depth > maxDepth {
			return nil, fmt.Errorf("position %d: nested deeper than %d", t.pos, maxDepth)
		}
		p.next()
		e, err := p.or()
		if err != nil {
			return nil, err
		}
		if c := p.next(); c.kind != tRParen {
			return nil, fmt.Errorf("position %d: missing )", c.pos)
		}
		p.depth--
		return e, nil
	case tString:
		p.next()
		return p.search(t)
	case tWord:
		if p.isCondition() {
			return p.condition()
		}
		if isKeyword(t.text) {
			return nil, fmt.Errorf("position %d: unexpected %s", t.pos, strings.ToUpper(t.text))
		}
		p.next()
		return p.search(t)
	}
	if t.kind == tEOF {
		return nil, fmt.Errorf("unexpected end of expression")
	}
	return nil, fmt.Errorf("position %d: unexpected %q", t.pos, t.text)
}

func isKeyword(s string) bool {
	switch strings.ToLower(s) {
	case "and", "or", "not", "in", "contains", "exists", "between":
		return true
	}
	return false
}

// isCondition reports whether the word at the cursor starts a condition: it
// is followed by an operator or an operator keyword.
func (p *parser) isCondition() bool {
	n := p.peekAt(1)
	if n.kind == tOp {
		return true
	}
	if n.kind != tWord {
		return false
	}
	switch strings.ToLower(n.text) {
	case "contains", "in", "exists", "between":
		return true
	case "not":
		m := p.peekAt(2)
		return p.keyword(m, "contains") || p.keyword(m, "in") || p.keyword(m, "exists")
	}
	return false
}

func (p *parser) search(t token) (Expr, error) {
	if t.text == "" {
		return nil, fmt.Errorf("position %d: empty search term", t.pos)
	}
	if len(t.text) > MaxValue {
		return nil, fmt.Errorf("position %d: a value is longer than %d bytes", t.pos, MaxValue)
	}
	p.conds++
	return Search{Text: t.text}, nil
}

func (p *parser) value() (string, error) {
	t := p.next()
	if t.kind != tWord && t.kind != tString {
		if t.kind == tEOF {
			return "", fmt.Errorf("a value is missing at the end")
		}
		return "", fmt.Errorf("position %d: want a value, have %q", t.pos, t.text)
	}
	if len(t.text) > MaxValue {
		return "", fmt.Errorf("position %d: a value is longer than %d bytes", t.pos, MaxValue)
	}
	return t.text, nil
}

func (p *parser) condition() (Expr, error) {
	field := p.next().text
	if !validField(field) {
		return nil, fmt.Errorf("%q is not a field name", field)
	}
	p.conds++
	t := p.next()
	negate := false
	if p.keyword(t, "not") {
		negate = true
		t = p.next()
	}
	switch {
	case t.kind == tOp:
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		op := map[string]schema.Op{"=": schema.OpEq, "!=": schema.OpNeq, ">": schema.OpGt, ">=": schema.OpGte, "<": schema.OpLt, "<=": schema.OpLte}[t.text]
		return Cond{Field: field, Op: op, Values: []string{v}}, nil
	case p.keyword(t, "contains"):
		v, err := p.value()
		if err != nil {
			return nil, err
		}
		op := schema.OpContains
		if negate {
			op = schema.OpNContains
		}
		return Cond{Field: field, Op: op, Values: []string{v}}, nil
	case p.keyword(t, "exists"):
		c := Cond{Field: field, Op: schema.OpExists}
		if negate {
			return Not{Term: c}, nil
		}
		return c, nil
	case p.keyword(t, "between"):
		lo, err := p.value()
		if err != nil {
			return nil, err
		}
		if a := p.next(); !p.keyword(a, "and") {
			return nil, fmt.Errorf("position %d: BETWEEN takes a AND b", a.pos)
		}
		hi, err := p.value()
		if err != nil {
			return nil, err
		}
		return Cond{Field: field, Op: schema.OpBetween, Values: []string{lo, hi}}, nil
	case p.keyword(t, "in"):
		if l := p.next(); l.kind != tLParen {
			return nil, fmt.Errorf("position %d: IN takes a list in parentheses", l.pos)
		}
		var terms []Expr
		for {
			v, err := p.value()
			if err != nil {
				return nil, err
			}
			op := schema.OpEq
			if negate {
				op = schema.OpNeq
			}
			terms = append(terms, Cond{Field: field, Op: op, Values: []string{v}})
			sep := p.next()
			if sep.kind == tRParen {
				break
			}
			if sep.kind != tComma {
				return nil, fmt.Errorf("position %d: want , or )", sep.pos)
			}
			p.conds++
		}
		if len(terms) == 1 {
			return terms[0], nil
		}
		if negate {
			return And{Terms: terms}, nil
		}
		return Or{Terms: terms}, nil
	}
	return nil, fmt.Errorf("position %d: want an operator after %s", t.pos, field)
}

// validField reports whether s looks like a field name: letters, digits and
// _ . [ ] { } -.
func validField(s string) bool {
	if s == "" || isKeyword(s) {
		return false
	}
	for _, r := range s {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) && !strings.ContainsRune("_.[]{}-", r) {
			return false
		}
	}
	return true
}
