// Light syntax colouring for one line of code in an exception's frame: keywords, strings, numbers
// and comments, for Python, JavaScript/TypeScript and Java alike. No parser: a line is cut into
// tokens by a few patterns, good enough to read, never wrong enough to mislead.

export type TokenKind = "plain" | "kw" | "str" | "num" | "com";
export interface CodeToken {
  text: string;
  kind: TokenKind;
}

const KEYWORDS = new Set([
  // Python
  "def", "class", "return", "if", "elif", "else", "for", "while", "try", "except", "finally", "raise", "with", "as", "from", "import", "await", "async", "lambda", "yield", "in", "is", "not", "and", "or", "None", "True", "False", "pass", "break", "continue", "global", "nonlocal", "del", "assert",
  // JavaScript / TypeScript / Java
  "function", "const", "let", "var", "new", "throw", "catch", "typeof", "instanceof", "this", "null", "undefined", "true", "false", "public", "private", "protected", "static", "void", "final", "extends", "implements", "interface", "throws", "switch", "case", "default", "do", "export", "super",
]);

// One alternation, tried left to right at each position: a comment runs to the end of the line; a
// string may carry a Python prefix (f, r, b) and backslash escapes; a word; a number; anything else.
const TOKEN = /(#.*$|\/\/.*$)|((?:\b[rRbBfFuU]{1,2})?(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?))|([A-Za-z_$][\w$]*)|(\b\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\s+|.)/g;

/** `line` cut into coloured tokens; adjacent plain text is joined. */
export function codeTokens(line: string): CodeToken[] {
  const out: CodeToken[] = [];
  const add = (text: string, kind: TokenKind) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind && kind === "plain") last.text += text;
    else out.push({ text, kind });
  };
  for (const m of line.matchAll(TOKEN)) {
    if (m[1]) add(m[1], "com");
    else if (m[2]) add(m[2], "str");
    else if (m[3]) add(m[3], KEYWORDS.has(m[3]) ? "kw" : "plain");
    else if (m[4]) add(m[4], "num");
    else add(m[0], "plain");
  }
  return out;
}
