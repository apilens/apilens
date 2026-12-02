package orgs

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// Initials returns the initials of a display name: the first letters of its
// first and last words, upper-cased ("Ada Lovelace" → "AL", "Ada" → "A"). An
// email address uses its local part.
func Initials(display string) string {
	if at := strings.IndexByte(display, '@'); at >= 0 {
		display = display[:at]
	}
	words := strings.FieldsFunc(display, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
	if len(words) == 0 {
		return ""
	}
	first := func(w string) string {
		r, _ := utf8.DecodeRuneInString(w)
		return string(unicode.ToUpper(r))
	}
	out := first(words[0])
	if len(words) > 1 {
		out += first(words[len(words)-1])
	}
	return out
}
