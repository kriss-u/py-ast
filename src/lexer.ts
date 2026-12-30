/**
 * Python Lexical Analyzer (Tokenizer)
 * Converts Python source code into a stream of tokens
 */

import { quoteContextAt, scanInterpolatedBody } from "./interpolation.js";

/**
 * The kind of a lexical token produced by {@link Lexer}.
 *
 * Mirrors CPython's `tokenize` module categories: literals, keywords,
 * operators/delimiters, comparison and assignment operators, and the
 * structural tokens (`NEWLINE`/`INDENT`/`DEDENT`/`EOF`) used to represent
 * Python's significant whitespace. F-string specific values
 * (`FSTRING_START`/`FSTRING_MIDDLE`/`FSTRING_END`) are reserved for future
 * use; this lexer currently emits whole f-strings as a single `STRING`
 * token (see {@link Lexer.scanInterpolatedStringLiteral}).
 */
export enum TokenType {
	// Literals
	NUMBER = "NUMBER",
	STRING = "STRING",
	NAME = "NAME",

	// Keywords
	AND = "AND",
	AS = "AS",
	ASSERT = "ASSERT",
	ASYNC = "ASYNC",
	AWAIT = "AWAIT",
	BREAK = "BREAK",
	CLASS = "CLASS",
	CONTINUE = "CONTINUE",
	DEF = "DEF",
	DEL = "DEL",
	ELIF = "ELIF",
	ELSE = "ELSE",
	EXCEPT = "EXCEPT",
	FALSE = "FALSE",
	FINALLY = "FINALLY",
	FOR = "FOR",
	FROM = "FROM",
	GLOBAL = "GLOBAL",
	IF = "IF",
	IMPORT = "IMPORT",
	IN = "IN",
	IS = "IS",
	LAMBDA = "LAMBDA",
	MATCH = "MATCH",
	CASE = "CASE",
	NONE = "NONE",
	NONLOCAL = "NONLOCAL",
	NOT = "NOT",
	OR = "OR",
	PASS = "PASS",
	RAISE = "RAISE",
	RETURN = "RETURN",
	TRUE = "TRUE",
	TRY = "TRY",
	WHILE = "WHILE",
	WITH = "WITH",
	YIELD = "YIELD",

	// Operators
	PLUS = "PLUS", // +
	MINUS = "MINUS", // -
	STAR = "STAR", // *
	DOUBLESTAR = "DOUBLESTAR", // **
	SLASH = "SLASH", // /
	DOUBLESLASH = "DOUBLESLASH", // //
	PERCENT = "PERCENT", // %
	AT = "AT", // @
	VBAR = "VBAR", // |
	AMPER = "AMPER", // &
	CIRCUMFLEX = "CIRCUMFLEX", // ^
	TILDE = "TILDE", // ~
	LEFTSHIFT = "LEFTSHIFT", // <<
	RIGHTSHIFT = "RIGHTSHIFT", // >>

	// Delimiters
	LPAR = "LPAR", // (
	RPAR = "RPAR", // )
	LSQB = "LSQB", // [
	RSQB = "RSQB", // ]
	LBRACE = "LBRACE", // {
	RBRACE = "RBRACE", // }
	COMMA = "COMMA", // ,
	COLON = "COLON", // :
	DOT = "DOT", // .
	SEMI = "SEMI", // ;
	EQUAL = "EQUAL", // =
	RARROW = "RARROW", // ->

	// Comparison operators
	EQEQUAL = "EQEQUAL", // ==
	NOTEQUAL = "NOTEQUAL", // != or <>
	LESS = "LESS", // <
	GREATER = "GREATER", // >
	LESSEQUAL = "LESSEQUAL", // <=
	GREATEREQUAL = "GREATEREQUAL", // >=

	// Assignment operators
	PLUSEQUAL = "PLUSEQUAL", // +=
	MINEQUAL = "MINEQUAL", // -=
	STAREQUAL = "STAREQUAL", // *=
	SLASHEQUAL = "SLASHEQUAL", // /=
	PERCENTEQUAL = "PERCENTEQUAL", // %=
	AMPEREQUAL = "AMPEREQUAL", // &=
	VBAREQUAL = "VBAREQUAL", // |=
	CIRCUMFLEXEQUAL = "CIRCUMFLEXEQUAL", // ^=
	LEFTSHIFTEQUAL = "LEFTSHIFTEQUAL", // <<=
	RIGHTSHIFTEQUAL = "RIGHTSHIFTEQUAL", // >>=
	DOUBLESTAREQUAL = "DOUBLESTAREQUAL", // **=
	DOUBLESLASHEQUAL = "DOUBLESLASHEQUAL", // //=
	ATEQUAL = "ATEQUAL", // @=
	COLONEQUAL = "COLONEQUAL", // :=

	// Special tokens
	NEWLINE = "NEWLINE",
	INDENT = "INDENT",
	DEDENT = "DEDENT",
	COMMENT = "COMMENT",
	EOF = "EOF",
	ELLIPSIS = "ELLIPSIS", // ...

	// String formatting
	FSTRING_START = "FSTRING_START",
	FSTRING_MIDDLE = "FSTRING_MIDDLE",
	FSTRING_END = "FSTRING_END",
}

/**
 * A single lexical token produced by {@link Lexer.tokenize}.
 *
 * Line numbers are 1-based and column offsets are 0-based, matching
 * CPython's `ast` module conventions so positions can be attached directly
 * to AST nodes by the parser.
 */
export interface Token {
	/** The token's category. */
	type: TokenType;
	/** The raw source text of the token (e.g. `"def"`, `"+="`, or a string literal including its quotes/prefix). */
	value: string;
	/** 1-based line number where the token starts. */
	lineno: number;
	/** 0-based column offset where the token starts. */
	col_offset: number;
	/** 1-based line number where the token ends. */
	end_lineno: number;
	/** 0-based column offset where the token ends. */
	end_col_offset: number;
}

/**
 * A mutable cursor into the source string, tracked as the lexer advances.
 *
 * `line`/`column` are used to stamp token positions, while `index` is the
 * absolute offset used for all character lookups.
 */
export interface Position {
	/** 1-based line number. */
	line: number;
	/** 0-based column number within the current line. */
	column: number;
	/** 0-based absolute character offset into the source string. */
	index: number;
}

/** Maps Python reserved words to their {@link TokenType}. Any identifier not present here is lexed as {@link TokenType.NAME}. */
const KEYWORDS = new Map<string, TokenType>([
	["and", TokenType.AND],
	["as", TokenType.AS],
	["assert", TokenType.ASSERT],
	["async", TokenType.ASYNC],
	["await", TokenType.AWAIT],
	["break", TokenType.BREAK],
	["class", TokenType.CLASS],
	["continue", TokenType.CONTINUE],
	["def", TokenType.DEF],
	["del", TokenType.DEL],
	["elif", TokenType.ELIF],
	["else", TokenType.ELSE],
	["except", TokenType.EXCEPT],
	["False", TokenType.FALSE],
	["finally", TokenType.FINALLY],
	["for", TokenType.FOR],
	["from", TokenType.FROM],
	["global", TokenType.GLOBAL],
	["if", TokenType.IF],
	["import", TokenType.IMPORT],
	["in", TokenType.IN],
	["is", TokenType.IS],
	["lambda", TokenType.LAMBDA],
	["None", TokenType.NONE],
	["nonlocal", TokenType.NONLOCAL],
	["not", TokenType.NOT],
	["or", TokenType.OR],
	["pass", TokenType.PASS],
	["raise", TokenType.RAISE],
	["return", TokenType.RETURN],
	["True", TokenType.TRUE],
	["try", TokenType.TRY],
	["while", TokenType.WHILE],
	["with", TokenType.WITH],
	["yield", TokenType.YIELD],
]);

/** Valid case-folded Python string literal prefixes. */
const STRING_PREFIXES = new Set([
	"f",
	"r",
	"b",
	"u",
	"t",
	"fr",
	"rf",
	"br",
	"rb",
	"tr",
	"rt",
]);

/** Precompiled Unicode identifier start matcher (used only for non-ASCII code points). */
const ID_START_RE = /^\p{ID_Start}$/u;

/** Precompiled Unicode identifier continuation matcher (used only for non-ASCII code points). */
const ID_CONTINUE_RE = /^\p{ID_Continue}$/u;

/**
 * Returns the number of bytes `codePoint` takes when encoded as UTF-8,
 * matching CPython's `col_offset`/`end_col_offset`, which count UTF-8 bytes
 * rather than UTF-16 code units or Unicode codepoints. Every non-ASCII
 * character (accented letters, em dashes, CJK text, emoji, ...) needs this:
 * counting JS string length directly under-counts them relative to CPython.
 * @param codePoint A full Unicode codepoint (not a lone UTF-16 surrogate).
 * @returns `1`, `2`, `3`, or `4` — the codepoint's UTF-8 byte length.
 */
export function utf8Length(codePoint: number): number {
	if (codePoint < 0x80) return 1;
	if (codePoint < 0x800) return 2;
	if (codePoint < 0x10000) return 3;
	return 4;
}

/**
 * Returns the UTF-8 byte length of the character at `text[index]`,
 * transparently combining a UTF-16 surrogate pair (e.g. most emoji) into
 * its single 4-byte codepoint. `index` should point at the start of a
 * character, not the low half of a pair.
 * @param text The string to read from.
 * @param index Index of the character (or high surrogate) to measure.
 * @returns The character's UTF-8 byte length.
 */
export function utf8LengthAt(text: string, index: number): number {
	const code = text.charCodeAt(index);
	if (code < 0x80) return 1;
	if (code >= 0xd800 && code <= 0xdbff) {
		const low = text.charCodeAt(index + 1);
		if (low >= 0xdc00 && low <= 0xdfff) {
			return 4;
		}
	}
	return utf8Length(code);
}

/** Returns whether an ASCII character code is a decimal digit (`0`-`9`). */
function isDigitCode(code: number): boolean {
	return code >= 48 && code <= 57;
}

/** Returns whether an ASCII character code is a hexadecimal digit (`0`-`9`, `a`-`f`, `A`-`F`). */
function isHexDigitCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 97 && code <= 102) ||
		(code >= 65 && code <= 70)
	);
}

/**
 * Tokenizes Python source code into a flat array of {@link Token}s.
 *
 * Handles Python's significant-whitespace grammar (emitting synthetic
 * `INDENT`/`DEDENT`/`NEWLINE` tokens), string literals (plain, prefixed,
 * triple-quoted, and f-strings), numeric literals (decimal, hex, octal,
 * binary, float, scientific notation, complex), comments, line
 * continuations (`\` followed by a newline), and all Python operators and
 * delimiters.
 */
export class Lexer {
	private source: string;
	private position: Position;
	private tokens: Token[] = [];
	/** Stack of indentation widths (in columns) for currently-open blocks; always starts at `[0]` for the top level. */
	private indentStack: number[] = [0];
	/** Whether the lexer is positioned at the start of a logical line and still needs to process leading indentation. */
	private atLineStart = true;
	/** Nesting depth of `(`/`)`; while > 0, newlines and indentation are not significant (implicit line joining). */
	private parenLevel = 0;
	/** Nesting depth of `[`/`]`; while > 0, newlines and indentation are not significant (implicit line joining). */
	private bracketLevel = 0;
	/** Nesting depth of `{`/`}`; while > 0, newlines and indentation are not significant (implicit line joining). */
	private braceLevel = 0;
	/** Whether the whole source behaves as if inside brackets (see the constructor's `options`). */
	private implicitLineJoining: boolean;
	/** Whether `#` comments should be emitted as `COMMENT` tokens (`true`) or skipped (`false`). */
	private includeComments: boolean;

	/**
	 * @param source - The full Python source text to tokenize. Line endings
	 * are normalized to `\n` first (CPython's universal-newline handling —
	 * `\r\n` and lone `\r` both become `\n`, including inside string
	 * literals), so indentation tracking isn't thrown off by `\r` and
	 * `lineno`/`col_offset` land where CPython puts them regardless of the
	 * source file's original line-ending style.
	 * @param options - Optional lexer behavior flags:
	 *   - `implicitLineJoining`: makes the whole source behave as if it were
	 *     inside brackets, so newlines and indentation are never significant
	 *     (used for f-string/t-string replacement fields).
	 *   - `comments`: whether to emit `COMMENT` tokens (defaults to `true`).
	 *     Setting `false` skips comment token allocation while preserving
	 *     exact line/column tracking for all subsequent tokens.
	 */
	constructor(
		source: string,
		options: { implicitLineJoining?: boolean; comments?: boolean } = {},
	) {
		this.source = source.includes("\r")
			? source.replace(/\r\n?/g, "\n")
			: source;
		this.position = { line: 1, column: 0, index: 0 };
		this.implicitLineJoining = options.implicitLineJoining ?? false;
		this.includeComments = options.comments ?? true;
	}

	/** Whether newlines and indentation are currently insignificant (implicit line joining). */
	private insideBrackets(): boolean {
		return (
			this.implicitLineJoining ||
			this.parenLevel > 0 ||
			this.bracketLevel > 0 ||
			this.braceLevel > 0
		);
	}

	/**
	 * Tokenizes the source text passed to the constructor.
	 *
	 * Resets all internal lexer state first, so the same {@link Lexer}
	 * instance can be safely re-tokenized by calling this method again.
	 * Emits any trailing `DEDENT` tokens needed to close open indentation
	 * levels, followed by a final `EOF` token.
	 *
	 * @returns The complete list of tokens, terminated by an `EOF` token.
	 * @throws {Error} If the source contains invalid indentation, an
	 *   unterminated string/f-string literal, or an unexpected character.
	 */
	tokenize(): Token[] {
		this.tokens = [];
		this.position = { line: 1, column: 0, index: 0 };
		this.indentStack = [0];
		this.atLineStart = true;
		this.parenLevel = 0;
		this.bracketLevel = 0;
		this.braceLevel = 0;

		const source = this.source;
		const len = source.length;

		while (this.position.index < len) {
			if (this.atLineStart) {
				if (source.charCodeAt(this.position.index) === 10) {
					this.scanNewline();
					continue;
				}
				this.scanIndentation();
				this.atLineStart = false;
				if (this.position.index >= len) {
					break;
				}
			}

			// Skip inline whitespace runs (spaces, tabs, form feeds) in one pass.
			let i = this.position.index;
			while (i < len) {
				const ws = source.charCodeAt(i);
				if (ws !== 32 && ws !== 9 && ws !== 12) break;
				i++;
			}
			if (i > this.position.index) {
				this.position.column += i - this.position.index;
				this.position.index = i;
				if (i >= len) {
					break;
				}
			}

			this.scanToken();
		}

		// CPython's tokenizer treats the last logical line as terminated
		// even when the source doesn't end with an actual `\n` (`"def
		// f():\n    return"` — no trailing newline — is valid). Without a
		// real `\n` character, `scanNewline` never runs, so nothing emits
		// the `NEWLINE` a small_stmt like `return` normally ends on; the
		// parser would otherwise see it run straight into `DEDENT`/`EOF`
		// and, for a statement that can optionally be followed by a value
		// (`return`, `yield`, ...), misread whatever comes next as that
		// value. Synthesize the missing token here, mirroring CPython.
		const lastToken = this.tokens[this.tokens.length - 1];
		if (lastToken && lastToken.type !== TokenType.NEWLINE) {
			this.addToken(TokenType.NEWLINE, "\n");
		}

		// Add final dedents
		while (this.indentStack.length > 1) {
			this.indentStack.pop();
			this.addToken(TokenType.DEDENT, "");
		}

		this.addToken(TokenType.EOF, "");
		return this.tokens;
	}

	/**
	 * Scans and emits one token starting at the current non-whitespace
	 * position (with line-start indentation already handled).
	 */
	private scanToken(): void {
		const source = this.source;
		const i = this.position.index;
		const code = source.charCodeAt(i);

		if (code === 10) {
			this.scanNewline();
			return;
		}

		// Comments
		if (code === 35) {
			this.scanComment();
			return;
		}

		// String literals
		if (code === 34 || code === 39) {
			this.scanQuotedString(i, this.position.line, this.position.column, true);
			return;
		}

		// Numbers
		if (isDigitCode(code)) {
			this.scanNumber();
			return;
		}

		// Identifiers, keywords, and prefixed string literals.
		// Fast-path ASCII [a-zA-Z_] before consulting the Unicode ID_Start regex.
		if (
			(code >= 97 && code <= 122) ||
			(code >= 65 && code <= 90) ||
			code === 95 ||
			(code >= 128 && this.isUnicodeIdStart(i))
		) {
			// Check for a bare `f"..."` or `t"..."` (single-letter prefix
			// immediately followed by a quote); multi-character prefix
			// combos (`rf`, `tr`, etc.) fall through to scanIdentifier.
			const lowerCode = code | 32;
			if (lowerCode === 102 || lowerCode === 116) {
				const nextCode = source.charCodeAt(i + 1);
				if (nextCode === 34 || nextCode === 39) {
					this.scanInterpolatedStringLiteral(source[i]);
					return;
				}
			}
			this.scanIdentifier();
			return;
		}

		this.scanOperator(code);
	}

	/**
	 * Consumes a `\n` and emits a `NEWLINE` token, unless the lexer is
	 * currently inside parentheses, brackets, or braces (implicit line
	 * joining), in which case the newline is consumed silently. Marks the
	 * lexer as being at the start of a new line so indentation is rescanned.
	 */
	private scanNewline(): void {
		const startLine = this.position.line;
		const startCol = this.position.column;
		this.position.index++;
		this.position.line++;
		this.position.column = 0;

		if (!this.insideBrackets()) {
			this.addTokenAt(TokenType.NEWLINE, "\n", startLine, startCol);
		}

		this.atLineStart = true;
	}

	/**
	 * Measures the leading whitespace of a logical line and updates
	 * {@link indentStack}, emitting `INDENT`/`DEDENT` tokens as needed.
	 *
	 * Blank lines and comment-only lines are skipped entirely (they don't
	 * affect indentation), and indentation is not tracked while inside an
	 * open `()`/`[]`/`{}` (continuation lines can be indented arbitrarily).
	 * Tabs are counted as 8 columns each, matching CPython's tokenizer.
	 *
	 * @throws {Error} If a dedent's width doesn't match any level still on
	 *   the indent stack (inconsistent indentation).
	 */
	private scanIndentation(): void {
		const source = this.source;
		const len = source.length;
		let i = this.position.index;
		let line = this.position.line;
		let col = this.position.column;
		let indent = 0;
		// Mirrors CPython's tokenizer: indentation can't be split across
		// physical lines, so the column of the first line-start `\`
		// continuation decides the level — unless that column is 0, in which
		// case counting carries on into the continued line.
		let continuationIndent = 0;

		while (i < len) {
			const code = source.charCodeAt(i);
			if (code === 32) {
				indent++;
				col++;
				i++;
			} else if (code === 9) {
				indent += 8; // Tab counts as 8 spaces
				col++;
				i++;
			} else if (code === 12) {
				// A form feed resets the column count, as in CPython.
				indent = 0;
				col++;
				i++;
			} else if (code === 92 && source.charCodeAt(i + 1) === 10) {
				continuationIndent ||= indent;
				i += 2;
				line++;
				col = 0;
			} else {
				break;
			}
		}

		this.position.index = i;
		this.position.line = line;
		this.position.column = col;
		indent = continuationIndent || indent;

		// Skip empty lines and comment-only lines
		if (i >= len) {
			return;
		}
		const nextCode = source.charCodeAt(i);
		if (nextCode === 10 || nextCode === 35) {
			return;
		}

		// Skip indentation tracking when inside parentheses, brackets, or braces
		if (this.insideBrackets()) {
			return;
		}

		const currentIndent = this.indentStack[this.indentStack.length - 1];

		if (indent > currentIndent) {
			this.indentStack.push(indent);
			this.addToken(TokenType.INDENT, "");
		} else if (indent < currentIndent) {
			while (
				this.indentStack.length > 1 &&
				this.indentStack[this.indentStack.length - 1] > indent
			) {
				this.indentStack.pop();
				this.addToken(TokenType.DEDENT, "");
			}

			if (this.indentStack[this.indentStack.length - 1] !== indent) {
				throw new Error(`Indentation error at line ${this.position.line}`);
			}
		}
	}

	/**
	 * Consumes a `#` comment through the end of the current line (exclusive
	 * of the trailing newline) and emits a `COMMENT` token when
	 * {@link includeComments} is enabled.
	 */
	private scanComment(): void {
		const startIndex = this.position.index;
		const startLine = this.position.line;
		const startCol = this.position.column;
		const nlIndex = this.source.indexOf("\n", startIndex + 1);
		const endIndex = nlIndex === -1 ? this.source.length : nlIndex;

		this.advanceTo(endIndex);

		if (this.includeComments) {
			this.addTokenAt(
				TokenType.COMMENT,
				this.source.slice(startIndex, endIndex),
				startLine,
				startCol,
			);
		}
	}

	/**
	 * Scans a single- or triple-quoted non-interpolated string literal
	 * starting at its opening quote, emitting a single `STRING` token sliced
	 * from `startIndex` (which precedes any prefix such as `r`/`b`/`u`).
	 *
	 * @param startIndex - Source index where the literal (including prefix) begins.
	 * @param startLine - 1-based line where the literal begins.
	 * @param startCol - 0-based UTF-8 column where the literal begins.
	 * @param throwOnEof - Whether reaching end of source without a closing
	 *   quote throws (`true` for plain strings; `false` for prefixed strings,
	 *   preserving existing lexer behavior).
	 * @throws {Error} If a single-quoted string contains a raw newline, or
	 *   if `throwOnEof` is `true` and the string is unterminated at EOF.
	 */
	private scanQuotedString(
		startIndex: number,
		startLine: number,
		startCol: number,
		throwOnEof: boolean,
	): void {
		const source = this.source;
		const len = source.length;
		let i = this.position.index;
		let line = this.position.line;
		let col = this.position.column;

		const quoteCode = source.charCodeAt(i);
		const isTripleQuote =
			source.charCodeAt(i + 1) === quoteCode &&
			source.charCodeAt(i + 2) === quoteCode;
		const openLen = isTripleQuote ? 3 : 1;
		i += openLen;
		col += openLen;

		let stringClosed = false;

		while (i < len) {
			const code = source.charCodeAt(i);

			if (code < 0x80) {
				if (code === 92) {
					// Backslash escape: skip '\' and any ASCII char right after it
					// (non-ASCII chars cannot close a string or be '\n'/'\\', so
					// letting the next iteration handle them preserves exact UTF-8
					// byte offsets without duplicating surrogate logic).
					i++;
					col++;
					if (i < len) {
						const escaped = source.charCodeAt(i);
						if (escaped === 10) {
							line++;
							col = 0;
							i++;
						} else if (escaped < 0x80) {
							col++;
							i++;
						}
					}
					continue;
				}

				if (code === quoteCode) {
					if (isTripleQuote) {
						if (
							source.charCodeAt(i + 1) === quoteCode &&
							source.charCodeAt(i + 2) === quoteCode
						) {
							i += 3;
							col += 3;
							stringClosed = true;
							break;
						}
					} else {
						i++;
						col++;
						stringClosed = true;
						break;
					}
				} else if (code === 10) {
					if (!isTripleQuote) {
						this.position.index = i;
						this.position.line = line;
						this.position.column = col;
						throw new Error(`Unterminated string literal at line ${line}`);
					}
					line++;
					col = 0;
					i++;
					continue;
				}

				i++;
				col++;
			} else {
				const bytes = utf8LengthAt(source, i);
				col += bytes;
				i += bytes === 4 ? 2 : 1;
			}
		}

		this.position.index = i;
		this.position.line = line;
		this.position.column = col;

		if (throwOnEof && !stringClosed) {
			if (isTripleQuote) {
				throw new Error(
					`Unterminated triple-quoted string literal at line ${startLine}`,
				);
			}
			throw new Error(`Unterminated string literal at line ${startLine}`);
		}

		this.addTokenAt(
			TokenType.STRING,
			source.slice(startIndex, i),
			startLine,
			startCol,
		);
	}

	/**
	 * Scans an f-string or t-string literal (`f"..."`, `t'''...'''`, etc.)
	 * starting at the leading prefix letter. The whole literal — including
	 * its prefix, quotes, and any `{expr}` replacement/interpolation fields
	 * — is captured as a single `STRING` token's value; nested expressions
	 * are not tokenized separately.
	 *
	 * @param prefixChar The single prefix letter already identified (`f`/`F`
	 *   for f-strings, `t`/`T` for t-strings/PEP 750 template strings).
	 * @throws {Error} If the literal is unterminated.
	 */
	private scanInterpolatedStringLiteral(prefixChar: string): void {
		const startIndex = this.position.index;
		const startLine = this.position.line;
		const startCol = this.position.column;
		this.position.index++;
		this.position.column++;
		this.scanInterpolatedRest(prefixChar, startIndex, startLine, startCol);
	}

	/**
	 * Scans the rest of an f-string/t-string literal once its prefix has
	 * been consumed and the current character is its opening quote, emitting
	 * the whole literal as one `STRING` token. Where the literal ends is
	 * decided by {@link scanInterpolatedBody}, which understands nested
	 * strings, comments, and format specs inside replacement fields (PEP 701).
	 *
	 * @param prefix The literal's prefix letters (e.g. `"f"`, `"rT"`).
	 * @param startIndex Source index where the prefix began.
	 * @param startLine 1-based line where the prefix began.
	 * @param startCol 0-based UTF-8 column where the prefix began.
	 * @throws {Error} If the literal is unterminated (end of source, a raw
	 *   newline in a single-quoted literal's text, or an unclosed field).
	 */
	private scanInterpolatedRest(
		prefix: string,
		startIndex: number,
		startLine: number,
		startCol: number,
	): void {
		const ctx = quoteContextAt(this.source, this.position.index, prefix);
		const literalKind = /t/i.test(prefix) ? "t-string" : "f-string";
		const end = scanInterpolatedBody(
			this.source,
			this.position.index + (ctx.triple ? 3 : 1),
			ctx,
		);
		if (end === -1) {
			const tripleQuoted = ctx.triple ? "triple-quoted " : "";
			throw new Error(
				`Unterminated ${tripleQuoted}${literalKind} literal at line ${startLine}`,
			);
		}
		this.advanceTo(end);
		this.addTokenAt(
			TokenType.STRING,
			this.source.slice(startIndex, end),
			startLine,
			startCol,
		);
	}

	/**
	 * Scans a numeric literal starting at the current position, producing a
	 * single `NUMBER` token.
	 *
	 * Handles hex (`0x`), octal (`0o`), and binary (`0b`) integers; plain
	 * decimal integers; floats with a fractional part; scientific notation
	 * (`e`/`E` with an optional sign); and the trailing `j`/`J` suffix for
	 * complex number literals. Underscores used as digit-group separators
	 * (e.g. `1_000_000`) are recognized and stripped from the emitted value,
	 * matching Python's numeric literal grammar.
	 */
	private scanNumber(): void {
		const source = this.source;
		const len = source.length;
		const startIndex = this.position.index;
		const startLine = this.position.line;
		const startCol = this.position.column;
		let i = startIndex;
		let hasUnderscore = false;

		// Handle hex (0x), octal (0o), and binary (0b) integer literals
		if (source.charCodeAt(i) === 48 && i + 1 < len) {
			const baseCode = source.charCodeAt(i + 1) | 32;
			if (baseCode === 120 || baseCode === 111 || baseCode === 98) {
				i += 2;
				while (i < len) {
					const c = source.charCodeAt(i);
					if (
						(baseCode === 120 && isHexDigitCode(c)) ||
						(baseCode === 111 && c >= 48 && c <= 55) ||
						(baseCode === 98 && (c === 48 || c === 49))
					) {
						i++;
					} else if (c === 95) {
						hasUnderscore = true;
						i++;
					} else {
						break;
					}
				}
				this.position.index = i;
				this.position.column = startCol + (i - startIndex);
				const raw = source.slice(startIndex, i);
				this.addTokenAt(
					TokenType.NUMBER,
					hasUnderscore ? raw.replace(/_/g, "") : raw,
					startLine,
					startCol,
				);
				return;
			}
		}

		// Regular decimal integer part
		while (i < len) {
			const c = source.charCodeAt(i);
			if (isDigitCode(c)) {
				i++;
			} else if (c === 95) {
				hasUnderscore = true;
				i++;
			} else {
				break;
			}
		}

		// Handle decimal point. A digit before the dot means the dot always
		// starts a fractional part, even with no digits after it (e.g. `5.`);
		// a digit is only required after the dot when there were no digits
		// before it (handled by the leading-dot dispatch in `scanOperator`).
		if (
			source.charCodeAt(i) === 46 &&
			(i > startIndex || isDigitCode(source.charCodeAt(i + 1)))
		) {
			i++;
			while (i < len) {
				const c = source.charCodeAt(i);
				if (isDigitCode(c)) {
					i++;
				} else if (c === 95) {
					hasUnderscore = true;
					i++;
				} else {
					break;
				}
			}
		}

		// Leave an adjacent "else" intact (e.g. 1 if 0else 2).
		if ((source.charCodeAt(i) | 32) === 101) {
			const next = source.charCodeAt(i + 1);
			if (isDigitCode(next) || next === 43 || next === 45) {
				i++;
				if (next === 43 || next === 45) {
					i++;
				}
				while (i < len) {
					const c = source.charCodeAt(i);
					if (isDigitCode(c)) {
						i++;
					} else if (c === 95) {
						hasUnderscore = true;
						i++;
					} else {
						break;
					}
				}
			}
		}

		// Handle complex number suffix (`j`/`J`)
		if ((source.charCodeAt(i) | 32) === 106) {
			i++;
		}

		this.position.index = i;
		this.position.column = startCol + (i - startIndex);
		const raw = source.slice(startIndex, i);
		this.addTokenAt(
			TokenType.NUMBER,
			hasUnderscore ? raw.replace(/_/g, "") : raw,
			startLine,
			startCol,
		);
	}

	/**
	 * Scans an identifier or keyword starting at the current position.
	 *
	 * If the scanned word is a recognized string prefix (`r`, `b`, `u`,
	 * `fr`, `rf`, `br`, `rb`, `tr`, `rt` — case-insensitive) immediately
	 * followed by a quote character, delegates to {@link scanPrefixedString}
	 * instead of emitting a `NAME`/keyword token, since it's actually the
	 * prefix of a string literal. Otherwise emits the matching keyword token
	 * type from {@link KEYWORDS}, or `NAME` if the word isn't a keyword.
	 */
	private scanIdentifier(): void {
		const source = this.source;
		const len = source.length;
		const startIndex = this.position.index;
		const startLine = this.position.line;
		const startCol = this.position.column;
		let i = startIndex;
		let col = startCol;
		let hasNonAscii = false;

		while (i < len) {
			const code = source.charCodeAt(i);
			if (code < 0x80) {
				if (
					(code >= 97 && code <= 122) ||
					(code >= 65 && code <= 90) ||
					(code >= 48 && code <= 57) ||
					code === 95
				) {
					i++;
					col++;
					continue;
				}
				break;
			}
			const cp = source.codePointAt(i) as number;
			if (!ID_CONTINUE_RE.test(String.fromCodePoint(cp))) {
				break;
			}
			hasNonAscii = true;
			col += utf8Length(cp);
			i += cp > 0xffff ? 2 : 1;
		}

		this.position.index = i;
		this.position.column = col;
		const raw = source.slice(startIndex, i);

		// Check if this is a string prefix (r, b, u, fr, rf, br, rb, tr, rt)
		if (raw.length <= 2) {
			const nextCode = source.charCodeAt(i);
			if (
				(nextCode === 34 || nextCode === 39) &&
				STRING_PREFIXES.has(raw.toLowerCase())
			) {
				this.scanPrefixedString(raw, startIndex, startLine, startCol);
				return;
			}
		}

		// CPython matches keywords against the raw spelling, then NFKC-
		// normalizes identifiers (PEP 3131), so `ｗｉｄｔｈ` names `width`.
		// Pure ASCII identifiers are already NFKC-normalized.
		const tokenType = KEYWORDS.get(raw) ?? TokenType.NAME;
		this.addTokenAt(
			tokenType,
			tokenType === TokenType.NAME && hasNonAscii ? raw.normalize("NFKC") : raw,
			startLine,
			startCol,
		);
	}

	/**
	 * Scans a prefixed string literal (e.g. `r"..."`, `rb'''...'''`,
	 * `tr"..."`) whose prefix and opening quote have already been identified
	 * by {@link scanIdentifier}.
	 *
	 * @param prefix - The string prefix text already consumed (e.g. `"rb"`).
	 * @param startIndex - Source index where the prefix began.
	 * @param startLine - 1-based line where the prefix began.
	 * @param startCol - 0-based UTF-8 column where the prefix began.
	 * @throws {Error} If a single-quoted prefixed string contains a raw
	 *   newline, or an interpolated prefixed string is unterminated.
	 */
	private scanPrefixedString(
		prefix: string,
		startIndex: number,
		startLine: number,
		startCol: number,
	): void {
		if (/[ft]/i.test(prefix)) {
			this.scanInterpolatedRest(prefix, startIndex, startLine, startCol);
			return;
		}
		this.scanQuotedString(startIndex, startLine, startCol, false);
	}

	/**
	 * Dispatches a 1-, 2-, or 3-character operator/delimiter (as well as
	 * leading-dot floats like `.5` and `\` line continuations) by its first
	 * character code without allocating temporary lookahead slices.
	 *
	 * @param code - UTF-16 code unit at the current position.
	 * @throws {Error} If `code` is an unrecognized character or a `\` not
	 *   followed by `\n`.
	 */
	private scanOperator(code: number): void {
		const source = this.source;
		const i = this.position.index;
		const startLine = this.position.line;
		const startCol = this.position.column;
		const next = source.charCodeAt(i + 1);

		let type: TokenType;
		let value: string;
		let width = 1;

		switch (code) {
			case 40: // (
				this.parenLevel++;
				type = TokenType.LPAR;
				value = "(";
				break;
			case 41: // )
				this.parenLevel--;
				type = TokenType.RPAR;
				value = ")";
				break;
			case 91: // [
				this.bracketLevel++;
				type = TokenType.LSQB;
				value = "[";
				break;
			case 93: // ]
				this.bracketLevel--;
				type = TokenType.RSQB;
				value = "]";
				break;
			case 123: // {
				this.braceLevel++;
				type = TokenType.LBRACE;
				value = "{";
				break;
			case 125: // }
				this.braceLevel--;
				type = TokenType.RBRACE;
				value = "}";
				break;
			case 44: // ,
				type = TokenType.COMMA;
				value = ",";
				break;
			case 59: // ;
				type = TokenType.SEMI;
				value = ";";
				break;
			case 126: // ~
				type = TokenType.TILDE;
				value = "~";
				break;
			case 58: // : or :=
				if (next === 61) {
					type = TokenType.COLONEQUAL;
					value = ":=";
					width = 2;
				} else {
					type = TokenType.COLON;
					value = ":";
				}
				break;
			case 61: // = or ==
				if (next === 61) {
					type = TokenType.EQEQUAL;
					value = "==";
					width = 2;
				} else {
					type = TokenType.EQUAL;
					value = "=";
				}
				break;
			case 46: // . or ... or .5
				if (isDigitCode(next)) {
					this.scanNumber();
					return;
				}
				if (next === 46 && source.charCodeAt(i + 2) === 46) {
					type = TokenType.ELLIPSIS;
					value = "...";
					width = 3;
				} else {
					type = TokenType.DOT;
					value = ".";
				}
				break;
			case 43: // + or +=
				if (next === 61) {
					type = TokenType.PLUSEQUAL;
					value = "+=";
					width = 2;
				} else {
					type = TokenType.PLUS;
					value = "+";
				}
				break;
			case 45: // - or -= or ->
				if (next === 62) {
					type = TokenType.RARROW;
					value = "->";
					width = 2;
				} else if (next === 61) {
					type = TokenType.MINEQUAL;
					value = "-=";
					width = 2;
				} else {
					type = TokenType.MINUS;
					value = "-";
				}
				break;
			case 42: // * or *= or ** or **=
				if (next === 42) {
					if (source.charCodeAt(i + 2) === 61) {
						type = TokenType.DOUBLESTAREQUAL;
						value = "**=";
						width = 3;
					} else {
						type = TokenType.DOUBLESTAR;
						value = "**";
						width = 2;
					}
				} else if (next === 61) {
					type = TokenType.STAREQUAL;
					value = "*=";
					width = 2;
				} else {
					type = TokenType.STAR;
					value = "*";
				}
				break;
			case 47: // / or /= or // or //=
				if (next === 47) {
					if (source.charCodeAt(i + 2) === 61) {
						type = TokenType.DOUBLESLASHEQUAL;
						value = "//=";
						width = 3;
					} else {
						type = TokenType.DOUBLESLASH;
						value = "//";
						width = 2;
					}
				} else if (next === 61) {
					type = TokenType.SLASHEQUAL;
					value = "/=";
					width = 2;
				} else {
					type = TokenType.SLASH;
					value = "/";
				}
				break;
			case 37: // % or %=
				if (next === 61) {
					type = TokenType.PERCENTEQUAL;
					value = "%=";
					width = 2;
				} else {
					type = TokenType.PERCENT;
					value = "%";
				}
				break;
			case 64: // @ or @=
				if (next === 61) {
					type = TokenType.ATEQUAL;
					value = "@=";
					width = 2;
				} else {
					type = TokenType.AT;
					value = "@";
				}
				break;
			case 124: // | or |=
				if (next === 61) {
					type = TokenType.VBAREQUAL;
					value = "|=";
					width = 2;
				} else {
					type = TokenType.VBAR;
					value = "|";
				}
				break;
			case 38: // & or &=
				if (next === 61) {
					type = TokenType.AMPEREQUAL;
					value = "&=";
					width = 2;
				} else {
					type = TokenType.AMPER;
					value = "&";
				}
				break;
			case 94: // ^ or ^=
				if (next === 61) {
					type = TokenType.CIRCUMFLEXEQUAL;
					value = "^=";
					width = 2;
				} else {
					type = TokenType.CIRCUMFLEX;
					value = "^";
				}
				break;
			case 60: // < or <= or <> or << or <<=
				if (next === 60) {
					if (source.charCodeAt(i + 2) === 61) {
						type = TokenType.LEFTSHIFTEQUAL;
						value = "<<=";
						width = 3;
					} else {
						type = TokenType.LEFTSHIFT;
						value = "<<";
						width = 2;
					}
				} else if (next === 61) {
					type = TokenType.LESSEQUAL;
					value = "<=";
					width = 2;
				} else if (next === 62) {
					type = TokenType.NOTEQUAL;
					value = "<>";
					width = 2;
				} else {
					type = TokenType.LESS;
					value = "<";
				}
				break;
			case 62: // > or >= or >> or >>=
				if (next === 62) {
					if (source.charCodeAt(i + 2) === 61) {
						type = TokenType.RIGHTSHIFTEQUAL;
						value = ">>=";
						width = 3;
					} else {
						type = TokenType.RIGHTSHIFT;
						value = ">>";
						width = 2;
					}
				} else if (next === 61) {
					type = TokenType.GREATEREQUAL;
					value = ">=";
					width = 2;
				} else {
					type = TokenType.GREATER;
					value = ">";
				}
				break;
			case 33: // !=
				if (next === 61) {
					type = TokenType.NOTEQUAL;
					value = "!=";
					width = 2;
					break;
				}
				throw new Error(
					`Unexpected character '${source[i]}' at line ${startLine}, column ${startCol}`,
				);
			case 92: // \ line continuation
				if (next === 10) {
					this.position.index = i + 2;
					this.position.line = startLine + 1;
					this.position.column = 0;
					return;
				}
				throw new Error(
					`Unexpected character '${source[i]}' at line ${startLine}, column ${startCol}`,
				);
			default:
				throw new Error(
					`Unexpected character '${source[i]}' at line ${startLine}, column ${startCol}`,
				);
		}

		this.position.index = i + width;
		this.position.column = startCol + width;
		this.addTokenAt(type, value, startLine, startCol);
	}

	/**
	 * Advances {@link position} from its current index up to `endIndex`,
	 * maintaining exact line numbers and UTF-8 byte column offsets (with an
	 * ASCII fast path).
	 */
	private advanceTo(endIndex: number): void {
		const source = this.source;
		let i = this.position.index;
		let line = this.position.line;
		let col = this.position.column;

		while (i < endIndex) {
			const code = source.charCodeAt(i);
			if (code < 0x80) {
				if (code === 10) {
					line++;
					col = 0;
				} else {
					col++;
				}
				i++;
			} else {
				const bytes = utf8LengthAt(source, i);
				col += bytes;
				i += bytes === 4 ? 2 : 1;
			}
		}

		this.position.index = i;
		this.position.line = line;
		this.position.column = col;
	}

	/**
	 * Checks whether the non-ASCII code point at `index` satisfies Unicode
	 * `ID_Start` (PEP 3131). Only called when `charCodeAt(index) >= 128`.
	 */
	private isUnicodeIdStart(index: number): boolean {
		const cp = this.source.codePointAt(index) as number;
		return ID_START_RE.test(String.fromCodePoint(cp));
	}

	/**
	 * Appends a zero-width token (e.g. `INDENT`/`DEDENT`/`EOF`) whose start
	 * position is the lexer's current position.
	 *
	 * @param type - The token's type.
	 * @param value - The token's raw text (typically `""` for structural
	 *   tokens).
	 */
	private addToken(type: TokenType, value: string): void {
		this.addTokenAt(type, value, this.position.line, this.position.column);
	}

	/**
	 * Appends a token to the output list, using `(startLine, startCol)` as the
	 * token's start position and the lexer's current position as its end
	 * position.
	 */
	private addTokenAt(
		type: TokenType,
		value: string,
		startLine: number,
		startCol: number,
	): void {
		this.tokens.push({
			type,
			value,
			lineno: startLine,
			col_offset: startCol,
			end_lineno: this.position.line,
			end_col_offset: this.position.column,
		});
	}
}
