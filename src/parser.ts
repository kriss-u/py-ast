/**
 * Python Parser - Recursive Descent Parser for Python Source Code
 * Based on the Python ASDL grammar specification
 */

import { importsBarryAsFLUFL } from "./future.js";
import {
	type QuoteContext,
	quoteContextAt,
	scanField,
	stripComments,
} from "./interpolation.js";
import { Lexer, type Token, TokenType, utf8LengthAt } from "./lexer.js";
import type {
	Arg,
	Arguments,
	ASTNode,
	CmpOpNode,
	Comment,
	Comprehension,
	Constant,
	Del,
	ExceptHandler,
	ExprContextNode,
	ExprNode,
	FormattedValue,
	Interpolation,
	JoinedStr,
	Keyword,
	Load,
	Located,
	MatchCase,
	Module,
	OperatorNode,
	PatternNode,
	StmtNode,
	Store,
	TemplateStr,
	Try,
	TryStar,
	TypeParamNode,
	UnaryOpNode,
	WithItem,
} from "./types.js";
import { PyComplex } from "./types.js";

/**
 * A 1-based line / 0-based column source position, used internally while
 * computing f-string/t-string interpolation positions (see
 * {@link Parser.advancePosition}/{@link Parser.shiftToSourcePosition}).
 */
interface SourcePosition {
	lineno: number;
	col_offset: number;
}

/** Bounds within which an integer literal's value fits a JS `number` losslessly; see {@link Parser.parseNumber}. */
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** Compound-statement starter tokens that cannot follow a semicolon on the same line. */
const SEMICOLON_DISALLOWED_TOKENS = new Set<TokenType>([
	TokenType.IF,
	TokenType.WHILE,
	TokenType.FOR,
	TokenType.TRY,
	TokenType.WITH,
	TokenType.DEF,
	TokenType.CLASS,
	TokenType.ASYNC,
	TokenType.AT,
]);

/** Tokens that begin a compound statement rather than a small statement. */
const COMPOUND_START_TOKENS = new Set<TokenType>([
	TokenType.DEF,
	TokenType.CLASS,
	TokenType.IF,
	TokenType.WHILE,
	TokenType.FOR,
	TokenType.TRY,
	TokenType.WITH,
	TokenType.ASYNC,
]);

/** Augmented-assignment operator tokens. */
const AUG_ASSIGN_TOKENS = new Set<TokenType>([
	TokenType.PLUSEQUAL,
	TokenType.MINEQUAL,
	TokenType.STAREQUAL,
	TokenType.SLASHEQUAL,
	TokenType.PERCENTEQUAL,
	TokenType.AMPEREQUAL,
	TokenType.VBAREQUAL,
	TokenType.CIRCUMFLEXEQUAL,
	TokenType.LEFTSHIFTEQUAL,
	TokenType.RIGHTSHIFTEQUAL,
	TokenType.DOUBLESTAREQUAL,
	TokenType.DOUBLESLASHEQUAL,
	TokenType.ATEQUAL,
]);

/** Single-token comparison operators (excluding two-token `not in`). */
const COMPARISON_TOKENS = new Set<TokenType>([
	TokenType.LESS,
	TokenType.GREATER,
	TokenType.EQEQUAL,
	TokenType.GREATEREQUAL,
	TokenType.LESSEQUAL,
	TokenType.NOTEQUAL,
	TokenType.IN,
	TokenType.IS,
]);

/**
 * Returns the index of the opening quote (`"` or `'`) in a `STRING` token's
 * raw value, i.e. the length of its prefix (`0`, `1`, or `2`).
 */
function stringPrefixEnd(tokenValue: string): number {
	let i = 0;
	while (tokenValue.charCodeAt(i) !== 34 && tokenValue.charCodeAt(i) !== 39) {
		i++;
	}
	return i;
}

/**
 * Options controlling how {@link parse} lexes and parses Python source.
 */
export interface ParseOptions {
	/** Source filename to associate with parse errors and the resulting AST (informational only). */
	filename?: string;
	/** When true, comments are lexed and attached to the AST (as `Comment` nodes / `inlineComment`) instead of being discarded. */
	comments?: boolean;
	/** Target Python feature version; currently unused but reserved for future version-gated syntax. */
	feature_version?: number;
}

/**
 * One f-string/t-string replacement field's raw text (between its braces),
 * with the offsets within it of its top-level conversion `!` and
 * format-spec `:` (`-1` when absent), as located by {@link scanField}.
 */
interface FieldSegment {
	text: string;
	conversion: number;
	formatSpec: number;
}

/**
 * Error thrown for a Python syntax error encountered during parsing.
 * Extends `Error` with the source position of the offending token.
 */
export interface ParseError extends Error {
	/** 1-based line number of the token that triggered the error. */
	lineno: number;
	/** 0-based column offset of the token that triggered the error. */
	col_offset: number;
	/** End line number of the offending token, if known. */
	end_lineno?: number;
	/** End column offset of the offending token, if known. */
	end_col_offset?: number;
}

/**
 * Recursive-descent parser that turns a token stream (produced by {@link Lexer})
 * into a Python AST rooted at a {@link Module} node, mirroring the shape of
 * CPython's `ast` module as defined in the project's ASDL grammar.
 *
 * Each `parseX` method corresponds to one grammar production and consumes
 * exactly the tokens for that production, leaving the cursor positioned at
 * the first unconsumed token.
 */
export class Parser {
	private tokens: Token[];
	private current = 0;
	private barryAsFLUFL = false;
	private includeComments: boolean;
	private lastNonCommentTokenLine = 0; // Track the line of the last non-comment, non-newline token
	private pendingComments: Comment[] = []; // Temporary storage for comments during expression parsing
	/**
	 * Set by {@link parseSuite} when the just-parsed single-line suite
	 * (`if a: b = 1;`) ends with a trailing `;` — CPython extends the
	 * *enclosing compound statement's* end position past that `;` (unlike
	 * the last simple statement's own end, which excludes it). Reset at the
	 * top of every `parseSuite` call and consumed (read then cleared) by
	 * {@link lastStmtEnd}, so it only ever reflects the most recently parsed
	 * suite by the time a compound statement's own end position is computed.
	 */
	private trailingSemicolonSuiteEnd?: SourcePosition;

	/**
	 * Lexes `source` and prepares the parser to consume the resulting tokens.
	 * @param source Python source code to tokenize.
	 * @param options Parsing options; see {@link ParseOptions}.
	 * @throws Error (or a lexer-specific error) if `source` cannot be tokenized.
	 */
	constructor(source: string, options: ParseOptions = {}) {
		this.includeComments = options.comments ?? false;
		const lexer = new Lexer(source, { comments: this.includeComments });
		this.tokens = lexer.tokenize();
	}

	/**
	 * Parses the full token stream into a {@link Module} node (the `file_input` grammar rule).
	 * @returns The root `Module` AST node.
	 * @throws {ParseError} On any syntax error in the source.
	 */
	parse(): Module {
		this.current = 0;
		return this.parseFileInput();
	}

	// ==== Top level parser ====

	/**
	 * Parses a whole program (`file_input`): a sequence of top-level statements
	 * until EOF, threading standalone/inline comments through when
	 * `includeComments` is enabled.
	 * @returns The `Module` node containing the parsed statement list.
	 * @throws {ParseError} On any syntax error encountered while parsing statements.
	 */
	private parseFileInput(): Module {
		const body: StmtNode[] = [];

		// Skip leading newlines
		while (this.match(TokenType.NEWLINE)) {
			// Skip
		}

		while (!this.isAtEnd()) {
			if (this.match(TokenType.NEWLINE)) {
				continue;
			}

			// Comments collected during token peeking (via peek()) that precede
			// the next statement are always standalone here: an inline comment
			// (sharing a line with the previous statement) is always swept up
			// and drained by the previous iteration's post-statement handling
			// below before this point is reached.
			if (this.includeComments && this.pendingComments.length > 0) {
				body.push(...this.pendingComments);
				this.pendingComments = [];
			}

			const stmt = this.parseStatement();
			if (stmt) {
				body.push(stmt);

				// Comments collected while parsing `stmt` are usually inline
				// with it, but a standalone comment can also surface here:
				// one trailing the last statement of a just-closed nested
				// suite is buffered (via peek()) by that suite's own DEDENT
				// check, which then exits its loop without draining it, so
				// it bubbles up to the statement that opened that suite.
				if (this.includeComments && this.pendingComments.length > 0) {
					for (const comment of this.pendingComments) {
						if (comment.inline) {
							if (!stmt.inlineComment) {
								stmt.inlineComment = comment;
							}
						} else {
							body.push(comment);
						}
					}
					this.pendingComments = [];
				}
			}
		}

		// Handle any remaining pending comments after the main parsing loop
		// (e.g. a trailing standalone comment at end of file); see the note
		// above on why these are always standalone.
		if (this.includeComments && this.pendingComments.length > 0) {
			body.push(...this.pendingComments);
			this.pendingComments = [];
		}

		const result: Module = {
			nodeType: "Module",
			body,
			lineno: 1,
			col_offset: 0,
		};

		// If comments are enabled, collect all comments and add them to the module
		if (this.includeComments) {
			result.comments = this.collectAllComments(result);
		}

		return result;
	}

	/**
	 * Walks the parsed `module` and gathers every {@link Comment} node,
	 * whether standalone or attached to a statement as an inline comment,
	 * plus any comments still buffered in {@link pendingComments}.
	 * @param module The parsed module to scan for comments.
	 * @returns All comments found, in traversal order.
	 */
	private collectAllComments(module: Module): Comment[] {
		const comments: Comment[] = [];

		const collectFromBody = (body: StmtNode[]): void => {
			for (const stmt of body) {
				if (stmt.nodeType === "Comment") {
					comments.push(stmt);
				} else {
					// Check for inline comments attached to this statement
					if (stmt.inlineComment) {
						comments.push(stmt.inlineComment);
					}
					// Recursively collect from nested bodies
					this.collectFromStatement(stmt, comments);
				}
			}
		};

		collectFromBody(module.body);

		// Also include any pending comments from expression parsing
		comments.push(...this.pendingComments);

		return comments;
	}

	/**
	 * Recurses into the nested body/bodies of a compound statement (function,
	 * class, if/for/while, with, try, match) to collect their comments.
	 * @param stmt The statement to inspect for nested bodies.
	 * @param comments Accumulator array that found comments are pushed onto.
	 */
	private collectFromStatement(stmt: StmtNode, comments: Comment[]): void {
		switch (stmt.nodeType) {
			case "FunctionDef":
			case "AsyncFunctionDef":
				this.collectFromBody(stmt.body, comments);
				break;
			case "ClassDef":
				this.collectFromBody(stmt.body, comments);
				break;
			case "If":
				this.collectFromBody(stmt.body, comments);
				this.collectFromBody(stmt.orelse, comments);
				break;
			case "For":
			case "AsyncFor":
				this.collectFromBody(stmt.body, comments);
				this.collectFromBody(stmt.orelse, comments);
				break;
			case "While":
				this.collectFromBody(stmt.body, comments);
				this.collectFromBody(stmt.orelse, comments);
				break;
			case "With":
			case "AsyncWith":
				this.collectFromBody(stmt.body, comments);
				break;
			case "Try":
				this.collectFromBody(stmt.body, comments);
				for (const handler of stmt.handlers) {
					this.collectFromBody(handler.body, comments);
				}
				this.collectFromBody(stmt.orelse, comments);
				this.collectFromBody(stmt.finalbody, comments);
				break;
			case "Match":
				for (const case_ of stmt.cases) {
					this.collectFromBody(case_.body, comments);
				}
				break;
		}
	}

	/**
	 * Collects top-level and inline comments from a flat statement list,
	 * recursing into nested bodies via {@link collectFromStatement}.
	 * @param body Statement list to scan.
	 * @param comments Accumulator array that found comments are pushed onto.
	 */
	private collectFromBody(body: StmtNode[], comments: Comment[]): void {
		for (const stmt of body) {
			if (stmt.nodeType === "Comment") {
				comments.push(stmt);
			} else {
				if (stmt.inlineComment) {
					comments.push(stmt.inlineComment);
				}
				this.collectFromStatement(stmt, comments);
			}
		}
	} // ==== Statement parsers ====

	/**
	 * Parses a single statement, dispatching to decorated/simple/compound
	 * statement parsing as appropriate.
	 * @returns The parsed statement.
	 * @throws {ParseError} On an unexpected `INDENT` or other syntax error.
	 */
	private parseStatement(): StmtNode | null {
		// Reset before parsing so a stale trailing-`;` position from an
		// earlier, unrelated statement never leaks into a later compound
		// statement's end position (see `trailingSemicolonSuiteEnd`'s
		// docstring) — only `parseSimpleStmt` sets it back, and only when
		// the statement it just parsed truly ends the line with a `;`.
		this.trailingSemicolonSuiteEnd = undefined;
		// Handle indentation
		if (this.check(TokenType.INDENT)) {
			// INDENT tokens should only appear after compound statements
			throw this.error("unexpected indent");
		}

		// Check for decorators first
		if (this.check(TokenType.AT)) {
			return this.parseDecorated();
		}

		const matchStmt = this.tryParseMatchStmt();
		if (matchStmt) {
			return matchStmt;
		}

		return this.parseSimpleStmt() || this.parseCompoundStmt();
	}

	/**
	 * Speculatively parses a `match` statement. `match` is a soft keyword:
	 * `match <expr>:` only starts a match statement when it can actually be
	 * parsed as one, and `match` otherwise remains a valid identifier
	 * everywhere (`match = 5`, `re.match(...)`, `def match(): ...`,
	 * annotated assignments like `match[0]: int = 1`). Only the header —
	 * subject expression, `:`, and the newline that must follow it in a
	 * real match statement — is ambiguous with those; this saves position,
	 * parses just the header, and backtracks if it doesn't fit (mirroring
	 * how CPython's own PEG grammar backtracks out of `match_stmt` when the
	 * `NEWLINE` after `:` isn't found). Past that point (`match <expr> :
	 * NEWLINE` can't be anything else), parsing commits: a missing `case`,
	 * an invalid pattern, etc. are real syntax errors and propagate with
	 * their specific message instead of being swallowed by backtracking.
	 * @returns The parsed `Match` statement, or `null` if the current
	 * position isn't the start of one.
	 */
	private tryParseMatchStmt(): StmtNode | null {
		if (!(this.check(TokenType.NAME) && this.peek().value === "match")) {
			return null;
		}

		const savedPos = this.current;
		const savedComments = this.pendingComments.length;

		let start: Token;
		let subject: ExprNode;
		try {
			start = this.advance();
			// `subject_expr`: a single expression, or an unparenthesized tuple
			// that may contain `*` items (`match a, *b:`) — a lone `*x` isn't
			// a valid subject.
			subject = this.parseTestListWithStar(true);
			if (subject.nodeType === "Starred" || !this.check(TokenType.COLON)) {
				throw this.error("not a match statement");
			}
			this.advance();
			if (!this.check(TokenType.NEWLINE)) {
				throw this.error("not a match statement");
			}
		} catch {
			this.current = savedPos;
			this.pendingComments.length = savedComments;
			return null;
		}

		return this.finishMatchStmt(start, subject);
	}

	/**
	 * Parses one `simple_stmt`: a small statement followed by an optional
	 * `;` or newline terminator.
	 * @returns The parsed statement, or `null` if the current token doesn't
	 * start a small statement.
	 * @throws {ParseError} If the statement isn't terminated correctly.
	 */
	private parseSimpleStmt(): StmtNode | null {
		const stmt = this.parseSmallStmt();
		if (!stmt) {
			return null;
		}

		// A semicolon separates this statement from the next one on the
		// same line; the next small_stmt is picked up by the caller's
		// statement loop, which invokes parseStatement()/parseSimpleStmt()
		// again.
		const hadSemi = this.match(TokenType.SEMI);

		// Only simple statements can follow a `;` on the same line.
		if (hadSemi && SEMICOLON_DISALLOWED_TOKENS.has(this.peek().type)) {
			throw this.error("invalid syntax");
		}

		if (
			!hadSemi &&
			!this.check(TokenType.NEWLINE) &&
			!this.check(TokenType.DEDENT) &&
			!this.isAtEnd()
		) {
			throw this.error("invalid syntax");
		}

		// A `;` with nothing else before the line ends (CPython:
		// `simple_stmts: simple_stmt (';' simple_stmt)* [';'] NEWLINE`) — as
		// opposed to one separating this statement from another small_stmt
		// on the same line — extends the *enclosing compound statement's*
		// end position past it (see `trailingSemicolonSuiteEnd`'s
		// docstring), even though this statement's own end excludes it.
		if (
			hadSemi &&
			(this.check(TokenType.NEWLINE) ||
				this.check(TokenType.DEDENT) ||
				this.isAtEnd())
		) {
			const semi = this.previous();
			this.trailingSemicolonSuiteEnd = {
				lineno: semi.end_lineno,
				col_offset: semi.end_col_offset,
			};
		}

		this.match(TokenType.NEWLINE); // Optional newline
		return stmt;
	}

	/**
	 * Parses a `small_stmt`: pass/break/continue/return/delete/global/
	 * nonlocal/import/from-import/raise/assert/type-alias, or falls through
	 * to an expression statement (plain, assignment, augmented assignment,
	 * or annotated assignment).
	 * @returns The parsed statement, or `null` if the current token starts a
	 * compound statement instead (handled by {@link parseCompoundStmt}).
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseSmallStmt(): StmtNode | null {
		const start = this.peek();

		// Check if this is a compound statement keyword - let parseCompoundStmt handle it
		if (COMPOUND_START_TOKENS.has(start.type)) {
			return null;
		}

		// Handle pass statement
		if (this.match(TokenType.PASS)) {
			return {
				nodeType: "Pass",
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle break statement
		if (this.match(TokenType.BREAK)) {
			return {
				nodeType: "Break",
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle continue statement
		if (this.match(TokenType.CONTINUE)) {
			return {
				nodeType: "Continue",
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle return statement
		if (this.match(TokenType.RETURN)) {
			let value: ExprNode | undefined;
			if (
				!this.check(TokenType.NEWLINE) &&
				!this.check(TokenType.SEMI) &&
				!this.isAtEnd()
			) {
				value = this.parseTestListWithStar();
			}
			return {
				nodeType: "Return",
				value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle delete statement
		if (this.match(TokenType.DEL)) {
			const targets: ExprNode[] = [];
			targets.push(this.parseExpr());
			while (this.match(TokenType.COMMA)) {
				// A trailing comma is allowed (`del x,`).
				if (this.check(TokenType.NEWLINE) || this.check(TokenType.SEMI)) break;
				targets.push(this.parseExpr());
			}
			for (const target of targets) {
				this.validateAssignmentTarget(target);
				this.setContext(target, this.createDel());
			}
			return {
				nodeType: "Delete",
				targets,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle global statement
		if (this.match(TokenType.GLOBAL)) {
			const names: string[] = [];
			names.push(
				this.consume(TokenType.NAME, "Expected name after 'global'").value,
			);
			while (this.match(TokenType.COMMA)) {
				names.push(
					this.consume(TokenType.NAME, "Expected name after ','").value,
				);
			}
			return {
				nodeType: "Global",
				names,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle nonlocal statement
		if (this.match(TokenType.NONLOCAL)) {
			const names: string[] = [];
			names.push(
				this.consume(TokenType.NAME, "Expected name after 'nonlocal'").value,
			);
			while (this.match(TokenType.COMMA)) {
				names.push(
					this.consume(TokenType.NAME, "Expected name after ','").value,
				);
			}
			return {
				nodeType: "Nonlocal",
				names,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// `lazy` is a soft keyword (PEP 810, Python 3.15+): only treated as
		// starting a lazy import when immediately followed by `import`/`from`,
		// so `lazy` remains usable as an ordinary identifier everywhere else.
		let isLazyImport = false;
		if (
			this.check(TokenType.NAME) &&
			this.peek().value === "lazy" &&
			(this.checkNext(TokenType.IMPORT) || this.checkNext(TokenType.FROM))
		) {
			isLazyImport = true;
			this.advance(); // consume 'lazy'
		}

		// Handle import statement
		if (this.match(TokenType.IMPORT)) {
			const names: {
				name: string;
				asname?: string;
				lineno: number;
				col_offset: number;
				end_lineno: number;
				end_col_offset: number;
			}[] = [];

			do {
				const nameStart = this.peek();
				let name = this.consume(TokenType.NAME, "Expected module name").value;
				// Handle dotted names like 'os.path'
				while (this.match(TokenType.DOT)) {
					name += `.${
						this.consume(TokenType.NAME, "Expected name after '.'").value
					}`;
				}

				let asname: string | undefined;
				if (this.match(TokenType.AS)) {
					asname = this.consume(
						TokenType.NAME,
						"Expected name after 'as'",
					).value;
				}

				names.push({
					name,
					asname,
					lineno: nameStart.lineno,
					col_offset: nameStart.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				});
			} while (this.match(TokenType.COMMA));

			return {
				nodeType: "Import",
				names: names.map((n) => ({
					nodeType: "Alias",
					name: n.name,
					asname: n.asname,
					lineno: n.lineno,
					col_offset: n.col_offset,
					end_lineno: n.end_lineno,
					end_col_offset: n.end_col_offset,
				})),
				is_lazy: isLazyImport ? 1 : undefined,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle from import statement
		if (this.match(TokenType.FROM)) {
			let level = 0;
			// Handle relative imports (.., ., ..., etc.): the lexer tokenizes
			// any run of 3+ dots as one or more `...` (ELLIPSIS) tokens, so
			// e.g. 4 dots comes through as ELLIPSIS + DOT, not 4 DOTs — both
			// token kinds have to be consumed in the same loop, in whatever
			// order they appear, rather than DOTs-then-one-ELLIPSIS.
			while (true) {
				if (this.match(TokenType.DOT)) {
					level++;
				} else if (this.match(TokenType.ELLIPSIS)) {
					level += 3;
				} else {
					break;
				}
			}

			let module: string | undefined;
			if (this.check(TokenType.NAME)) {
				module = this.advance().value;
				// Handle dotted module names
				while (this.match(TokenType.DOT)) {
					module += `.${
						this.consume(TokenType.NAME, "Expected name after '.'").value
					}`;
				}
			}

			this.consume(TokenType.IMPORT, "Expected 'import' after module name");

			const names: {
				name: string;
				asname?: string;
				lineno: number;
				col_offset: number;
				end_lineno: number;
				end_col_offset: number;
			}[] = [];

			// Handle parenthesized import lists
			const hasParens = this.match(TokenType.LPAR);

			if (!hasParens && this.match(TokenType.STAR)) {
				const starToken = this.previous();
				names.push({
					name: "*",
					lineno: starToken.lineno,
					col_offset: starToken.col_offset,
					end_lineno: starToken.end_lineno,
					end_col_offset: starToken.end_col_offset,
				});
			} else {
				// Parse the first name
				const firstNameStart = this.peek();
				const firstName = this.consume(TokenType.NAME, "Expected name").value;
				let firstAsname: string | undefined;
				if (this.match(TokenType.AS)) {
					firstAsname = this.consume(
						TokenType.NAME,
						"Expected name after 'as'",
					).value;
				}
				names.push({
					name: firstName,
					asname: firstAsname,
					lineno: firstNameStart.lineno,
					col_offset: firstNameStart.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				});

				// Parse additional names if there are commas
				while (this.match(TokenType.COMMA)) {
					// Skip any newlines after comma (for multiline imports)
					while (this.match(TokenType.NEWLINE)) {
						// Skip newlines
					}

					// Check if we've reached the end (trailing comma case)
					if (hasParens && this.check(TokenType.RPAR)) break;
					if (!hasParens && (this.check(TokenType.NEWLINE) || this.isAtEnd())) {
						break;
					}

					const nameStart = this.peek();
					const name = this.consume(TokenType.NAME, "Expected name").value;
					let asname: string | undefined;
					if (this.match(TokenType.AS)) {
						asname = this.consume(
							TokenType.NAME,
							"Expected name after 'as'",
						).value;
					}
					names.push({
						name,
						asname,
						lineno: nameStart.lineno,
						col_offset: nameStart.col_offset,
						end_lineno: this.previous().end_lineno,
						end_col_offset: this.previous().end_col_offset,
					});
				}
			}

			if (hasParens) {
				this.consume(TokenType.RPAR, "Expected ')' after import list");
			}

			this.barryAsFLUFL ||= importsBarryAsFLUFL(module, level, names);
			return {
				nodeType: "ImportFrom",
				module,
				names: names.map((n) => ({
					nodeType: "Alias",
					name: n.name,
					asname: n.asname,
					lineno: n.lineno,
					col_offset: n.col_offset,
					end_lineno: n.end_lineno,
					end_col_offset: n.end_col_offset,
				})),
				level,
				is_lazy: isLazyImport ? 1 : undefined,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle raise statement
		if (this.match(TokenType.RAISE)) {
			let exc: ExprNode | undefined;
			let cause: ExprNode | undefined;

			if (
				!this.check(TokenType.NEWLINE) &&
				!this.check(TokenType.SEMI) &&
				!this.check(TokenType.DEDENT) &&
				!this.isAtEnd()
			) {
				exc = this.parseTest();
				if (this.match(TokenType.FROM)) {
					cause = this.parseTest();
				}
			}

			return {
				nodeType: "Raise",
				exc,
				cause,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle assert statement
		if (this.match(TokenType.ASSERT)) {
			const test = this.parseTest();
			let msg: ExprNode | undefined;

			if (this.match(TokenType.COMMA)) {
				msg = this.parseTest();
			}

			return {
				nodeType: "Assert",
				test,
				msg,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Handle type alias statement (Python 3.12+). `type` is a soft
		// keyword too — ambiguous with plain uses like `type = 5`,
		// `type(x)`, or `type.mro(...)` — so this speculatively parses
		// `"type" NAME [type_params] '=' expression` and backtracks on any
		// failure, mirroring CPython's own PEG backtracking scope for this
		// (comparatively simple, non-nested) grammar rule.
		if (this.check(TokenType.NAME) && this.peek().value === "type") {
			const savedPos = this.current;
			const savedComments = this.pendingComments.length;

			try {
				const start = this.advance(); // consume 'type'
				if (!this.check(TokenType.NAME)) {
					throw this.error("not a type alias");
				}
				const nameToken = this.advance();

				// Type parameters (optional)
				const type_params = this.parseTypeParams();

				if (!this.check(TokenType.EQUAL)) {
					throw this.error("not a type alias");
				}
				this.advance();
				const value = this.parseTest();

				return {
					nodeType: "TypeAlias",
					name: {
						nodeType: "Name",
						id: nameToken.value,
						ctx: { nodeType: "Store" },
						lineno: nameToken.lineno,
						col_offset: nameToken.col_offset,
						end_lineno: nameToken.end_lineno,
						end_col_offset: nameToken.end_col_offset,
					},
					type_params,
					value,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			} catch {
				this.current = savedPos;
				this.pendingComments.length = savedComments;
			}
		}

		// Expression statement (including assignments)
		const expr = this.parseYieldOrStarExpressions();

		// Check for assignment operators
		if (this.match(TokenType.EQUAL)) {
			// Regular assignment - handle multiple assignment
			const targets = [expr];
			this.validateAssignmentTarget(expr);
			let value = this.parseYieldOrStarExpressions();

			// Collect any comments that were gathered during value parsing
			const expressionComments: Comment[] = [];
			if (this.includeComments && this.pendingComments.length > 0) {
				expressionComments.push(...this.pendingComments);
				this.pendingComments = [];
			}

			// Check for chained assignments like x = y = z
			while (this.match(TokenType.EQUAL)) {
				this.validateAssignmentTarget(value);
				targets.push(value);
				value = this.parseYieldOrStarExpressions();

				// Collect any additional comments from chained assignment parsing
				if (this.includeComments && this.pendingComments.length > 0) {
					expressionComments.push(...this.pendingComments);
					this.pendingComments = [];
				}
			}

			for (const target of targets) {
				this.setContext(target, this.createStore());
			}

			const assignNode: StmtNode & { expressionComments?: Comment[] } = {
				nodeType: "Assign",
				targets,
				value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};

			// Attach all collected expression comments
			if (expressionComments.length > 0) {
				// For now, attach the first inline comment as inlineComment
				// and store the rest as a special property
				const inlineComments = expressionComments.filter((c) => c.inline);
				const standaloneComments = expressionComments.filter((c) => !c.inline);

				if (inlineComments.length > 0) {
					assignNode.inlineComment = inlineComments[0];
				}

				// Store additional comments for unparsing
				if (inlineComments.length > 1 || standaloneComments.length > 0) {
					assignNode.expressionComments = expressionComments;
				}
			}

			return assignNode;
		} else if (this.matchAugAssign()) {
			// Augmented assignment
			this.validateAugAssignTarget(expr);
			this.setContext(expr, this.createStore());
			const op = this.parseAugAssignOp();
			const value = this.parseYieldOrStarExpressions();
			return {
				nodeType: "AugAssign",
				target: expr,
				op,
				value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		} else if (this.match(TokenType.COLON)) {
			// Annotated assignment
			this.validateAssignmentTarget(expr);
			this.setContext(expr, this.createStore());
			const annotation = this.parseTest();
			let value: ExprNode | undefined;

			if (this.match(TokenType.EQUAL)) {
				value = this.parseYieldOrStarExpressions();
			}

			return {
				nodeType: "AnnAssign",
				target: expr,
				annotation,
				value,
				simple: this.isSimpleTarget(expr, start) ? 1 : 0,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Expression statement
		return {
			nodeType: "Expr",
			value: expr,
			lineno: start.lineno,
			col_offset: start.col_offset,
			end_lineno: this.previous().end_lineno,
			end_col_offset: this.previous().end_col_offset,
		};
	}

	/**
	 * Parses a `compound_stmt`: if/while/for/try/with/def/class/async/match.
	 * Only called (via {@link parseStatement}) when {@link parseSmallStmt}
	 * has already confirmed the current token starts one of these, so every
	 * branch below is guaranteed to be taken.
	 * @returns The parsed statement.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseCompoundStmt(): StmtNode {
		const start = this.peek();

		if (this.match(TokenType.IF)) {
			return this.parseIfStmt(start);
		} else if (this.match(TokenType.WHILE)) {
			return this.parseWhileStmt(start);
		} else if (this.match(TokenType.FOR)) {
			return this.parseForStmt(start);
		} else if (this.match(TokenType.TRY)) {
			return this.parseTryStmt(start);
		} else if (this.match(TokenType.WITH)) {
			return this.parseWithStmt(start);
		} else if (this.match(TokenType.DEF)) {
			return this.parseFunctionDef(start);
		} else if (this.match(TokenType.CLASS)) {
			return this.parseClassDef(start);
		}

		// parseSmallStmt only defers here when the current token is one of
		// the eight it just matched above; by elimination, if none of the
		// first seven matched, this one must.
		this.consume(TokenType.ASYNC, "Expected compound statement");
		return this.parseAsyncStmt(start);
	}

	/**
	 * Parses a decorator list followed by the def/class/async-def/type-alias
	 * it applies to, attaching the decorators to the resulting node.
	 * @returns The decorated function, class, or type-alias statement.
	 * @throws {Error} If the decorators are not followed by a valid target.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseDecorated(): StmtNode | null {
		const decorators = this.parseDecorators();

		if (this.match(TokenType.DEF)) {
			return this.parseFunctionDef(this.previous(), decorators);
		} else if (this.match(TokenType.CLASS)) {
			return this.parseClassDef(this.previous(), decorators);
		} else if (this.match(TokenType.ASYNC)) {
			const asyncToken = this.previous();
			if (this.match(TokenType.DEF)) {
				return this.parseAsyncFunctionDef(asyncToken, decorators);
			}
		}

		// Handle type alias statement
		if (this.check(TokenType.NAME) && this.checkNext(TokenType.LSQB)) {
			// Possible type alias with type parameters
			const nameStart = this.peek();
			const nameToken = this.advance();

			// Parse type parameters
			const type_params = this.parseTypeParams();

			this.consume(TokenType.EQUAL, "Expected '=' in type alias");
			const value = this.parseTest();

			return {
				nodeType: "TypeAlias",
				name: {
					nodeType: "Name",
					id: nameToken.value,
					ctx: { nodeType: "Store" },
					lineno: nameToken.lineno,
					col_offset: nameToken.col_offset,
					end_lineno: nameToken.end_lineno,
					end_col_offset: nameToken.end_col_offset,
				},
				type_params,
				value,
				lineno: nameStart.lineno,
				col_offset: nameStart.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		throw new Error("Invalid decorator target");
	}

	/**
	 * Parses zero or more `@expr` decorator lines preceding a def/class.
	 * @returns The decorator expressions, in source order.
	 */
	private parseDecorators(): ExprNode[] {
		const decorators: ExprNode[] = [];

		while (this.match(TokenType.AT)) {
			decorators.push(this.parseNamedExpression());
			this.consume(TokenType.NEWLINE, "Expected newline after decorator");
			while (this.match(TokenType.NEWLINE)) {
				// Consume extra NEWLINEs left behind by blank lines or
				// comment-only lines between the decorator and its target.
			}
		}

		return decorators;
	}

	/**
	 * Parses an `if` statement, recursively folding any `elif` clauses into
	 * nested `If` nodes in `orelse` and handling a trailing `else`.
	 * @param start Token of the already-consumed `if` keyword, used for node position.
	 * @returns The parsed `If` node.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseIfStmt(start: Token): StmtNode {
		const test = this.parseNamedExpression();
		this.consume(TokenType.COLON, "Expected ':' after if condition");
		const body = this.parseSuite();

		let orelse: StmtNode[] = [];

		if (this.match(TokenType.ELIF)) {
			// Convert elif to nested if-else
			orelse = [this.parseIfStmt(this.previous())];
		} else if (this.match(TokenType.ELSE)) {
			this.consume(TokenType.COLON, "Expected ':' after else");
			orelse = this.parseSuite();
		}

		return {
			nodeType: "If",
			test,
			body,
			orelse,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body, orelse),
		};
	}

	/**
	 * Parses a `while` statement, including its optional `else` clause.
	 * @param start Token of the already-consumed `while` keyword, used for node position.
	 * @returns The parsed `While` node.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseWhileStmt(start: Token): StmtNode {
		const test = this.parseNamedExpression();
		this.consume(TokenType.COLON, "Expected ':' after while condition");
		const body = this.parseSuite();

		let orelse: StmtNode[] = [];
		if (this.match(TokenType.ELSE)) {
			this.consume(TokenType.COLON, "Expected ':' after else");
			orelse = this.parseSuite();
		}

		return {
			nodeType: "While",
			test,
			body,
			orelse,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body, orelse),
		};
	}

	/**
	 * Parses a `for` statement, including its optional `else` clause.
	 * @param start Token of the already-consumed `for` keyword, used for node position.
	 * @returns The parsed `For` node.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseForStmt(start: Token): StmtNode {
		const target = this.parseExprList();
		this.consume(TokenType.IN, "Expected 'in' in for statement");
		const iter = this.parseTestListWithStar();
		this.consume(TokenType.COLON, "Expected ':' after for clause");
		const body = this.parseSuite();

		let orelse: StmtNode[] = [];
		if (this.match(TokenType.ELSE)) {
			this.consume(TokenType.COLON, "Expected ':' after else");
			orelse = this.parseSuite();
		}

		return {
			nodeType: "For",
			target,
			iter,
			body,
			orelse,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body, orelse),
		};
	}

	/**
	 * Parses a `def` statement: name, optional PEP 695 type parameters,
	 * parameter list, optional return annotation, and body.
	 * @param start Token of the already-consumed `def` keyword, used for node position.
	 * @param decorators Decorator expressions already parsed by the caller (empty if none).
	 * @returns The parsed `FunctionDef` node.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseFunctionDef(
		start: Token,
		decorators: ExprNode[] = [],
	): StmtNode {
		const name = this.consume(TokenType.NAME, "Expected function name").value;

		// Type parameters (Python 3.12+)
		const type_params = this.parseTypeParams();

		this.consume(TokenType.LPAR, "Expected '(' after function name");
		const args = this.parseParameters();
		this.consume(TokenType.RPAR, "Expected ')' after parameters");

		let returns: ExprNode | undefined;
		if (this.match(TokenType.RARROW)) {
			returns = this.parseTest();
		}

		this.consume(TokenType.COLON, "Expected ':' after function header");
		const body = this.parseSuite();

		return {
			nodeType: "FunctionDef",
			name,
			args,
			body,
			decorator_list: decorators,
			returns,
			type_params,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body),
		};
	}

	/**
	 * Parses an `async def` statement; identical to {@link parseFunctionDef}
	 * but produces an `AsyncFunctionDef` node.
	 * @param start Token of the already-consumed `def` keyword, used for node position.
	 * @param decorators Decorator expressions already parsed by the caller (empty if none).
	 * @returns The parsed `AsyncFunctionDef` node.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseAsyncFunctionDef(
		start: Token,
		decorators: ExprNode[] = [],
	): StmtNode {
		const name = this.consume(TokenType.NAME, "Expected function name").value;

		// Type parameters (Python 3.12+)
		const type_params = this.parseTypeParams();

		this.consume(TokenType.LPAR, "Expected '(' after function name");
		const args = this.parseParameters();
		this.consume(TokenType.RPAR, "Expected ')' after parameters");

		let returns: ExprNode | undefined;
		if (this.match(TokenType.RARROW)) {
			returns = this.parseTest();
		}

		this.consume(TokenType.COLON, "Expected ':' after function header");
		const body = this.parseSuite();

		return {
			nodeType: "AsyncFunctionDef",
			name,
			args,
			body,
			decorator_list: decorators,
			returns,
			type_params,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body),
		};
	}

	/**
	 * Parses a `class` statement: name, optional PEP 695 type parameters,
	 * and an optional parenthesized list of base classes and/or keyword
	 * arguments (e.g. `metaclass=...`).
	 * @param start Token of the already-consumed `class` keyword, used for node position.
	 * @param decorators Decorator expressions already parsed by the caller (empty if none).
	 * @returns The parsed `ClassDef` node.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseClassDef(start: Token, decorators: ExprNode[] = []): StmtNode {
		const name = this.consume(TokenType.NAME, "Expected class name").value;

		// Type parameters (Python 3.12+)
		const type_params = this.parseTypeParams();

		const bases: ExprNode[] = [];
		const keywords: Keyword[] = [];

		if (this.match(TokenType.LPAR)) {
			if (!this.check(TokenType.RPAR)) {
				// Parse base classes and keyword arguments
				do {
					if (this.check(TokenType.RPAR)) break;

					if (this.check(TokenType.DOUBLESTAR)) {
						// `**kwargs`
						const argStart = this.peek();
						this.advance();
						const value = this.parseOrExpr();
						keywords.push({
							nodeType: "Keyword",
							arg: undefined,
							value,
							lineno: argStart.lineno,
							col_offset: argStart.col_offset,
							end_lineno: this.previous().end_lineno,
							end_col_offset: this.previous().end_col_offset,
						});
						continue;
					}

					if (this.check(TokenType.STAR)) {
						// `*bases`
						bases.push(this.parseTestOrStarred());
						continue;
					}

					// Check if this is a keyword argument (name=value)
					const savedPos = this.current;
					if (this.check(TokenType.NAME)) {
						const nameToken = this.advance();
						if (this.match(TokenType.EQUAL)) {
							// This is a keyword argument
							const value = this.parseTest();
							keywords.push({
								nodeType: "Keyword",
								arg: nameToken.value,
								value,
								lineno: nameToken.lineno,
								col_offset: nameToken.col_offset,
								end_lineno: this.previous().end_lineno,
								end_col_offset: this.previous().end_col_offset,
							});
						} else {
							// This is a base class, rewind and parse as expression
							this.current = savedPos;
							bases.push(this.parseNamedExpression());
						}
					} else {
						// Not a name, parse as base class expression
						bases.push(this.parseNamedExpression());
					}
				} while (this.match(TokenType.COMMA));
			}
			this.consume(TokenType.RPAR, "Expected ')' after class bases");
		}

		this.consume(TokenType.COLON, "Expected ':' after class header");
		const body = this.parseSuite();

		return {
			nodeType: "ClassDef",
			name,
			bases,
			keywords,
			body,
			decorator_list: decorators,
			type_params,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body),
		};
	}

	/**
	 * Parses a `try` statement, including all `except`/`except*` handlers
	 * (which cannot be mixed on the same `try`), the optional `else`, and
	 * the optional `finally` clause.
	 * @param start Token of the already-consumed `try` keyword, used for node position.
	 * @returns The parsed `Try` node.
	 * @throws {ParseError} On malformed statement syntax, or if `except` and
	 * `except*` handlers are mixed on the same `try`.
	 */
	private parseTryStmt(start: Token): StmtNode {
		this.consume(TokenType.COLON, "Expected ':' after try");
		const body = this.parseSuite();

		const handlers: ExceptHandler[] = [];
		let orelse: StmtNode[] = [];
		let finalbody: StmtNode[] = [];

		// Parse except clauses
		let hasStarHandler = false;
		let hasRegularHandler = false;

		while (this.match(TokenType.EXCEPT)) {
			const handlerStart = this.previous();
			let type: ExprNode | undefined;
			let name: string | undefined;

			// Check for except* syntax
			if (this.match(TokenType.STAR)) {
				hasStarHandler = true;
				if (hasRegularHandler) {
					throw this.error(
						"cannot have both 'except' and 'except*' on the same 'try'",
					);
				}
				if (!this.check(TokenType.COLON)) {
					({ type, name } = this.parseExceptTarget());
				}
			} else {
				hasRegularHandler = true;
				if (hasStarHandler) {
					throw this.error(
						"cannot have both 'except' and 'except*' on the same 'try'",
					);
				}
				if (!this.check(TokenType.COLON)) {
					({ type, name } = this.parseExceptTarget());
				}
			}

			this.consume(TokenType.COLON, "Expected ':' after except clause");
			const handlerBody = this.parseSuite();

			handlers.push({
				nodeType: "ExceptHandler",
				type,
				name,
				body: handlerBody,
				lineno: handlerStart.lineno,
				col_offset: handlerStart.col_offset,
				...this.lastStmtEnd(handlerBody),
			});
		}

		if (this.match(TokenType.ELSE)) {
			this.consume(TokenType.COLON, "Expected ':' after else");
			orelse = this.parseSuite();
		}

		if (this.match(TokenType.FINALLY)) {
			this.consume(TokenType.COLON, "Expected ':' after finally");
			finalbody = this.parseSuite();
		}

		// An `else` needs an `except` before it, and a `try` needs at least
		// one `except` or a `finally`.
		if (
			handlers.length === 0 &&
			(finalbody.length === 0 || orelse.length > 0)
		) {
			throw this.error("expected 'except' or 'finally' block");
		}

		// The last handler's own end (not its raw `body` array) is used here:
		// it already accounts for a trailing `;` on its last statement (see
		// `trailingSemicolonSuiteEnd`'s docstring), which `lastStmtEnd`
		// itself can no longer see once the `ExceptHandler` above has
		// already consumed that field for its own end position.
		const lastHandler =
			handlers.length > 0 ? [handlers[handlers.length - 1]] : undefined;

		return {
			nodeType: hasStarHandler ? "TryStar" : "Try",
			body,
			handlers,
			orelse,
			finalbody,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body, lastHandler, orelse, finalbody),
		} as Try | TryStar;
	}

	/**
	 * Parses what follows `except`/`except*` up to the `:`: the exception
	 * type expression and an optional `as name`. Since Python 3.14 (PEP 758)
	 * several types may be listed without parentheses (`except A, B:`),
	 * forming an unparenthesized `Tuple` — but only when there's no `as`
	 * target, where CPython still requires the parentheses.
	 * @returns The exception type expression and the bound name, if any.
	 * @throws {ParseError} On malformed syntax, or a bare type list followed by `as`.
	 */
	private parseExceptTarget(): { type: ExprNode; name?: string } {
		const start = this.peek();
		let type = this.parseTest();
		if (this.match(TokenType.COMMA)) {
			const elts = [type];
			while (!this.check(TokenType.COLON) && !this.check(TokenType.AS)) {
				elts.push(this.parseTest());
				if (!this.match(TokenType.COMMA)) break;
			}
			type = {
				nodeType: "Tuple",
				elts,
				ctx: this.createLoad(),
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
			if (this.check(TokenType.AS)) {
				throw this.error(
					"multiple exception types must be parenthesized when using 'as'",
				);
			}
		}
		if (!this.match(TokenType.AS)) return { type };
		const name = this.consume(TokenType.NAME, "Expected name after 'as'").value;
		return { type, name };
	}

	/**
	 * Parses a `with` statement, including one or more comma-separated
	 * context-manager items, each with an optional `as` target.
	 * @param start Token of the already-consumed `with` keyword, used for node position.
	 * @returns The parsed `With` node.
	 * @throws {ParseError} On malformed statement syntax.
	 */
	private parseWithStmt(start: Token): StmtNode {
		const items = this.parseWithItems();

		this.consume(TokenType.COLON, "Expected ':' after with clause");
		const body = this.parseSuite();

		return {
			nodeType: "With",
			items,
			body,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(body),
		};
	}

	/**
	 * Parses the with-item list of a `with` statement, including CPython's
	 * PEP 617 parenthesized form (`with (a as x, b as y):`). Because a
	 * leading `(` is ambiguous with a plain parenthesized/tuple
	 * context-manager expression (e.g. `with (a, b) as x:`), this
	 * speculatively parses `'(' with_item (',' with_item)* ','? ')'`
	 * and only commits to it if it is immediately followed by `:` —
	 * otherwise it backtracks and parses a single, possibly parenthesized,
	 * expression per item instead, matching CPython's PEG grammar.
	 * @returns The parsed list of `WithItem` nodes.
	 */
	private parseWithItems(): WithItem[] {
		if (this.check(TokenType.LPAR)) {
			const savedPos = this.current;
			const savedComments = this.pendingComments.length;

			try {
				this.advance(); // consume '('
				const items = this.parseWithItemList(true);

				// At least one item is required: `with ():` is a single
				// empty-tuple context expression, not an empty item list.
				if (items.length > 0 && this.check(TokenType.RPAR)) {
					this.advance(); // consume ')'
					if (this.check(TokenType.COLON)) {
						return items;
					}
				}
			} catch {
				// Not a parenthesized with-item list (e.g. `with (x for x in y):`,
				// where the outer parens belong to a single expression) — fall
				// through to backtrack and reparse as a plain expression below.
			}

			this.current = savedPos;
			this.pendingComments.length = savedComments;
		}

		return this.parseWithItemList(false);
	}

	/**
	 * Parses a comma-separated list of with-items (`expr ['as' target]`).
	 * @param allowTrailingComma When `true`, a trailing comma may be
	 *   followed directly by the closing `)` of a parenthesized with-item
	 *   list, per PEP 617.
	 * @returns The parsed list of `WithItem` nodes.
	 */
	private parseWithItemList(allowTrailingComma: boolean): WithItem[] {
		const items: WithItem[] = [];

		do {
			if (allowTrailingComma && this.check(TokenType.RPAR)) break;

			// A with-item is an `expression`, which (unlike a named expression)
			// excludes a bare walrus, so `with (a := 1, b):` falls back to one
			// tuple context expression.
			const context_expr = this.parseTest();
			let optional_vars: ExprNode | undefined;

			if (this.match(TokenType.AS)) {
				optional_vars = this.parseExpr();
				this.validateAssignmentTarget(optional_vars);
				this.setContext(optional_vars, this.createStore());
			}

			items.push({
				nodeType: "WithItem",
				context_expr,
				optional_vars,
			});
		} while (this.match(TokenType.COMMA));

		return items;
	}

	/**
	 * Parses the statement following an `async` keyword (`def`, `for`, or
	 * `with`) by delegating to the corresponding sync parser and rewriting
	 * the result's `nodeType` to its async variant.
	 * @param start Token of the already-consumed `async` keyword, used for node position.
	 * @returns The parsed `AsyncFunctionDef`, `AsyncFor`, or `AsyncWith` node.
	 * @throws {ParseError} If `async` is not followed by `def`, `for`, or `with`.
	 */
	private parseAsyncStmt(start: Token): StmtNode {
		if (this.match(TokenType.DEF)) {
			// biome-ignore lint/suspicious/noExplicitAny: Type assertion needed for object spreading
			const funcDef = this.parseFunctionDef(this.previous()) as any;
			return {
				...funcDef,
				nodeType: "AsyncFunctionDef",
				lineno: start.lineno,
				col_offset: start.col_offset,
			};
		} else if (this.match(TokenType.FOR)) {
			// biome-ignore lint/suspicious/noExplicitAny: Type assertion needed for object spreading
			const forStmt = this.parseForStmt(this.previous()) as any;
			return {
				...forStmt,
				nodeType: "AsyncFor",
				lineno: start.lineno,
				col_offset: start.col_offset,
			};
		} else if (this.match(TokenType.WITH)) {
			// biome-ignore lint/suspicious/noExplicitAny: Type assertion needed for object spreading
			const withStmt = this.parseWithStmt(this.previous()) as any;
			return {
				...withStmt,
				nodeType: "AsyncWith",
				lineno: start.lineno,
				col_offset: start.col_offset,
			};
		}

		throw this.error("Invalid async statement");
	}

	/**
	 * Finishes parsing a `match` statement (PEP 634) after
	 * {@link tryParseMatchStmt} has already confirmed the header —
	 * `match <subject> : NEWLINE` — and committed to this being a match
	 * statement: the indented block of one or more `case pattern [if
	 * guard]:` clauses.
	 * @param start Token of the already-consumed `match` keyword, used for node position.
	 * @param subject The already-parsed subject expression.
	 * @returns The parsed `Match` node.
	 * @throws {ParseError} On malformed statement syntax, e.g. a missing
	 * `case` in the match body.
	 */
	private finishMatchStmt(start: Token, subject: ExprNode): StmtNode {
		this.consume(TokenType.NEWLINE, "Expected newline after match:");

		// Skip newlines that might appear before the indent (these belong to
		// the match statement level, not the case level)
		while (this.match(TokenType.NEWLINE)) {
			// Skip
		}

		this.consume(TokenType.INDENT, "Expected indented block");

		const cases: MatchCase[] = [];

		while (!this.check(TokenType.DEDENT) && !this.isAtEnd()) {
			if (this.check(TokenType.NAME) && this.peek().value === "case") {
				this.advance(); // consume case token
				const pattern = this.parseCasePatterns();

				let guard: ExprNode | undefined;
				if (this.match(TokenType.IF)) {
					guard = this.parseNamedExpression();
				}

				this.consume(TokenType.COLON, "Expected ':' after case pattern");
				const body = this.parseSuite();

				cases.push({
					nodeType: "MatchCase",
					pattern,
					guard,
					body,
				});
			} else {
				throw this.error("Expected 'case' in match statement");
			}
		}

		this.consume(TokenType.DEDENT, "Expected dedent");

		// The lexer only emits INDENT for an actually-indented block, so the
		// loop above always parses at least one `case` before reaching DEDENT.
		const lastCaseBody = cases[cases.length - 1].body;

		return {
			nodeType: "Match",
			subject,
			cases,
			lineno: start.lineno,
			col_offset: start.col_offset,
			...this.lastStmtEnd(lastCaseBody),
		};
	}

	/**
	 * Parses a `case` clause's patterns: a single pattern, or an
	 * unparenthesized "open" sequence (`case 0, *rest:`), which CPython
	 * represents as a `MatchSequence` spanning its items (and any trailing
	 * comma).
	 * @returns The parsed pattern node.
	 * @throws {ParseError} On malformed pattern syntax.
	 */
	private parseCasePatterns(): PatternNode {
		const start = this.peek();
		const first = this.parsePattern();
		if (!this.match(TokenType.COMMA)) return first;
		const patterns = [first];
		while (!this.check(TokenType.COLON) && !this.check(TokenType.IF)) {
			patterns.push(this.parsePattern());
			if (!this.match(TokenType.COMMA)) break;
		}
		return {
			nodeType: "MatchSequence",
			patterns,
			lineno: start.lineno,
			col_offset: start.col_offset,
			end_lineno: this.previous().end_lineno,
			end_col_offset: this.previous().end_col_offset,
		};
	}

	/**
	 * Parses one `case` pattern (the entry point of the pattern grammar).
	 * @returns The parsed pattern node.
	 * @throws {ParseError} On malformed pattern syntax.
	 */
	private parsePattern(): PatternNode {
		return this.parseOrPattern();
	}

	/**
	 * Parses a pattern with optional `|`-separated alternatives, producing
	 * a `MatchOr` when more than one alternative is present.
	 * @returns The parsed pattern, or a `MatchOr` wrapping multiple alternatives.
	 * @throws {ParseError} On malformed pattern syntax.
	 */
	private parseOrPattern(): PatternNode {
		const patterns: PatternNode[] = [];
		const start = this.peek();

		patterns.push(this.parseBasicPattern());

		while (this.match(TokenType.VBAR)) {
			patterns.push(this.parseBasicPattern());
		}

		const pattern: PatternNode =
			patterns.length === 1
				? patterns[0]
				: {
						nodeType: "MatchOr",
						patterns,
						lineno: start.lineno,
						col_offset: start.col_offset,
						end_lineno: this.previous().end_lineno,
						end_col_offset: this.previous().end_col_offset,
					};

		// `as`-bound pattern (`pattern as name`), e.g. `1 | 2 as y`,
		// `[1, 2] as y`. The bound name can't be `_` (CPython:
		// `SyntaxError: cannot use '_' as a target`).
		if (this.match(TokenType.AS)) {
			const nameToken = this.consume(
				TokenType.NAME,
				"Expected name after 'as' in pattern",
			);
			if (nameToken.value === "_") {
				throw this.errorAt(nameToken, "cannot use '_' as a target");
			}
			return {
				nodeType: "MatchAs",
				pattern,
				name: nameToken.value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return pattern;
	}

	/**
	 * Parses a single match pattern alternative: class patterns (`Point(x, y=0)`),
	 * capture/wildcard/value patterns, literals, sequence patterns (`[...]`/`(...)`),
	 * mapping patterns (`{...}`), or an `as`-bound pattern.
	 * @returns The parsed pattern node.
	 * @throws {ParseError} On malformed pattern syntax.
	 */
	private parseBasicPattern(): PatternNode {
		const start = this.peek();

		// Check for expressions that could be class patterns (like int(), str(), etc.)
		if (this.check(TokenType.NAME)) {
			const nameToken = this.peek();

			// A bare, undotted `_` is the wildcard pattern. CPython represents
			// it as `MatchAs(pattern=None, name=None)`, not `name="_"`.
			if (nameToken.value === "_" && this.peekNext().type !== TokenType.DOT) {
				this.advance(); // consume the _
				return {
					nodeType: "MatchAs",
					pattern: undefined,
					name: undefined,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			// A single, undotted name (not followed by `(` or `.`) is a
			// capture pattern (variable binding).
			if (
				this.peekNext().type !== TokenType.DOT &&
				this.peekNext().type !== TokenType.LPAR
			) {
				this.advance(); // consume the name
				return {
					nodeType: "MatchAs",
					pattern: undefined,
					name: nameToken.value,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			// `_` is reserved as the wildcard pattern and can't start a
			// dotted value pattern or a class pattern (CPython: `case _.x:`
			// and `case _():` are both `SyntaxError: invalid syntax`).
			if (nameToken.value === "_") {
				throw this.error("invalid syntax");
			}

			// Otherwise this is a (possibly dotted) value pattern
			// (`Color.RED`, `a.b.c`) or a (possibly dotted) class pattern
			// (`Point(x, y)`, `mod.Point(x, y)`) — parse the dotted name
			// chain as an `Attribute`/`Name` expression first.
			let cls: ExprNode = {
				nodeType: "Name",
				id: this.advance().value,
				ctx: this.createLoad(),
				lineno: nameToken.lineno,
				col_offset: nameToken.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
			while (this.match(TokenType.DOT)) {
				const attrToken = this.consume(
					TokenType.NAME,
					"Expected attribute name after '.'",
				);
				cls = {
					nodeType: "Attribute",
					value: cls,
					attr: attrToken.value,
					ctx: this.createLoad(),
					lineno: cls.lineno,
					col_offset: cls.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			if (!this.match(TokenType.LPAR)) {
				// Dotted name with no call: a value pattern.
				return {
					nodeType: "MatchValue",
					value: cls,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			const patterns: PatternNode[] = [];
			const kwd_attrs: string[] = [];
			const kwd_patterns: PatternNode[] = [];

			if (!this.check(TokenType.RPAR)) {
				do {
					// Check for keyword patterns
					if (
						this.check(TokenType.NAME) &&
						this.peekNext().type === TokenType.EQUAL
					) {
						const kwdName = this.advance().value;
						this.advance(); // consume =
						const kwdPattern = this.parsePattern();
						kwd_attrs.push(kwdName);
						kwd_patterns.push(kwdPattern);
					} else {
						// Positional pattern
						patterns.push(this.parsePattern());
					}
				} while (this.match(TokenType.COMMA) && !this.check(TokenType.RPAR));
			}

			this.consume(TokenType.RPAR, "Expected ')' in class pattern");

			return {
				nodeType: "MatchClass",
				cls,
				patterns,
				kwd_attrs,
				kwd_patterns,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// List pattern [...]
		if (this.match(TokenType.LSQB)) {
			const patterns: PatternNode[] = [];

			if (!this.check(TokenType.RSQB)) {
				patterns.push(this.parsePattern());
				while (this.match(TokenType.COMMA)) {
					if (this.check(TokenType.RSQB)) break;
					patterns.push(this.parsePattern());
				}
			}

			this.consume(TokenType.RSQB, "Expected ']' after list pattern");

			return {
				nodeType: "MatchSequence",
				patterns,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Tuple pattern `(...)`, or a parenthesized single pattern (a plain
		// grouping, not a sequence — CPython: `case (1):` matches like
		// `case 1:`, not like `case (1,):`).
		if (this.match(TokenType.LPAR)) {
			if (this.check(TokenType.RPAR)) {
				this.advance();
				return {
					nodeType: "MatchSequence",
					patterns: [],
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			const patterns: PatternNode[] = [this.parsePattern()];
			let sawComma = false;
			while (this.match(TokenType.COMMA)) {
				sawComma = true;
				if (this.check(TokenType.RPAR)) break;
				patterns.push(this.parsePattern());
			}

			this.consume(TokenType.RPAR, "Expected ')' after tuple pattern");

			if (!sawComma) {
				// A single pattern in parens with no trailing comma is just
				// a grouping, which a star pattern can't be (`(*rest)`).
				if (patterns[0].nodeType === "MatchStar") {
					throw this.error("invalid syntax");
				}
				return patterns[0];
			}

			return {
				nodeType: "MatchSequence",
				patterns,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Dictionary pattern {...}
		if (this.match(TokenType.LBRACE)) {
			const keys: ExprNode[] = [];
			const patterns: PatternNode[] = [];
			let rest: string | undefined;

			if (!this.check(TokenType.RBRACE)) {
				do {
					if (this.match(TokenType.DOUBLESTAR)) {
						// **rest pattern, last in the mapping (a trailing comma may follow)
						rest = this.consume(
							TokenType.NAME,
							"Expected name after '**'",
						).value;
						this.match(TokenType.COMMA);
						break;
					}

					// Parse key expression
					const key = this.parseTest();
					this.consume(TokenType.COLON, "Expected ':' in mapping pattern");

					// Parse value pattern
					const pattern = this.parsePattern();

					keys.push(key);
					patterns.push(pattern);
				} while (this.match(TokenType.COMMA) && !this.check(TokenType.RBRACE));
			}

			this.consume(TokenType.RBRACE, "Expected '}' after mapping pattern");

			return {
				nodeType: "MatchMapping",
				keys,
				patterns,
				rest,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Signed/complex number literal pattern: `NUMBER`, `-NUMBER`,
		// `NUMBER ('+'|'-') NUMBER`, or `-NUMBER ('+'|'-') NUMBER`, matching
		// CPython's `signed_number`/`complex_number` pattern grammar (e.g.
		// `case -1:`, `case 1+2j:`, `case -1-2j:`). The second operand of a
		// `+`/`-` combination must be an imaginary literal. Python 3.15 also
		// accepts a leading `+` (`case +1:`).
		if (
			this.check(TokenType.NUMBER) ||
			((this.check(TokenType.MINUS) || this.check(TokenType.PLUS)) &&
				this.peekNext().type === TokenType.NUMBER)
		) {
			const sign =
				this.check(TokenType.MINUS) || this.check(TokenType.PLUS)
					? this.advance()
					: null;
			const numToken = this.consume(
				TokenType.NUMBER,
				"Expected number in pattern",
			);

			let value: ExprNode = {
				nodeType: "Constant",
				value: this.parseNumber(numToken.value),
				lineno: numToken.lineno,
				col_offset: numToken.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};

			if (sign) {
				value = {
					nodeType: "UnaryOp",
					op: { nodeType: sign.type === TokenType.MINUS ? "USub" : "UAdd" },
					operand: value,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			if (this.check(TokenType.PLUS) || this.check(TokenType.MINUS)) {
				const opToken = this.advance();
				const imagToken = this.consume(
					TokenType.NUMBER,
					"imaginary number required in complex literal",
				);
				const imagValue = this.parseNumber(imagToken.value);
				if (!(imagValue instanceof PyComplex)) {
					throw this.errorAt(
						imagToken,
						"imaginary number required in complex literal",
					);
				}

				value = {
					nodeType: "BinOp",
					left: value,
					op: { nodeType: opToken.type === TokenType.PLUS ? "Add" : "Sub" },
					right: {
						nodeType: "Constant",
						value: imagValue,
						lineno: imagToken.lineno,
						col_offset: imagToken.col_offset,
						end_lineno: this.previous().end_lineno,
						end_col_offset: this.previous().end_col_offset,
					},
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			return {
				nodeType: "MatchValue",
				value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// `True`/`False`/`None` are `MatchSingleton` patterns in CPython, not
		// `MatchValue` — `MatchValue` is reserved for literals whose equality
		// (`==`) is checked, while singletons are checked with `is`.
		const singletonType = this.peek().type;
		if (
			singletonType === TokenType.TRUE ||
			singletonType === TokenType.FALSE ||
			singletonType === TokenType.NONE
		) {
			this.advance();
			const value =
				singletonType === TokenType.TRUE
					? true
					: singletonType === TokenType.FALSE
						? false
						: null;

			return {
				nodeType: "MatchSingleton",
				value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		if (this.check(TokenType.STRING)) {
			// Parsed like any string atom, so implicit concatenation
			// (`case "a" "b":`), bytes, and prefixes behave the same.
			const value = this.parseConcatenatedStringLiteral();

			return {
				nodeType: "MatchValue",
				value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Wildcard pattern. `*_` is CPython's star-wildcard, represented as
		// `MatchStar(name=None)` just like `_` alone is `MatchAs(name=None)`
		// — the captured name is only set for `*rest` with a real name.
		if (this.match(TokenType.STAR)) {
			let name: string | undefined;
			if (this.check(TokenType.NAME)) {
				const nameToken = this.advance();
				if (nameToken.value !== "_") {
					name = nameToken.value;
				}
			}

			return {
				nodeType: "MatchStar",
				name,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		throw this.error("invalid syntax");
	}

	// ==== Expression parsers ====

	/**
	 * Parses a `named_expression`: a `test`, or a walrus `NAME := test`.
	 * CPython only allows an unparenthesized walrus in specific places
	 * (conditions, decorators, match subjects and guards, positional call
	 * arguments, display and comprehension elements, groups, and a lone
	 * subscript), so only those call this rather than {@link parseTest}.
	 * @returns The parsed expression, or a `NamedExpr` node.
	 * @throws {ParseError} On malformed syntax, or a walrus target that isn't a name.
	 */
	private parseNamedExpression(): ExprNode {
		const start = this.peek();
		return this.finishNamedExpression(start, this.parseTest());
	}

	/**
	 * Completes a {@link parseNamedExpression} once its leading `test` has been
	 * parsed: wraps it in a `NamedExpr` if a `:=` follows. Sites where a
	 * walrus is only valid in some continuations (a dict key or a slice
	 * bound must be parenthesized) parse the `test` first and decide.
	 * @param start The expression's first token, for the node position.
	 * @param expr The already-parsed `test`.
	 * @returns `expr`, or a `NamedExpr` assigning to it.
	 * @throws {ParseError} On malformed syntax, or a walrus target that isn't a name.
	 */
	private finishNamedExpression(start: Token, expr: ExprNode): ExprNode {
		if (!this.match(TokenType.COLONEQUAL)) return expr;
		if (expr.nodeType !== "Name") {
			throw this.error("cannot use assignment expressions with expression");
		}
		this.setContext(expr, this.createStore());
		const value = this.parseTest();
		return {
			nodeType: "NamedExpr",
			target: expr,
			value,
			lineno: start.lineno,
			col_offset: start.col_offset,
			end_lineno: this.previous().end_lineno,
			end_col_offset: this.previous().end_col_offset,
		};
	}

	/**
	 * Parses a `star_named_expression`: a `*expr`, or a {@link parseNamedExpression}
	 * (the form list/set/tuple display elements take).
	 * @returns The parsed expression.
	 * @throws {ParseError} On malformed syntax.
	 */
	private parseStarNamedExpression(): ExprNode {
		return this.check(TokenType.STAR)
			? this.parseTestOrStarred()
			: this.parseNamedExpression();
	}

	/**
	 * Parses a `test`: an or-test, optionally followed by a conditional
	 * expression (`X if COND else Y`).
	 * @returns The parsed expression, or an `IfExp` node.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseTest(): ExprNode {
		const start = this.peek();
		const expr = this.parseOrTest();

		if (this.match(TokenType.IF)) {
			const test = this.parseOrTest();
			this.consume(TokenType.ELSE, "Expected 'else' in conditional expression");
			const orelse = this.parseTest();

			return {
				nodeType: "IfExp",
				test,
				body: expr,
				orelse,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Finishes a positional call argument, recognizing a bare generator expression
	 * (`f(x for x in y)`, no parens needed for a lone argument). CPython
	 * treats the call's own `(` as this `GeneratorExp`'s opening paren in
	 * that case (grammar-wise it can only appear as the sole argument), so
	 * its position starts there rather than at the element expression.
	 * @param callParen The already-consumed `(` token of the enclosing call.
	 * @param expr The already-parsed argument (a `Starred` one too, since
	 * PEP 798 allows `f(*x for x in y)`).
	 * @returns The argument expression, or a `GeneratorExp` wrapping it.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseArgument(callParen: Token, expr: ExprNode): ExprNode {
		if (this.isComprehensionStart()) {
			const generators = this.parseComprehensions();
			if (this.check(TokenType.COMMA)) {
				throw this.error("Generator expression must be parenthesized");
			}

			return {
				nodeType: "GeneratorExp",
				elt: expr,
				generators,
				lineno: callParen.lineno,
				col_offset: callParen.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses an `or_test`: a `lambda` expression, or a chain of `and_test`s
	 * joined by `or` (collapsed into a single `BoolOp` when more than one).
	 * @returns The parsed expression.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseOrTest(): ExprNode {
		// Check for lambda expression first
		if (this.match(TokenType.LAMBDA)) {
			const start = this.previous();
			let args: Arguments;

			if (this.check(TokenType.COLON)) {
				// Lambda with no parameters
				args = {
					nodeType: "Arguments",
					posonlyargs: [],
					args: [],
					vararg: undefined,
					kwonlyargs: [],
					kw_defaults: [],
					kwarg: undefined,
					defaults: [],
				};
			} else {
				args = this.parseLambdaParameters();
			}

			this.consume(TokenType.COLON, "Expected ':' after lambda parameters");
			const body = this.parseTest();

			return {
				nodeType: "Lambda",
				args,
				body,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		const start = this.peek();
		const expr = this.parseAndTest();

		if (this.match(TokenType.OR)) {
			const values = [expr];

			do {
				values.push(this.parseAndTest());
			} while (this.match(TokenType.OR));

			return {
				nodeType: "BoolOp",
				op: { nodeType: "Or" },
				values,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses an `and_test`: a `not_test`, or a chain of `not_test`s joined by `and`
	 * (collapsed into a single `BoolOp` when more than one).
	 * @returns The parsed expression.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseAndTest(): ExprNode {
		const start = this.peek();
		const expr = this.parseNotTest();

		if (this.match(TokenType.AND)) {
			const values = [expr];

			do {
				values.push(this.parseNotTest());
			} while (this.match(TokenType.AND));

			return {
				nodeType: "BoolOp",
				op: { nodeType: "And" },
				values,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses a `not_test`: zero or more `not` unary operators applied to a
	 * comparison expression.
	 * @returns The parsed expression, wrapped in `UnaryOp`(`Not`) for each `not`.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseNotTest(): ExprNode {
		if (this.match(TokenType.NOT)) {
			const start = this.previous();
			const operand = this.parseNotTest();

			return {
				nodeType: "UnaryOp",
				op: { nodeType: "Not" },
				operand,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return this.parseComparison();
	}

	/**
	 * Parses a `comparison`: an expr optionally followed by a chain of
	 * comparison operators and operands, collapsed into a single `Compare`
	 * node (Python allows chained comparisons like `a < b < c`).
	 * @returns The parsed expression, or a `Compare` node.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseComparison(): ExprNode {
		const start = this.peek();
		const expr = this.parseExpr();

		if (this.matchComparison()) {
			const ops: CmpOpNode[] = [];
			const comparators: ExprNode[] = [];

			do {
				ops.push(this.parseCompOp());
				comparators.push(this.parseExpr());
			} while (this.matchComparison());

			return {
				nodeType: "Compare",
				left: expr,
				ops,
				comparators,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses an `expr` (the bitwise-or precedence level and below).
	 * @returns The parsed expression.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseExpr(): ExprNode {
		return this.parseOrExpr();
	}

	/**
	 * Parses a chain of `xor_expr`s joined by `|`, left-associative.
	 * @returns The parsed expression, or a `BinOp`(`BitOr`) chain.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseOrExpr(): ExprNode {
		const start = this.peek();
		let expr = this.parseXorExpr();

		while (this.match(TokenType.VBAR)) {
			const op: OperatorNode = { nodeType: "BitOr" };
			const right = this.parseXorExpr();

			expr = {
				nodeType: "BinOp",
				left: expr,
				op,
				right,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses a chain of `and_expr`s joined by `^`, left-associative.
	 * @returns The parsed expression, or a `BinOp`(`BitXor`) chain.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseXorExpr(): ExprNode {
		const start = this.peek();
		let expr = this.parseAndExpr();

		while (this.match(TokenType.CIRCUMFLEX)) {
			const op: OperatorNode = { nodeType: "BitXor" };
			const right = this.parseAndExpr();

			expr = {
				nodeType: "BinOp",
				left: expr,
				op,
				right,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses a chain of `shift_expr`s joined by `&`, left-associative.
	 * @returns The parsed expression, or a `BinOp`(`BitAnd`) chain.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseAndExpr(): ExprNode {
		const start = this.peek();
		let expr = this.parseShiftExpr();

		while (this.match(TokenType.AMPER)) {
			const op: OperatorNode = { nodeType: "BitAnd" };
			const right = this.parseShiftExpr();

			expr = {
				nodeType: "BinOp",
				left: expr,
				op,
				right,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses a chain of `arith_expr`s joined by `<<`/`>>`, left-associative.
	 * @returns The parsed expression, or a `BinOp`(`LShift`/`RShift`) chain.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseShiftExpr(): ExprNode {
		const start = this.peek();
		let expr = this.parseArithExpr();

		for (
			let opType = this.peek().type;
			opType === TokenType.LEFTSHIFT || opType === TokenType.RIGHTSHIFT;
			opType = this.peek().type
		) {
			this.advance();
			const op: OperatorNode =
				opType === TokenType.LEFTSHIFT
					? { nodeType: "LShift" }
					: { nodeType: "RShift" };
			const right = this.parseArithExpr();

			expr = {
				nodeType: "BinOp",
				left: expr,
				op,
				right,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses a chain of `term`s joined by `+`/`-`, left-associative.
	 * @returns The parsed expression, or a `BinOp`(`Add`/`Sub`) chain.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseArithExpr(): ExprNode {
		const start = this.peek();
		let expr = this.parseTerm();

		for (
			let opType = this.peek().type;
			opType === TokenType.PLUS || opType === TokenType.MINUS;
			opType = this.peek().type
		) {
			this.advance();
			const op: OperatorNode =
				opType === TokenType.PLUS ? { nodeType: "Add" } : { nodeType: "Sub" };
			const right = this.parseTerm();

			expr = {
				nodeType: "BinOp",
				left: expr,
				op,
				right,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses a chain of `factor`s joined by `*`, `@`, `/`, `//`, or `%`,
	 * left-associative.
	 * @returns The parsed expression, or a `BinOp` chain over these operators.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseTerm(): ExprNode {
		const start = this.peek();
		let expr = this.parseFactor();

		while (true) {
			const opType = this.peek().type;
			let op: OperatorNode;
			if (opType === TokenType.STAR) {
				op = { nodeType: "Mult" };
			} else if (opType === TokenType.AT) {
				op = { nodeType: "MatMult" };
			} else if (opType === TokenType.SLASH) {
				op = { nodeType: "Div" };
			} else if (opType === TokenType.DOUBLESLASH) {
				op = { nodeType: "FloorDiv" };
			} else if (opType === TokenType.PERCENT) {
				op = { nodeType: "Mod" };
			} else {
				break;
			}

			this.advance();
			const right = this.parseFactor();

			expr = {
				nodeType: "BinOp",
				left: expr,
				op,
				right,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses a `factor`: an `await` expression, a unary `+`/`-`/`~` applied
	 * (right-recursively) to another factor, or a power expression.
	 * @returns The parsed expression.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseFactor(): ExprNode {
		const opType = this.peek().type;
		if (
			opType === TokenType.PLUS ||
			opType === TokenType.MINUS ||
			opType === TokenType.TILDE
		) {
			const start = this.advance();
			let op: UnaryOpNode;

			if (opType === TokenType.PLUS) {
				op = { nodeType: "UAdd" };
			} else if (opType === TokenType.MINUS) {
				op = { nodeType: "USub" };
			} else {
				op = { nodeType: "Invert" };
			}

			const operand = this.parseFactor();

			return {
				nodeType: "UnaryOp",
				op,
				operand,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return this.parsePower();
	}

	/**
	 * Parses a `power`: an `await_primary` (an atom-with-trailers, optionally
	 * awaited), optionally raised to a right-associative `**` exponent.
	 * `await` binds tighter than `**` (`await x ** 2` is `(await x) ** 2`)
	 * and applies only to a primary, never to a unary operation or another
	 * `await`, matching CPython's grammar.
	 * @returns The parsed expression, or a `BinOp`(`Pow`) node.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parsePower(): ExprNode {
		const start = this.peek();
		const awaited = this.match(TokenType.AWAIT);
		let expr = this.parseAtomWithTrailers();
		if (awaited) {
			expr = {
				nodeType: "Await",
				value: expr,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		if (this.match(TokenType.DOUBLESTAR)) {
			const op: OperatorNode = { nodeType: "Pow" };
			const right = this.parseFactor(); // Right associative

			expr = {
				nodeType: "BinOp",
				left: expr,
				op,
				right,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	/**
	 * Parses an atom followed by zero or more trailers: attribute access
	 * (`.name`), subscription (`[...]`), or call (`(...)`).
	 * @returns The parsed expression, wrapped in `Attribute`/`Subscript`/`Call` per trailer.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseAtomWithTrailers(): ExprNode {
		// A parenthesized atom is "transparent": the atom itself keeps its
		// inner expression's own position (e.g. `(x)` alone reports `x`'s
		// column, not the paren's), matching CPython. But a trailer chain
		// built on top of one (`(x).attr`, `(x)()`, `(x)[0]`) must start at
		// the opening paren instead — also matching CPython. `baseLineno`/
		// `baseColOffset` track the correct start for the *next* trailer,
		// diverging from `expr`'s own position only for the first trailer
		// applied directly to a parenthesized atom.
		const parenStart = this.check(TokenType.LPAR) ? this.peek() : null;
		const expr = this.parseAtom();
		let baseLineno = expr.lineno;
		let baseColOffset = expr.col_offset;
		if (parenStart) {
			baseLineno = parenStart.lineno;
			baseColOffset = parenStart.col_offset;
		}

		let result = expr;

		// Handle subscripts, attributes, and function calls
		while (true) {
			if (this.match(TokenType.DOT)) {
				const attr = this.consume(
					TokenType.NAME,
					"Expected attribute name",
				).value;
				result = {
					nodeType: "Attribute",
					value: result,
					attr,
					ctx: this.createLoad(),
					lineno: baseLineno,
					col_offset: baseColOffset || 0,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
				baseLineno = result.lineno;
				baseColOffset = result.col_offset;
			} else if (this.match(TokenType.LSQB)) {
				const slice = this.parseSubscriptList();
				this.consume(TokenType.RSQB, "Expected ']'");
				result = {
					nodeType: "Subscript",
					value: result,
					slice,
					ctx: this.createLoad(),
					lineno: baseLineno,
					col_offset: baseColOffset || 0,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
				baseLineno = result.lineno;
				baseColOffset = result.col_offset;
			} else if (this.match(TokenType.LPAR)) {
				// Function call
				const callParen = this.previous();
				const args: ExprNode[] = [];
				const keywords: Keyword[] = [];
				let sawKeywordArg = false;
				let sawDoubleStarUnpack = false;

				if (!this.check(TokenType.RPAR)) {
					do {
						if (this.check(TokenType.RPAR)) break;

						// Check for keyword arguments
						if (this.check(TokenType.NAME) && this.checkNext(TokenType.EQUAL)) {
							const argStart = this.peek();
							const argName = this.advance().value;
							this.advance(); // consume '='
							const value = this.parseTest();
							keywords.push({
								nodeType: "Keyword",
								arg: argName,
								value,
								lineno: argStart.lineno,
								col_offset: argStart.col_offset,
								end_lineno: this.previous().end_lineno,
								end_col_offset: this.previous().end_col_offset,
							});
							sawKeywordArg = true;
						} else if (this.check(TokenType.DOUBLESTAR)) {
							// **kwargs
							const argStart = this.peek();
							this.advance();
							const value = this.parseTest();
							keywords.push({
								nodeType: "Keyword",
								arg: undefined,
								value,
								lineno: argStart.lineno,
								col_offset: argStart.col_offset,
								end_lineno: this.previous().end_lineno,
								end_col_offset: this.previous().end_col_offset,
							});
							sawDoubleStarUnpack = true;
						} else if (this.check(TokenType.STAR)) {
							// *args
							if (sawDoubleStarUnpack) {
								throw this.error(
									"iterable argument unpacking follows keyword argument unpacking",
								);
							}
							const argStart = this.peek();
							this.advance();
							const value = this.parseTest();
							const starred: ExprNode = {
								nodeType: "Starred",
								value,
								ctx: this.createLoad(),
								lineno: argStart.lineno,
								col_offset: argStart.col_offset,
								end_lineno: this.previous().end_lineno,
								end_col_offset: this.previous().end_col_offset,
							};
							args.push(this.parseArgument(callParen, starred));
						} else {
							if (sawDoubleStarUnpack) {
								throw this.error(
									"positional argument follows keyword argument unpacking",
								);
							}
							if (sawKeywordArg) {
								throw this.error(
									"positional argument follows keyword argument",
								);
							}
							args.push(
								this.parseArgument(callParen, this.parseNamedExpression()),
							);
						}
					} while (this.match(TokenType.COMMA));
				}

				this.consume(TokenType.RPAR, "Expected ')' after arguments");
				const closeParen = this.previous();

				// A bare generator expression's implicit parens are the
				// call's own — extend it through the just-consumed `)`
				// (`parseArgument` could only stamp its start; the end
				// wasn't known until now). Recognized by its start matching
				// `callParen` exactly, which only happens via that path: an
				// explicitly-parenthesized generator argument's position
				// always starts at its own (later) paren instead.
				const bareGenerator = args.find(
					(arg) =>
						arg.nodeType === "GeneratorExp" &&
						arg.lineno === callParen.lineno &&
						arg.col_offset === callParen.col_offset,
				);
				if (bareGenerator) {
					// Unparenthesized, it can only be the call's sole argument.
					if (args.length + keywords.length > 1) {
						throw this.errorAt(
							callParen,
							"Generator expression must be parenthesized",
						);
					}
					bareGenerator.end_lineno = closeParen.end_lineno;
					bareGenerator.end_col_offset = closeParen.end_col_offset;
				}

				result = {
					nodeType: "Call",
					func: result,
					args,
					keywords,
					lineno: baseLineno,
					col_offset: baseColOffset || 0,
					end_lineno: closeParen.end_lineno,
					end_col_offset: closeParen.end_col_offset,
				};
				baseLineno = result.lineno;
				baseColOffset = result.col_offset;
			} else {
				break;
			}
		}

		return result;
	}

	/**
	 * Parses a `yield_expr` (`yield [star_expressions]` or `yield from
	 * expression`), starting at the `yield` keyword. CPython only allows one
	 * as a whole expression statement, an assignment's value, the sole
	 * content of parentheses, or an f-string field, so callers check for
	 * `yield` in exactly those places rather than it being an atom.
	 * @returns The parsed `Yield` or `YieldFrom` node.
	 * @throws {ParseError} On malformed syntax.
	 */
	private parseYieldExpr(): ExprNode {
		const start = this.advance();
		if (this.match(TokenType.FROM)) {
			const value = this.parseTest();
			return {
				nodeType: "YieldFrom",
				value,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}
		let value: ExprNode | undefined;
		if (
			!this.check(TokenType.NEWLINE) &&
			!this.check(TokenType.SEMI) &&
			!this.check(TokenType.RPAR) &&
			!this.check(TokenType.RBRACE) &&
			!this.check(TokenType.EQUAL) &&
			!this.isAtEnd()
		) {
			value = this.parseTestListWithStar();
		}
		return {
			nodeType: "Yield",
			value,
			lineno: start.lineno,
			col_offset: start.col_offset,
			end_lineno: this.previous().end_lineno,
			end_col_offset: this.previous().end_col_offset,
		};
	}

	/**
	 * Parses `yield_expr | star_expressions`: the forms an expression
	 * statement, an assignment's value, and an f-string field take.
	 * @returns The parsed expression.
	 * @throws {ParseError} On malformed syntax.
	 */
	private parseYieldOrStarExpressions(): ExprNode {
		return this.check(TokenType.YIELD)
			? this.parseYieldExpr()
			: this.parseTestListWithStar();
	}

	/**
	 * Parses an `atom`: the base case of the expression grammar — names,
	 * numeric/string/f-string/boolean/`None`/ellipsis literals, parenthesized
	 * expressions (including a parenthesized `yield`), tuples, and list/dict/
	 * set displays and comprehensions.
	 * @returns The parsed atomic expression node.
	 * @throws {ParseError} On malformed or unrecognized atom syntax.
	 */
	private parseAtom(): ExprNode {
		const start = this.peek();

		switch (start.type) {
			case TokenType.NAME: {
				this.advance();
				return {
					nodeType: "Name",
					id: start.value,
					ctx: this.createLoad(),
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: start.end_lineno,
					end_col_offset: start.end_col_offset,
				};
			}
			case TokenType.NUMBER: {
				this.advance();
				return {
					nodeType: "Constant",
					value: this.parseNumber(start.value),
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: start.end_lineno,
					end_col_offset: start.end_col_offset,
				};
			}
			case TokenType.STRING:
				return this.parseConcatenatedStringLiteral();
			case TokenType.TRUE:
				this.advance();
				return {
					nodeType: "Constant",
					value: true,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: start.end_lineno,
					end_col_offset: start.end_col_offset,
				};
			case TokenType.FALSE:
				this.advance();
				return {
					nodeType: "Constant",
					value: false,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: start.end_lineno,
					end_col_offset: start.end_col_offset,
				};
			case TokenType.NONE:
				this.advance();
				return {
					nodeType: "Constant",
					value: null,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: start.end_lineno,
					end_col_offset: start.end_col_offset,
				};
			case TokenType.ELLIPSIS:
				this.advance();
				return {
					nodeType: "Constant",
					value: "...", // Ellipsis representation
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: start.end_lineno,
					end_col_offset: start.end_col_offset,
				};
			case TokenType.LPAR: {
				this.advance();
				if (this.match(TokenType.RPAR)) {
					// Empty tuple
					return {
						nodeType: "Tuple",
						elts: [],
						ctx: this.createLoad(),
						lineno: start.lineno,
						col_offset: start.col_offset,
						end_lineno: this.previous().end_lineno,
						end_col_offset: this.previous().end_col_offset,
					};
				}

				if (this.check(TokenType.YIELD)) {
					const yieldExpr = this.parseYieldExpr();
					this.consume(TokenType.RPAR, "Expected ')' after yield expression");
					return yieldExpr;
				}

				const expr = this.check(TokenType.STAR)
					? this.parseTestOrStarred(true)
					: this.parseNamedExpression();
				if (expr.nodeType === "Starred" && this.check(TokenType.RPAR)) {
					throw this.error("cannot use starred expression here");
				}

				// Check for generator expression
				if (this.isComprehensionStart()) {
					const generators = this.parseComprehensions();
					this.consume(
						TokenType.RPAR,
						"Expected ')' after generator expression",
					);

					return {
						nodeType: "GeneratorExp",
						elt: expr,
						generators,
						lineno: start.lineno,
						col_offset: start.col_offset,
						end_lineno: this.previous().end_lineno,
						end_col_offset: this.previous().end_col_offset,
					};
				}

				// Check for tuple
				if (this.match(TokenType.COMMA)) {
					const elts = [expr];

					while (!this.check(TokenType.RPAR) && !this.isAtEnd()) {
						elts.push(this.parseStarNamedExpression());
						if (!this.match(TokenType.COMMA)) break;
					}

					this.consume(TokenType.RPAR, "Expected ')' after tuple");
					return {
						nodeType: "Tuple",
						elts,
						ctx: this.createLoad(),
						lineno: start.lineno,
						col_offset: start.col_offset,
						end_lineno: this.previous().end_lineno,
						end_col_offset: this.previous().end_col_offset,
					};
				}

				this.consume(TokenType.RPAR, "Expected ')' after expression");
				return expr;
			}
			case TokenType.LSQB:
				this.advance();
				return this.parseListOrListComp(start);
			case TokenType.LBRACE:
				this.advance();
				return this.parseDictOrSetOrComp(start);
			default:
				throw this.error("Unexpected token in expression");
		}
	}

	// ==== Helper parsers ====

	/**
	 * Parses a `suite`: either an indented block of statements following a
	 * `:` and `NEWLINE`, or a single simple statement on the same line as
	 * the `:`. When `includeComments` is enabled, standalone comments are
	 * threaded into the returned list and inline comments are attached to
	 * the preceding statement's `inlineComment`.
	 * @returns The list of parsed statements (and comment nodes, if enabled).
	 * @throws {ParseError} If the block is not properly indented/dedented.
	 */
	private parseSuite(): StmtNode[] {
		this.trailingSemicolonSuiteEnd = undefined;
		if (this.match(TokenType.NEWLINE)) {
			// Skip any additional newlines before the indent
			while (this.match(TokenType.NEWLINE)) {
				// Continue skipping newlines
			}

			if (!this.match(TokenType.INDENT)) {
				throw this.error("Expected indented block");
			}

			const stmts: StmtNode[] = [];

			while (!this.check(TokenType.DEDENT) && !this.isAtEnd()) {
				if (this.match(TokenType.NEWLINE)) {
					continue;
				}

				// See the note in parseFileInput: comments collected here via
				// peek() are always standalone, since an inline comment is
				// always drained by the post-statement handling below first.
				if (this.includeComments && this.pendingComments.length > 0) {
					stmts.push(...this.pendingComments);
					this.pendingComments = [];
				}

				const stmt = this.parseStatement();
				if (stmt) {
					stmts.push(stmt);

					// Comments collected while parsing `stmt` are usually
					// inline with it, but a standalone comment can also
					// surface here, bubbled up from a just-closed nested
					// suite; see the note in parseFileInput.
					if (this.includeComments && this.pendingComments.length > 0) {
						for (const comment of this.pendingComments) {
							if (comment.inline) {
								if (!stmt.inlineComment) {
									stmt.inlineComment = comment;
								}
							} else {
								stmts.push(comment);
							}
						}
						this.pendingComments = [];
					}
				}
			}

			this.consume(TokenType.DEDENT, "Expected dedent to close block");

			return stmts;
		} else {
			// One or more `;`-separated simple statements on the same line
			// as the `:` (`simple_stmts: simple_stmt (';' simple_stmt)*
			// [';'] NEWLINE`) — e.g. `if a: b = 1; del c`. `parseSmallStmt`
			// only parses a single one; loop here rather than delegating to
			// `parseSimpleStmt` (which is for the *file/block*-level
			// statement loop, where the next `;`-separated small_stmt is
			// picked up by that loop's next iteration — a single-line suite
			// has no such outer loop of its own).
			const stmts: StmtNode[] = [];
			while (true) {
				const stmt = this.parseSmallStmt();
				if (stmt) stmts.push(stmt);
				if (!this.match(TokenType.SEMI)) break;
				if (this.check(TokenType.NEWLINE) || this.isAtEnd()) {
					// Trailing `;`: CPython extends the enclosing compound
					// statement's end position past it (see
					// `trailingSemicolonSuiteEnd`'s docstring).
					const semi = this.previous();
					this.trailingSemicolonSuiteEnd = {
						lineno: semi.end_lineno,
						col_offset: semi.end_col_offset,
					};
					break;
				}
			}

			if (
				!this.check(TokenType.NEWLINE) &&
				!this.check(TokenType.DEDENT) &&
				!this.isAtEnd()
			) {
				throw this.error("invalid syntax");
			}

			// Blank/comment-only lines between a single-line suite and a
			// following clause (`elif`/`else`/`except`/`finally`) aren't
			// skipped just by consuming this line's own `NEWLINE`, unlike
			// the block-body path above, which already consumes them while
			// scanning for the closing `DEDENT`. Skip them here too so both
			// paths leave the same token position behind for the caller's
			// follow-up clause check.
			while (this.match(TokenType.NEWLINE)) {
				// Continue skipping blank/comment-only lines.
			}
			return stmts;
		}
	}

	/**
	 * Parses a `def`/`class`-style parameter list: positional-only args
	 * (before `/`), regular args, `*args`/bare `*`, keyword-only args, and
	 * `**kwargs`, each with optional annotations and defaults.
	 * @returns The parsed `Arguments` node.
	 * @throws {ParseError} On malformed parameter syntax.
	 */
	private parseParameters(): Arguments {
		const posonlyargs: Arg[] = [];
		const args: Arg[] = [];
		let vararg: Arg | undefined;
		const kwonlyargs: Arg[] = [];
		const kw_defaults: (ExprNode | null)[] = [];
		let kwarg: Arg | undefined;
		const defaults: ExprNode[] = [];

		let seenStar = false;
		let seenSlash = false;
		let bareStarPending = false;
		let defaultSeen = false;

		if (!this.check(TokenType.RPAR)) {
			do {
				if (kwarg) {
					throw this.error("arguments cannot follow var-keyword argument");
				}

				if (this.match(TokenType.SLASH)) {
					// Positional-only separator
					if (seenStar) {
						throw this.error("/ must be ahead of *");
					}
					if (seenSlash) {
						throw this.error("/ may appear only once");
					}
					if (args.length === 0) {
						throw this.error("at least one argument must precede /");
					}
					seenSlash = true;
					// Move all current args to posonlyargs
					posonlyargs.push(...args);
					args.length = 0;
				} else if (this.match(TokenType.STAR)) {
					if (seenStar) {
						throw this.error("* argument may appear only once");
					}
					seenStar = true;
					bareStarPending = true;

					if (this.check(TokenType.NAME)) {
						bareStarPending = false;
						const nameToken = this.advance();
						const name = nameToken.value;
						let annotation: ExprNode | undefined;

						if (this.match(TokenType.COLON)) {
							annotation = this.parseTestOrStarred();
						}

						vararg = {
							nodeType: "Arg",
							arg: name,
							annotation,
							lineno: nameToken.lineno,
							col_offset: nameToken.col_offset,
							end_lineno: this.previous().end_lineno,
							end_col_offset: this.previous().end_col_offset,
						};
					}
					// After *, all following params are keyword-only
				} else if (this.match(TokenType.DOUBLESTAR)) {
					const nameToken = this.consume(
						TokenType.NAME,
						"Expected parameter name",
					);
					const name = nameToken.value;
					let annotation: ExprNode | undefined;

					if (this.match(TokenType.COLON)) {
						annotation = this.parseTestOrStarred();
					}

					kwarg = {
						nodeType: "Arg",
						arg: name,
						annotation,
						lineno: nameToken.lineno,
						col_offset: nameToken.col_offset,
						end_lineno: this.previous().end_lineno,
						end_col_offset: this.previous().end_col_offset,
					};
				} else {
					const nameToken = this.consume(
						TokenType.NAME,
						"Expected parameter name",
					);
					const name = nameToken.value;
					let annotation: ExprNode | undefined;

					if (this.match(TokenType.COLON)) {
						annotation = this.parseTestOrStarred();
					}

					// The arg node's own end excludes any default value
					// (CPython positions the default separately in
					// `defaults`/`kw_defaults`), so its end must be captured
					// here, before the default is parsed.
					const argEndToken = this.previous();

					let defaultValue: ExprNode | undefined;
					if (this.match(TokenType.EQUAL)) {
						defaultValue = this.parseTest();
					}

					const arg: Arg = {
						nodeType: "Arg",
						arg: name,
						annotation,
						lineno: nameToken.lineno,
						col_offset: nameToken.col_offset,
						end_lineno: argEndToken.end_lineno,
						end_col_offset: argEndToken.end_col_offset,
					};

					if (seenStar) {
						// After *, these are keyword-only
						bareStarPending = false;
						kwonlyargs.push(arg);
						kw_defaults.push(defaultValue || null);
					} else {
						// Regular positional arguments
						if (defaultValue) {
							defaultSeen = true;
						} else if (defaultSeen) {
							throw this.error(
								"parameter without a default follows parameter with a default",
							);
						}
						args.push(arg);
						if (defaultValue) {
							defaults.push(defaultValue);
						}
					}
				}
			} while (this.match(TokenType.COMMA) && !this.check(TokenType.RPAR));
		}

		if (bareStarPending) {
			throw this.error("named arguments must follow bare *");
		}

		return {
			nodeType: "Arguments",
			posonlyargs,
			args,
			vararg,
			kwonlyargs,
			kw_defaults,
			kwarg,
			defaults,
		};
	}

	/**
	 * Parses a `lambda`'s (unannotated) parameter list: positional-only args
	 * (before `/`), regular args, `*args`/bare `*`, keyword-only args, and
	 * `**kwargs`, each with an optional default (no annotations, since
	 * lambda parameters can't be annotated).
	 * @returns The parsed `Arguments` node.
	 * @throws {ParseError} On malformed parameter syntax.
	 */
	private parseLambdaParameters(): Arguments {
		const posonlyargs: Arg[] = [];
		const args: Arg[] = [];
		let vararg: Arg | undefined;
		const kwonlyargs: Arg[] = [];
		const kw_defaults: (ExprNode | null)[] = [];
		let kwarg: Arg | undefined;
		const defaults: ExprNode[] = [];

		let seenStar = false;
		let seenSlash = false;
		let bareStarPending = false;
		let defaultSeen = false;

		do {
			if (kwarg) {
				throw this.error("arguments cannot follow var-keyword argument");
			}

			if (this.match(TokenType.SLASH)) {
				// Positional-only separator
				if (seenStar) {
					throw this.error("/ must be ahead of *");
				}
				if (seenSlash) {
					throw this.error("/ may appear only once");
				}
				if (args.length === 0) {
					throw this.error("at least one argument must precede /");
				}
				seenSlash = true;
				posonlyargs.push(...args);
				args.length = 0;
			} else if (this.match(TokenType.STAR)) {
				if (seenStar) {
					throw this.error("* argument may appear only once");
				}
				seenStar = true;
				bareStarPending = true;

				if (this.check(TokenType.NAME)) {
					bareStarPending = false;
					const nameToken = this.advance();
					vararg = {
						nodeType: "Arg",
						arg: nameToken.value,
						annotation: undefined,
						lineno: nameToken.lineno,
						col_offset: nameToken.col_offset,
						end_lineno: nameToken.end_lineno,
						end_col_offset: nameToken.end_col_offset,
					};
				}
				// After *, all following params are keyword-only
			} else if (this.match(TokenType.DOUBLESTAR)) {
				const nameToken = this.consume(
					TokenType.NAME,
					"Expected parameter name",
				);

				kwarg = {
					nodeType: "Arg",
					arg: nameToken.value,
					annotation: undefined,
					lineno: nameToken.lineno,
					col_offset: nameToken.col_offset,
					end_lineno: nameToken.end_lineno,
					end_col_offset: nameToken.end_col_offset,
				};
			} else {
				const nameToken = this.consume(
					TokenType.NAME,
					"Expected parameter name",
				);

				let defaultValue: ExprNode | undefined;
				if (this.match(TokenType.EQUAL)) {
					defaultValue = this.parseTest();
				}

				const arg: Arg = {
					nodeType: "Arg",
					arg: nameToken.value,
					annotation: undefined,
					lineno: nameToken.lineno,
					col_offset: nameToken.col_offset,
					end_lineno: nameToken.end_lineno,
					end_col_offset: nameToken.end_col_offset,
				};

				if (seenStar) {
					// After *, these are keyword-only
					bareStarPending = false;
					kwonlyargs.push(arg);
					kw_defaults.push(defaultValue || null);
				} else {
					// Regular positional arguments
					if (defaultValue) {
						defaultSeen = true;
					} else if (defaultSeen) {
						throw this.error(
							"parameter without a default follows parameter with a default",
						);
					}
					args.push(arg);
					if (defaultValue) {
						defaults.push(defaultValue);
					}
				}
			}
		} while (this.match(TokenType.COMMA) && !this.check(TokenType.COLON));

		if (bareStarPending) {
			throw this.error("named arguments must follow bare *");
		}

		return {
			nodeType: "Arguments",
			posonlyargs,
			args,
			vararg,
			kwonlyargs,
			kw_defaults,
			kwarg,
			defaults,
		};
	}

	/**
	 * Parses one `exprlist` element: `expr`, or `'*' expr` (a starred
	 * target, e.g. the `*data` in `for label, *data in x:`).
	 * @returns The parsed expression, or a `Starred` node.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseExprOrStarred(): ExprNode {
		if (this.match(TokenType.STAR)) {
			const start = this.previous();
			const value = this.parseExpr();
			return {
				nodeType: "Starred",
				value,
				ctx: this.createLoad(),
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}
		return this.parseExpr();
	}

	/**
	 * Parses an `exprlist` (the `for`/comprehension assignment-target form):
	 * a single expr, or a comma-separated sequence collapsed into a `Tuple`,
	 * stopping before a trailing `in`. Every `Name`/`Attribute`/`Subscript`/
	 * `Starred`/`List`/`Tuple` in the result (recursively) is given `Store`
	 * context, matching CPython's target semantics.
	 * @returns The single expression, or a `Tuple` node.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseExprList(): ExprNode {
		const start = this.peek();
		const expr = this.parseExprOrStarred();
		let result: ExprNode;

		if (this.match(TokenType.COMMA)) {
			const elts = [expr];

			if (!this.check(TokenType.IN)) {
				elts.push(this.parseExprOrStarred());
				while (this.match(TokenType.COMMA)) {
					if (this.check(TokenType.IN)) break;
					elts.push(this.parseExprOrStarred());
				}
			}

			result = {
				nodeType: "Tuple",
				elts,
				ctx: this.createStore(),
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		} else {
			result = expr;
		}

		this.validateAssignmentTarget(result);
		this.setContext(result, this.createStore());
		return result;
	}

	/**
	 * Parses a comma-separated list of subscripts inside `[...]`, collapsing
	 * multiple entries into a `Tuple` (used for multi-dimensional indexing).
	 * @returns The single subscript expression, or a `Tuple` node.
	 * @throws {ParseError} On malformed subscript syntax.
	 */
	private parseSubscriptList(): ExprNode {
		const start = this.peek();
		const first = this.parseSubscript();

		// A lone starred subscript (`x[*Ts]`) is still a tuple of one item.
		if (first.nodeType === "Starred" && !this.check(TokenType.COMMA)) {
			return {
				nodeType: "Tuple",
				elts: [first],
				ctx: this.createLoad(),
				lineno: first.lineno,
				col_offset: first.col_offset,
				end_lineno: first.end_lineno,
				end_col_offset: first.end_col_offset,
			};
		}

		if (this.match(TokenType.COMMA)) {
			const elts = [first];

			if (!this.check(TokenType.RSQB)) {
				elts.push(this.parseSubscript());
				while (this.match(TokenType.COMMA)) {
					if (this.check(TokenType.RSQB)) break;
					elts.push(this.parseSubscript());
				}
			}

			return {
				nodeType: "Tuple",
				elts,
				ctx: this.createLoad(),
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return first;
	}

	/**
	 * Parses a single subscript entry: a plain index expression, or a
	 * `lower:upper:step` slice (any part may be omitted).
	 * @returns The parsed index expression, or a `Slice` node.
	 * @throws {ParseError} On malformed subscript syntax.
	 */
	private parseSubscript(): ExprNode {
		// `*expr` takes a full expression (`x[*a or b]`) and can't start a slice.
		if (this.match(TokenType.STAR)) {
			const star = this.previous();
			const value = this.parseTest();
			return {
				nodeType: "Starred",
				value,
				ctx: this.createLoad(),
				lineno: star.lineno,
				col_offset: star.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		if (this.match(TokenType.COLON)) {
			// Slice with no lower bound
			const colon = this.previous();
			let upper: ExprNode | undefined;
			let step: ExprNode | undefined;

			if (
				!this.check(TokenType.COLON) &&
				!this.check(TokenType.RSQB) &&
				!this.check(TokenType.COMMA)
			) {
				upper = this.parseTest();
			}

			if (this.match(TokenType.COLON)) {
				if (!this.check(TokenType.RSQB) && !this.check(TokenType.COMMA)) {
					step = this.parseTest();
				}
			}

			return {
				nodeType: "Slice",
				lower: undefined,
				upper,
				step,
				lineno: colon.lineno,
				col_offset: colon.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		const firstStart = this.peek();
		const firstTest = this.parseTest();

		// A slice bound is a plain `expression` (only a parenthesized walrus),
		// while a lone subscript may be a bare walrus.
		if (this.match(TokenType.COLON)) {
			// Slice
			let upper: ExprNode | undefined;
			let step: ExprNode | undefined;

			if (
				!this.check(TokenType.COLON) &&
				!this.check(TokenType.RSQB) &&
				!this.check(TokenType.COMMA)
			) {
				upper = this.parseTest();
			}

			if (this.match(TokenType.COLON)) {
				if (!this.check(TokenType.RSQB) && !this.check(TokenType.COMMA)) {
					step = this.parseTest();
				}
			}

			return {
				nodeType: "Slice",
				lower: firstTest,
				upper,
				step,
				lineno: firstStart.lineno,
				col_offset: firstStart.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		const named = this.finishNamedExpression(firstStart, firstTest);
		if (named !== firstTest && this.check(TokenType.COLON)) {
			throw this.error("invalid syntax");
		}
		return named;
	}

	/**
	 * Parses the contents of a `[...]` display after the opening bracket has
	 * been consumed: an empty list, a list comprehension, or a regular
	 * (possibly starred) element list.
	 * @param start Token of the already-consumed `[`, used for node position.
	 * @returns The parsed `List` or `ListComp` node.
	 * @throws {ParseError} On malformed list syntax.
	 */
	private parseListOrListComp(start: Token): ExprNode {
		if (this.match(TokenType.RSQB)) {
			// Empty list
			return {
				nodeType: "List",
				elts: [],
				ctx: this.createLoad(),
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		const first = this.parseStarNamedExpression();

		// Check for list comprehension (PEP 798 allows a `*expr` element)
		if (this.isComprehensionStart()) {
			const generators = this.parseComprehensions();
			this.consume(TokenType.RSQB, "Expected ']' after list comprehension");

			return {
				nodeType: "ListComp",
				elt: first,
				generators,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		// Regular list
		const elts = [first];
		while (this.match(TokenType.COMMA)) {
			if (this.check(TokenType.RSQB)) break;
			elts.push(this.parseStarNamedExpression());
		}

		this.consume(TokenType.RSQB, "Expected ']' after list");

		return {
			nodeType: "List",
			elts,
			ctx: this.createLoad(),
			lineno: start.lineno,
			col_offset: start.col_offset,
			end_lineno: this.previous().end_lineno,
			end_col_offset: this.previous().end_col_offset,
		};
	}

	/**
	 * Parses the contents of a `{...}` display after the opening brace has
	 * been consumed: an empty dict, a dict/dict-comprehension (`key: value`),
	 * or a set/set-comprehension.
	 * @param start Token of the already-consumed `{`, used for node position.
	 * @returns The parsed `Dict`, `DictComp`, `Set`, or `SetComp` node.
	 * @throws {ParseError} On malformed dict/set syntax.
	 */
	private parseDictOrSetOrComp(start: Token): ExprNode {
		if (this.match(TokenType.RBRACE)) {
			// Empty dict
			return {
				nodeType: "Dict",
				keys: [],
				values: [],
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		if (this.match(TokenType.DOUBLESTAR)) {
			const firstValue = this.parseUnpackingHead();

			// PEP 798 dict comprehension unpacking (`{**d for d in ds}`):
			// CPython records the unpacked expression as `key`, with no `value`.
			if (this.isComprehensionStart()) {
				const generators = this.parseComprehensions();
				this.consume(TokenType.RBRACE, "Expected '}' after dict comprehension");
				return {
					nodeType: "DictComp",
					key: firstValue,
					generators,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			const keys: (ExprNode | null)[] = [null];
			const values = [firstValue];

			while (this.match(TokenType.COMMA)) {
				if (this.check(TokenType.RBRACE)) break; // Handle trailing comma
				if (this.match(TokenType.DOUBLESTAR)) {
					keys.push(null);
					values.push(this.parseOrExpr());
				} else {
					keys.push(this.parseTest());
					this.consume(TokenType.COLON, "Expected ':' in dictionary");
					values.push(this.parseTest());
				}
			}

			this.consume(TokenType.RBRACE, "Expected '}' after dictionary");

			return {
				nodeType: "Dict",
				keys,
				values,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		if (this.check(TokenType.STAR)) {
			// A set starting with a `*expr` unpacking (`{*a, *b}`). Can only
			// ever be a set — a dict key is never starred — so this skips
			// straight past the dict-vs-set disambiguation below.
			const elts = [this.parseTestOrStarred()];
			if (this.isComprehensionStart()) {
				return this.finishSetComp(start, elts[0]);
			}
			while (this.match(TokenType.COMMA)) {
				if (this.check(TokenType.RBRACE)) break;
				elts.push(this.parseStarNamedExpression());
			}

			this.consume(TokenType.RBRACE, "Expected '}' after set");

			return {
				nodeType: "Set",
				elts,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		const firstStart = this.peek();
		const firstTest = this.parseTest();

		// A dict key is a plain `expression` (only a parenthesized walrus),
		// while a set element may be a bare walrus.
		const first = this.check(TokenType.COLON)
			? firstTest
			: this.finishNamedExpression(firstStart, firstTest);
		if (first !== firstTest && this.check(TokenType.COLON)) {
			throw this.error("invalid syntax");
		}

		if (this.match(TokenType.COLON)) {
			// Dictionary
			const firstValue = this.parseTest();

			// Check for dict comprehension
			if (this.isComprehensionStart()) {
				const generators = this.parseComprehensions();
				this.consume(TokenType.RBRACE, "Expected '}' after dict comprehension");

				return {
					nodeType: "DictComp",
					key: first,
					value: firstValue,
					generators,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
			}

			// Regular dictionary
			const keys: (ExprNode | null)[] = [first];
			const values = [firstValue];

			while (this.match(TokenType.COMMA)) {
				if (this.check(TokenType.RBRACE)) break; // Handle trailing comma
				if (this.match(TokenType.DOUBLESTAR)) {
					keys.push(null);
					values.push(this.parseOrExpr());
				} else {
					keys.push(this.parseTest());
					this.consume(TokenType.COLON, "Expected ':' in dictionary");
					values.push(this.parseTest());
				}
			}

			this.consume(TokenType.RBRACE, "Expected '}' after dictionary");

			return {
				nodeType: "Dict",
				keys,
				values,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		} else {
			// Set
			// Check for set comprehension
			if (this.isComprehensionStart()) {
				return this.finishSetComp(start, first);
			}

			// Regular set
			const elts = [first];
			while (this.match(TokenType.COMMA)) {
				if (this.check(TokenType.RBRACE)) break;
				elts.push(this.parseStarNamedExpression());
			}

			this.consume(TokenType.RBRACE, "Expected '}' after set");

			return {
				nodeType: "Set",
				elts,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}
	}

	/**
	 * Parses a set comprehension's clauses and closing `}` once its element
	 * (which PEP 798 allows to be a `*expr`) has been parsed.
	 * @param start Token of the already-consumed `{`, used for node position.
	 * @param elt The comprehension's element expression.
	 * @returns The parsed `SetComp` node.
	 * @throws {ParseError} On malformed comprehension syntax.
	 */
	private finishSetComp(start: Token, elt: ExprNode): ExprNode {
		const generators = this.parseComprehensions();
		this.consume(TokenType.RBRACE, "Expected '}' after set comprehension");
		return {
			nodeType: "SetComp",
			elt,
			generators,
			lineno: start.lineno,
			col_offset: start.col_offset,
			end_lineno: this.previous().end_lineno,
			end_col_offset: this.previous().end_col_offset,
		};
	}

	/**
	 * Whether the parser is at the start of a comprehension clause: `for`,
	 * or `async for`.
	 * @returns `true` if a comprehension clause starts at the current token.
	 */
	private isComprehensionStart(): boolean {
		return (
			this.check(TokenType.FOR) ||
			(this.check(TokenType.ASYNC) && this.checkNext(TokenType.FOR))
		);
	}

	/**
	 * Parses a sequence of `[async] for ... in ... [if ...]` comprehension
	 * clauses, starting at the first clause's `for`/`async`.
	 * @returns The parsed comprehension clauses, in source order.
	 * @throws {ParseError} On malformed comprehension syntax.
	 */
	private parseComprehensions(): Comprehension[] {
		const comprehensions: Comprehension[] = [];

		while (this.isComprehensionStart()) {
			const is_async = this.match(TokenType.ASYNC) ? 1 : 0;
			this.advance(); // consume 'for'
			const target = this.parseExprList();
			this.consume(TokenType.IN, "Expected 'in' in comprehension");
			const iter = this.parseOrTest();

			const ifs: ExprNode[] = [];
			while (this.match(TokenType.IF)) {
				ifs.push(this.parseOrTest());
			}

			comprehensions.push({
				nodeType: "Comprehension",
				target,
				iter,
				ifs,
				is_async,
			});
		}

		return comprehensions;
	}

	/**
	 * Reports whether the current token is an augmented-assignment operator
	 * (e.g. `+=`, `-=`, `**=`) without consuming it.
	 * @returns `true` if the current token is an augmented-assignment operator.
	 */
	private matchAugAssign(): boolean {
		return AUG_ASSIGN_TOKENS.has(this.peek().type);
	}

	/**
	 * Consumes the current augmented-assignment token and maps it to its
	 * underlying binary operator node (e.g. `+=` -> `Add`). Only called
	 * (via {@link matchAugAssign}) once the current token is already
	 * confirmed to be one of these, so every branch below is reachable.
	 * @returns The corresponding `OperatorNode`.
	 */
	private parseAugAssignOp(): OperatorNode {
		const token = this.advance();

		if (token.type === TokenType.PLUSEQUAL) return { nodeType: "Add" };
		if (token.type === TokenType.MINEQUAL) return { nodeType: "Sub" };
		if (token.type === TokenType.STAREQUAL) return { nodeType: "Mult" };
		if (token.type === TokenType.SLASHEQUAL) return { nodeType: "Div" };
		if (token.type === TokenType.PERCENTEQUAL) return { nodeType: "Mod" };
		if (token.type === TokenType.AMPEREQUAL) return { nodeType: "BitAnd" };
		if (token.type === TokenType.VBAREQUAL) return { nodeType: "BitOr" };
		if (token.type === TokenType.CIRCUMFLEXEQUAL) {
			return { nodeType: "BitXor" };
		}
		if (token.type === TokenType.LEFTSHIFTEQUAL) {
			return { nodeType: "LShift" };
		}
		if (token.type === TokenType.RIGHTSHIFTEQUAL) {
			return { nodeType: "RShift" };
		}
		if (token.type === TokenType.DOUBLESTAREQUAL) {
			return { nodeType: "Pow" };
		}
		if (token.type === TokenType.DOUBLESLASHEQUAL) {
			return { nodeType: "FloorDiv" };
		}
		return { nodeType: "MatMult" };
	}

	/**
	 * Reports whether the current token(s) start a comparison operator
	 * (`<`, `>`, `==`, `>=`, `<=`, `!=`, `in`, `is`, `not in`, `is not`)
	 * without consuming them.
	 * @returns `true` if the current position begins a comparison operator.
	 */
	private matchComparison(): boolean {
		const type = this.peek().type;
		return (
			COMPARISON_TOKENS.has(type) ||
			(type === TokenType.NOT && this.checkNext(TokenType.IN))
		);
	}

	/**
	 * Consumes one comparison operator (including the two-token `not in`
	 * and `is not` forms) and returns its AST node. Only called (via
	 * {@link matchComparison}) once the current token is already confirmed
	 * to start a comparison operator, so every branch below is reachable.
	 * @returns The corresponding `CmpOpNode`.
	 */
	private parseCompOp(): CmpOpNode {
		if (this.match(TokenType.LESS)) return { nodeType: "Lt" };
		if (this.match(TokenType.GREATER)) return { nodeType: "Gt" };
		if (this.match(TokenType.EQEQUAL)) return { nodeType: "Eq" };
		if (this.match(TokenType.GREATEREQUAL)) return { nodeType: "GtE" };
		if (this.match(TokenType.LESSEQUAL)) return { nodeType: "LtE" };
		if (this.match(TokenType.NOTEQUAL)) {
			const op = this.previous();
			if ((op.value === "<>") !== this.barryAsFLUFL) {
				throw this.errorAt(
					op,
					this.barryAsFLUFL
						? "with Barry as BDFL, use '<>' instead of '!='"
						: "invalid syntax. Maybe you meant '!=' instead of '<>'?",
				);
			}
			return { nodeType: "NotEq" };
		}
		if (this.match(TokenType.IN)) return { nodeType: "In" };
		if (this.match(TokenType.IS)) {
			if (this.match(TokenType.NOT)) {
				return { nodeType: "IsNot" };
			}
			return { nodeType: "Is" };
		}

		this.consume(TokenType.NOT, "Expected comparison operator");
		this.consume(TokenType.IN, "Expected 'in' after 'not'");
		return { nodeType: "NotIn" };
	}

	/**
	 * Determines whether an annotated-assignment target is a "simple" name
	 * target per the `AnnAssign.simple` flag in the Python AST (as opposed
	 * to an attribute, subscript, or parenthesized name).
	 * @param expr The assignment target expression.
	 * @param start The target's first token; a `(` means the name was
	 * parenthesized (`(x): int`), which CPython doesn't count as simple.
	 * @returns `true` if `expr` is a bare, unparenthesized `Name` node.
	 */
	private isSimpleTarget(expr: ExprNode, start: Token): boolean {
		return expr.nodeType === "Name" && start.type !== TokenType.LPAR;
	}

	/** Creates a `Load` expression-context node. */
	private createLoad(): Load {
		return { nodeType: "Load" };
	}

	/** Creates a `Store` expression-context node. */
	private createStore(): Store {
		return { nodeType: "Store" };
	}

	/** Creates a `Del` expression-context node. */
	private createDel(): Del {
		return { nodeType: "Del" };
	}

	/**
	 * Recursively rewrites the `ctx` of a target expression and its nested
	 * elements to `ctx`, mirroring CPython's `set_context`. Assignment/`for`/
	 * `with`/comprehension targets are parsed with the same expression
	 * grammar as any other expression (which defaults every `Name` etc. to
	 * `Load`), so this pass corrects them in place once the surrounding
	 * construct (`Store` for a target, `Del` for `del`) is known.
	 * @param expr The target expression (or one of its nested elements).
	 * @param ctx The context to assign.
	 */
	private setContext(expr: ExprNode, ctx: ExprContextNode): void {
		switch (expr.nodeType) {
			case "Name":
			case "Attribute":
			case "Subscript":
				expr.ctx = ctx;
				break;
			case "Starred":
				expr.ctx = ctx;
				this.setContext(expr.value, ctx);
				break;
			case "List":
			case "Tuple":
				expr.ctx = ctx;
				for (const elt of expr.elts) {
					this.setContext(elt, ctx);
				}
				break;
		}
	}

	/**
	 * Converts a raw numeric literal token value to a JS `number`, handling
	 * hex (`0x`), octal (`0o`), binary (`0b`), float, and decimal-int forms.
	 * A trailing `j`/`J` (imaginary literal, e.g. `4j`, `1.5e3j`) instead
	 * yields a {@link PyComplex} with that magnitude as its imaginary part,
	 * matching CPython's `complex` literal semantics. Integer literals
	 * (any base) that don't fit in a safe JS number — Python `int`s are
	 * arbitrary-precision — yield a `bigint` instead of silently
	 * overflowing to `Infinity`.
	 * @param value The raw token text of the numeric literal.
	 * @returns The parsed numeric value, a `bigint` for an integer literal
	 *   too large for a safe `number`, or a {@link PyComplex} for imaginary
	 *   literals.
	 */
	private parseNumber(value: string): number | bigint | PyComplex {
		const len = value.length;
		const lastCode = value.charCodeAt(len - 1);
		if (lastCode === 106 || lastCode === 74) {
			return new PyComplex(0, parseFloat(value.slice(0, -1)));
		}

		// Hex/octal/binary literals must be checked before the float
		// heuristic below: a hex literal's digits can themselves contain
		// `e` (e.g. `0x008e`), which isn't a float exponent there.
		if (value.charCodeAt(0) === 48 && len >= 2) {
			const baseCode = value.charCodeAt(1) | 32;
			if (baseCode === 120 || baseCode === 111 || baseCode === 98) {
				if (len > 2 && len <= 15) {
					return Number(value);
				}
				const big = BigInt(value);
				return big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT
					? Number(big)
					: big;
			}
		}

		if (value.includes(".") || value.includes("e") || value.includes("E")) {
			return parseFloat(value);
		}

		// Decimal integer literal: <= 15 digits always fits a JS safe integer.
		if (len <= 15) {
			return Number(value);
		}
		const big = BigInt(value);
		return big >= MIN_SAFE_BIGINT && big <= MAX_SAFE_BIGINT ? Number(big) : big;
	}

	/**
	 * Converts a raw string literal token value to its decoded string
	 * content: strips the prefix (`f`/`r`/`b`/`u`) and surrounding quotes
	 * (single or triple), and resolves basic escape sequences unless the
	 * literal is raw (`r`-prefixed).
	 * @param value The raw token text of the string literal, including prefix and quotes.
	 * @returns The decoded string content.
	 */
	private parseString(value: string): string {
		const prefixEnd = stringPrefixEnd(value);
		const quoteCode = value.charCodeAt(prefixEnd);
		const isTriple =
			value.charCodeAt(prefixEnd + 1) === quoteCode &&
			value.charCodeAt(prefixEnd + 2) === quoteCode;
		const quoteLen = isTriple ? 3 : 1;
		const content = value.slice(prefixEnd + quoteLen, value.length - quoteLen);

		if (prefixEnd > 0) {
			const prefix = value.slice(0, prefixEnd).toLowerCase();
			// For raw strings, don't process escape sequences
			if (prefix.includes("r")) {
				return content;
			}
			return this.decodeEscapes(content, prefix.includes("b"));
		}

		return this.decodeEscapes(content, false);
	}

	/**
	 * Decodes backslash escape sequences in a non-raw string/bytes literal's
	 * content, matching CPython's escape table: `\\`, `\'`, `\"`, `\a`,
	 * `\b`, `\f`, `\n`, `\r`, `\t`, `\v`, a trailing `\<newline>` line
	 * continuation (dropped entirely), up to 3 octal digits (`\ooo`), and
	 * exactly 2 hex digits (`\xhh`). String literals (`isBytes: false`)
	 * additionally decode `\uxxxx` (4 hex digits) and `\Uxxxxxxxx` (8 hex
	 * digits); those two, along with `\N{...}` named escapes, aren't
	 * recognized in bytes literals and are left as literal text there,
	 * matching CPython. `\N{...}` is left as literal text for str literals
	 * too — resolving a Unicode character name requires a Unicode name
	 * database this library doesn't carry. Any other backslash sequence is
	 * kept as-is (backslash plus the following character), matching
	 * CPython's handling of unrecognized escapes.
	 * @param content The literal's content, quotes and prefix already stripped.
	 * @param isBytes Whether this is a bytes literal (`b"..."`) rather than a str literal.
	 * @returns The decoded content.
	 */
	private decodeEscapes(content: string, isBytes: boolean): string {
		let backslashIdx = content.indexOf("\\");
		if (backslashIdx === -1) {
			return content;
		}

		let result = "";
		let i = 0;
		const len = content.length;

		while (backslashIdx !== -1) {
			if (backslashIdx > i) {
				result += content.slice(i, backslashIdx);
			}
			i = backslashIdx;

			if (i === len - 1) {
				result += "\\";
				return result;
			}

			const next = content[i + 1];
			switch (next) {
				case "\n":
					i += 2; // line continuation: dropped entirely
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "\\":
				case "'":
				case '"':
					result += next;
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "a":
					result += "\x07";
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "b":
					result += "\b";
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "f":
					result += "\f";
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "n":
					result += "\n";
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "r":
					result += "\r";
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "t":
					result += "\t";
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "v":
					result += "\v";
					i += 2;
					backslashIdx = content.indexOf("\\", i);
					continue;
				case "x": {
					const hex = content.slice(i + 2, i + 4);
					if (/^[0-9a-fA-F]{2}$/.test(hex)) {
						result += String.fromCharCode(parseInt(hex, 16));
						i += 4;
					} else {
						result += `\\${next}`;
						i += 2;
					}
					backslashIdx = content.indexOf("\\", i);
					continue;
				}
			}

			if (next >= "0" && next <= "7") {
				// Up to 3 octal digits total, starting with `next` itself.
				let digits = next;
				while (
					digits.length < 3 &&
					content[i + 1 + digits.length] >= "0" &&
					content[i + 1 + digits.length] <= "7"
				) {
					digits += content[i + 1 + digits.length];
				}
				// Past `\377`, a str literal keeps the full code point (`"\477"`
				// is `"Ŀ"`), while a bytes literal wraps to one byte (`b"\477"`
				// is `b"?"`), as in CPython.
				const code = parseInt(digits, 8);
				result += String.fromCharCode(isBytes ? code & 0xff : code);
				i += 1 + digits.length;
				backslashIdx = content.indexOf("\\", i);
				continue;
			}

			if (!isBytes && next === "u") {
				const hex = content.slice(i + 2, i + 6);
				if (/^[0-9a-fA-F]{4}$/.test(hex)) {
					result += String.fromCharCode(parseInt(hex, 16));
					i += 6;
					backslashIdx = content.indexOf("\\", i);
					continue;
				}
			}

			if (!isBytes && next === "U") {
				const hex = content.slice(i + 2, i + 10);
				if (/^[0-9a-fA-F]{8}$/.test(hex)) {
					result += String.fromCodePoint(parseInt(hex, 16));
					i += 10;
					backslashIdx = content.indexOf("\\", i);
					continue;
				}
			}

			if (!isBytes && next === "N" && content[i + 2] === "{") {
				const end = content.indexOf("}", i + 3);
				if (end !== -1) {
					result += content.slice(i, end + 1);
					i = end + 1;
					backslashIdx = content.indexOf("\\", i);
					continue;
				}
			}

			// Unrecognized escape: keep the backslash and the following
			// character literally, matching CPython.
			result += `\\${next}`;
			i += 2;
			backslashIdx = content.indexOf("\\", i);
		}

		if (i < len) {
			result += content.slice(i);
		}

		return result;
	}

	/**
	 * Determines the original prefix + quote style (e.g. `f"`, `'''`) of a
	 * raw string/f-string token, for round-tripping through the unparser.
	 * The lexer only ever emits `STRING` tokens shaped as `<prefix><quote>
	 * ...<quote>`, with the quote character immediately following the
	 * prefix, so one of these cases always applies.
	 * @param tokenValue The raw token text, including prefix and quotes.
	 * @returns The prefix concatenated with its quote characters.
	 */
	private getStringQuoteStyle(tokenValue: string): string {
		const prefixEnd = stringPrefixEnd(tokenValue);
		const quoteCode = tokenValue.charCodeAt(prefixEnd);
		const isTriple =
			tokenValue.charCodeAt(prefixEnd + 1) === quoteCode &&
			tokenValue.charCodeAt(prefixEnd + 2) === quoteCode;
		return tokenValue.slice(0, prefixEnd + (isTriple ? 3 : 1));
	}

	/**
	 * Computes a plain string `Constant`'s real CPython `kind`: `"u"` for a
	 * `u"..."`/`U"..."` literal, `undefined` for everything else. CPython's
	 * `ast.Constant.kind` never holds anything else (no `r`/`b`/quote-style
	 * info) — that richer info is round-tripping-only and lives in the
	 * node's `quote_style` field instead (a py-ast extension, not part of
	 * CPython's `ast`).
	 * @param quoteStyle The token's prefix+quote text, as returned by {@link getStringQuoteStyle}.
	 * @returns `"u"` or `undefined`.
	 */
	private cpythonStringKind(quoteStyle: string): string | undefined {
		const c = quoteStyle.charCodeAt(0);
		return c === 117 || c === 85 ? "u" : undefined;
	}

	/**
	 * Determines whether a string token's prefix marks it as an f-string or
	 * a t-string (PEP 750 template string), regardless of prefix letter
	 * order or an accompanying `r` (raw) marker (e.g. `f`, `rf`, `fr`, `t`,
	 * `tr`, `rt`). CPython rejects mixing `f`/`t` in a single prefix, so at
	 * most one of the two can appear.
	 * @param tokenValue The raw token text, including prefix and quotes.
	 * @returns `"f"`, `"t"`, or `null` if the token is a plain/raw/bytes string.
	 */
	private getLiteralKind(tokenValue: string): "f" | "t" | null {
		const prefixEnd = stringPrefixEnd(tokenValue);
		for (let i = 0; i < prefixEnd; i++) {
			const lower = tokenValue.charCodeAt(i) | 32;
			if (lower === 102) return "f";
			if (lower === 116) return "t";
		}
		return null;
	}

	/**
	 * Parses one or more adjacent `STRING` tokens (Python's implicit string
	 * literal concatenation, e.g. `"a" "b"` or `f"x" "y"`) as a single
	 * expression. Plain string tokens fold into one `Constant`; if any token
	 * is an f-string, the result is a single `JoinedStr` with adjacent
	 * literal parts merged; if any token is a t-string, the result is a
	 * single `TemplateStr` the same way — matching CPython's `ast` output.
	 * CPython doesn't allow mixing f-strings/t-strings with each other or
	 * with plain strings in the same concatenation, so this throws in that
	 * case too.
	 * @returns A `Constant` (all-plain case), `JoinedStr` (any f-string present), or `TemplateStr` (any t-string present) node.
	 * @throws {Error} If an f-string/t-string expression is malformed, or if f-strings/t-strings/plain strings are mixed in one concatenation.
	 */
	/**
	 * Picks the `quote_style` for a merged (implicitly-concatenated)
	 * string/bytes/f-string/t-string literal, downgrading `preferred` from
	 * raw to non-raw when that wouldn't safely represent every part.
	 *
	 * Concatenated parts can mix raw (`rb"..."`) and non-raw (`b"..."`)
	 * literals, or raw parts with different quote characters (`r"...'..."
	 * r'..."..."'`). A raw part's text is verbatim source (backslashes
	 * inert, whatever quote char isn't its own delimiter appears
	 * unescaped); a non-raw part's text is already escape-decoded (e.g. a
	 * real control character from `\n`). Writing the *merged* text back
	 * out under one raw quote style is only safe when *every* part was raw
	 * *and* used the same quote character — otherwise a literal quote char
	 * from one part (never escaped, since it was raw) could prematurely
	 * close the merged literal, or a non-raw part's already-decoded content
	 * would be written back completely unescaped. Falling back to non-raw
	 * lets normal escaping handle the merged value safely regardless of
	 * what's inside, since every part's contribution is escaped uniformly
	 * at unparse time (see `escapeString`/`escapeInterpolatedStringLiteral`).
	 * @param parts The concatenation's original parts, each carrying its own `quote_style`.
	 * @param preferred The quote style that would otherwise be used for the merge.
	 * @returns `preferred`, or the same style with any `r`/`R` stripped.
	 */
	private safeConcatenatedQuoteStyle(
		parts: (Constant | JoinedStr | TemplateStr)[],
		preferred: string | undefined,
	): string | undefined {
		// Every `Constant`/`JoinedStr`/`TemplateStr` built by this parser is
		// given a `quote_style` unconditionally (see `getStringQuoteStyle`);
		// the `?? ""`/`undefined` fallbacks here only exist because the
		// field's declared type is optional (for hand-built ASTs from
		// outside this parser), not because it's ever actually unset here.
		/* v8 ignore next */
		const bareQuote = (preferred ?? "").replace(/^[a-zA-Z]*/, "");
		const safeToKeepRaw = parts.every((part) => {
			/* v8 ignore next */
			const style = part.quote_style ?? "";
			return /^[a-zA-Z]*r/i.test(style) && style.endsWith(bareQuote);
		});
		/* v8 ignore next */
		if (safeToKeepRaw || preferred === undefined) {
			return preferred;
		}
		return preferred.replace(/[rR]/g, "");
	}

	private parseConcatenatedStringLiteral(): ExprNode {
		const start = this.peek();
		const parts: ExprNode[] = [];
		let anyFString = false;
		let anyTemplateStr = false;
		let bytesParts = 0;

		while (this.match(TokenType.STRING)) {
			const token = this.previous();
			const kind = this.getLiteralKind(token.value);

			if (kind === "f") {
				anyFString = true;
				parts.push(this.parseFString(token));
			} else if (kind === "t") {
				anyTemplateStr = true;
				parts.push(this.parseTemplateStr(token));
			} else {
				const quoteStyle = this.getStringQuoteStyle(token.value);
				if (/^[a-z]*b/i.test(quoteStyle)) bytesParts++;
				const constant: Constant = {
					nodeType: "Constant",
					value: this.parseString(token.value),
					kind: this.cpythonStringKind(quoteStyle),
					quote_style: quoteStyle,
					lineno: token.lineno,
					col_offset: token.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				};
				parts.push(constant);
			}
		}

		if (anyFString && anyTemplateStr) {
			throw new Error("cannot mix f-string literals with t-string literals");
		}
		if (anyTemplateStr && parts.some((part) => part.nodeType === "Constant")) {
			throw new Error(
				"cannot mix t-string literals with string or bytes literals",
			);
		}
		if (bytesParts > 0 && bytesParts < parts.length) {
			throw new Error("cannot mix bytes and nonbytes literals");
		}

		if (parts.length === 1) {
			return parts[0];
		}

		if (!anyFString && !anyTemplateStr) {
			const combined = parts.map((part) => (part as Constant).value).join("");
			const mergedQuoteStyle = this.safeConcatenatedQuoteStyle(
				parts as Constant[],
				(parts[0] as Constant).quote_style,
			);

			const combinedConstant: Constant = {
				nodeType: "Constant",
				value: combined,
				kind: (parts[0] as Constant).kind,
				quote_style: mergedQuoteStyle,
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
			return combinedConstant;
		}

		const joinedNodeType = anyTemplateStr ? "TemplateStr" : "JoinedStr";
		const values: ExprNode[] = [];
		for (const part of parts) {
			if (part.nodeType === joinedNodeType) {
				values.push(...(part as JoinedStr | TemplateStr).values);
			} else {
				values.push(part);
			}
		}

		const merged: ExprNode[] = [];
		for (const value of values) {
			// Empty literal parts (`f"{x}" ""`) contribute nothing; CPython
			// leaves no `Constant` for them.
			if (value.nodeType === "Constant" && value.value === "") continue;
			const last = merged[merged.length - 1];
			if (
				last?.nodeType === "Constant" &&
				value.nodeType === "Constant" &&
				typeof last.value === "string" &&
				typeof value.value === "string"
			) {
				last.value += value.value;
				last.end_lineno = value.end_lineno;
				last.end_col_offset = value.end_col_offset;
			} else {
				merged.push(value);
			}
		}

		const lastPart = parts[parts.length - 1];
		// The merged node's `quote_style` drives how the unparser re-emits
		// it — in particular, whether it writes an `f`/`t` prefix at all.
		// Concatenation can mix a plain string first (`"plain " f"{x}"`),
		// so `parts[0]`'s own style isn't necessarily f/t-prefixed even
		// though the merged result always is (it has a field in it);
		// prefer an actual f-string/t-string part's style, which already
		// carries the right prefix (and raw-ness/quote-char).
		// `anyFString`/`anyTemplateStr` are only ever set alongside pushing a
		// part of exactly this nodeType (see the loop above), so `.find`
		// always succeeds here; the fallback only exists to satisfy the
		// type checker.
		/* v8 ignore next */
		const stylePart =
			parts.find((part) => part.nodeType === joinedNodeType) ?? parts[0];
		const mergedQuoteStyle = this.safeConcatenatedQuoteStyle(
			parts as (Constant | JoinedStr | TemplateStr)[],
			(stylePart as Constant | JoinedStr | TemplateStr).quote_style,
		);

		const mergedNode = {
			nodeType: joinedNodeType,
			values: merged,
			quote_style: mergedQuoteStyle,
			lineno: start.lineno,
			col_offset: start.col_offset,
			end_lineno: lastPart.end_lineno,
			end_col_offset: lastPart.end_col_offset,
		} as JoinedStr | TemplateStr;
		return mergedNode;
	}

	/**
	 * Strips an f-string/t-string token's prefix and surrounding quotes,
	 * returning its raw (still-escaped) body text along with the prefix +
	 * quote style (e.g. `f"`, `tr'''`) used both to size the strip and to
	 * round-trip through the unparser.
	 * @param token The f-string/t-string token, including its quotes and prefix.
	 * @returns The unquoted body text and the original quote style.
	 */
	private stripInterpolatedStringToken(token: Token): {
		content: string;
		quoteStyle: string;
		closingLength: number;
	} {
		const quoteStyle = this.getStringQuoteStyle(token.value);
		const isTripleQuote =
			quoteStyle.endsWith('"""') || quoteStyle.endsWith("'''");
		const closingLength = isTripleQuote ? 3 : 1;
		const content = token.value.slice(
			quoteStyle.length,
			token.value.length - closingLength,
		);
		return { content, quoteStyle, closingLength };
	}

	/**
	 * Parses an f-string token into a `JoinedStr` node: splits the content
	 * into literal text segments (`Constant` nodes) and `{expr}` segments
	 * (located by {@link scanField}), so expressions containing strings,
	 * nested f-strings, comments, or newlines are handled correctly.
	 * @param token The f-string token, including its quotes and prefix (e.g. `f`/`rf`/`fr`).
	 * @returns A `JoinedStr` node containing the interleaved literal and formatted-value parts.
	 * @throws {ParseError} If an f-string expression is malformed.
	 */
	private parseFString(token: Token): JoinedStr {
		const { content, quoteStyle, closingLength } =
			this.stripInterpolatedStringToken(token);
		const startPos: SourcePosition = {
			lineno: token.lineno,
			col_offset: token.col_offset + quoteStyle.length,
		};
		const ctx = quoteContextAt(
			token.value,
			quoteStyle.length - closingLength,
			quoteStyle,
		);
		const values = this.scanFStringSegments(content, token, startPos, ctx);
		const end = this.advancePosition(startPos, content);

		const joinedStr: JoinedStr = {
			nodeType: "JoinedStr",
			values,
			quote_style: quoteStyle,
			lineno: token.lineno,
			col_offset: token.col_offset,
			end_lineno: end.lineno,
			end_col_offset: end.col_offset + closingLength,
		};
		return joinedStr;
	}

	/**
	 * Parses a t-string (PEP 750 template string) token into a `TemplateStr`
	 * node, mirroring {@link parseFString} but producing `Interpolation`
	 * fields (via {@link scanTemplateStrSegments}) instead of
	 * `FormattedValue` fields.
	 * @param token The t-string token, including its quotes and prefix (e.g. `t`/`rt`/`tr`).
	 * @returns A `TemplateStr` node containing the interleaved literal and interpolation parts.
	 * @throws {ParseError} If a t-string expression is malformed.
	 */
	private parseTemplateStr(token: Token): TemplateStr {
		const { content, quoteStyle, closingLength } =
			this.stripInterpolatedStringToken(token);
		const startPos: SourcePosition = {
			lineno: token.lineno,
			col_offset: token.col_offset + quoteStyle.length,
		};
		const ctx = quoteContextAt(
			token.value,
			quoteStyle.length - closingLength,
			quoteStyle,
		);
		const values = this.scanTemplateStrSegments(content, token, startPos, ctx);
		const end = this.advancePosition(startPos, content);

		const templateStr: TemplateStr = {
			nodeType: "TemplateStr",
			values,
			quote_style: quoteStyle,
			lineno: token.lineno,
			col_offset: token.col_offset,
			end_lineno: end.lineno,
			end_col_offset: end.col_offset + closingLength,
		};
		return templateStr;
	}

	/**
	 * Scans f-string-style content (an f-string's own body, a `FormattedValue`/
	 * `Interpolation`'s format spec text, or a t-string's own body — they all
	 * follow the same literal/`{expr}` interleaving rules and can nest further
	 * `{expr}` segments) into a `JoinedStr`/`TemplateStr`'s `values` array,
	 * delegating each `{expr}` segment to `buildField`. Positions are tracked
	 * incrementally from `startPos` (rather than via a fixed offset from the
	 * f-string token) so embedded newlines in multi-line f-strings/t-strings
	 * advance `lineno` correctly, matching CPython.
	 * @param content The unquoted body, or format-spec text, to scan.
	 * @param token The originating f-string/t-string token, used for error position only.
	 * @param startPos The real source position of `content[0]`.
	 * @param ctx The enclosing literal's quote context.
	 * @param inFormatSpec Whether `content` is a format spec, where `{{`/`}}`
	 * aren't escapes: every `{` opens a nested field (`f"{x:{{1}.pop()}}"`).
	 * @param buildField Builds the `{expr}` segment's node(s) from its raw
	 * text and its real source span: normally a single
	 * `FormattedValue`/`Interpolation`, or `[literalConstant, field]` for a
	 * self-documenting `{expr=}` segment (PEP 501/572), whose literal `expr=`
	 * text renders as a `Constant` immediately before the field.
	 * @returns The interleaved `Constant`/field nodes.
	 */
	private scanInterleavedSegments(
		content: string,
		token: Token,
		startPos: SourcePosition,
		ctx: QuoteContext,
		inFormatSpec: boolean,
		buildField: (
			segment: FieldSegment,
			token: Token,
			segStart: SourcePosition,
			segEnd: SourcePosition,
		) => ExprNode[],
	): ExprNode[] {
		const values: ExprNode[] = [];
		let i = 0;
		let literalStart = 0;
		let pos = startPos;

		// CPython merges adjacent literal-text `Constant`s into one (e.g. a
		// self-documenting `{expr=}` field synthesizes its own literal
		// `expr=` text right after whatever literal text preceded the
		// field, and CPython's tokenizer never sees a seam between them).
		const pushValue = (value: ExprNode) => {
			const last = values[values.length - 1];
			if (
				last?.nodeType === "Constant" &&
				value.nodeType === "Constant" &&
				typeof last.value === "string" &&
				typeof value.value === "string"
			) {
				last.value += value.value;
				last.end_lineno = value.end_lineno;
				last.end_col_offset = value.end_col_offset;
				return;
			}
			values.push(value);
		};

		const flushLiteral = (end: number) => {
			if (end <= literalStart) return;
			const literalText = content.slice(literalStart, end);
			const segStart = pos;
			// Position tracking must advance by the raw source text (escape
			// sequences and doubled `{{`/`}}` occupy their original
			// character count); only the stored `value` is decoded/folded.
			pos = this.advancePosition(pos, literalText);
			const decoded = ctx.raw
				? literalText
				: this.decodeEscapes(literalText, false);
			const value = inFormatSpec ? decoded : this.decodeDoubledBraces(decoded);
			// A `\`-newline continuation decodes to nothing, but still
			// consumes source text (`end > literalStart`) — CPython's
			// tokenizer never sees a separate token for it, so no `Constant`
			// (not even an empty one) should be emitted here.
			if (value.length === 0) return;
			pushValue({
				nodeType: "Constant",
				value,
				lineno: segStart.lineno,
				col_offset: segStart.col_offset,
				end_lineno: pos.lineno,
				end_col_offset: pos.col_offset,
			});
		};

		while (i < content.length) {
			// A `\N{...}` named-unicode escape's braces are part of the
			// escape, not field delimiters — CPython never treats them as
			// the start of an interpolation, even though this library
			// doesn't resolve the name itself (see `decodeEscapes`). Skip
			// straight past it so its `{`/`}` never reach the checks below.
			// Doesn't apply to raw strings, where `\` isn't an escape.
			if (!ctx.raw && content[i] === "\\") {
				if (content[i + 1] === "N" && content[i + 2] === "{") {
					const nameEnd = content.indexOf("}", i + 3);
					// The lexer already required every `\N{` to be closed before
					// producing the token (see `scanInterpolatedBody`), so this is
					// only a fallback against `content` being a sub-slice (a
					// format spec's text) that could in principle exclude it.
					/* v8 ignore next */
					i = nameEnd === -1 ? content.length : nameEnd + 1;
					continue;
				}
				// Any other escape is skipped as a pair, so an escaped
				// backslash (`\\N{x}`) can't be misread as starting `\N{`.
				// `\{`/`\}` aren't escapes: the brace still opens/closes a field.
				if (content[i + 1] !== "{" && content[i + 1] !== "}") {
					i += 2;
					continue;
				}
			}

			// `{{`/`}}` are escaped literal braces (folded to a single `{`/
			// `}` by `decodeDoubledBraces` once the literal run is
			// flushed), not the start/end of an interpolation.
			if (
				!inFormatSpec &&
				((content[i] === "{" && content[i + 1] === "{") ||
					(content[i] === "}" && content[i + 1] === "}"))
			) {
				i += 2;
				continue;
			}

			if (content[i] === "{") {
				flushLiteral(i);

				// The lexer already validated the whole token with the same
				// scanner, so every field found here is terminated.
				const bounds = scanField(content, i, ctx);
				const relative = (index: number) => (index === -1 ? -1 : index - i - 1);
				const segment: FieldSegment = {
					text: content.slice(i + 1, bounds.end),
					conversion: relative(bounds.conversion),
					formatSpec: relative(bounds.formatSpec),
				};
				const segStart = pos;
				const segEnd = this.advancePosition(
					pos,
					content.slice(i, bounds.end + 1),
				);
				for (const fieldValue of buildField(segment, token, segStart, segEnd)) {
					pushValue(fieldValue);
				}
				pos = segEnd;

				i = bounds.end + 1;
				literalStart = i;
			} else {
				i++;
			}
		}

		// Add any remaining literal content
		flushLiteral(content.length);

		return values;
	}

	/**
	 * Folds an f-string/t-string literal segment's escaped `{{`/`}}` pairs
	 * into single `{`/`}` characters, matching CPython's f-string literal
	 * text semantics (independent of, and applied in addition to, normal
	 * backslash escape decoding).
	 * @param text Already backslash-escape-decoded (or raw) literal text.
	 * @returns The text with every `{{` folded to `{` and every `}}` folded to `}`.
	 */
	private decodeDoubledBraces(text: string): string {
		return text.replace(/\{\{/g, "{").replace(/\}\}/g, "}");
	}

	/**
	 * Scans an f-string's body (or a format spec's text) into interleaved
	 * `Constant`/`FormattedValue` nodes. See {@link scanInterleavedSegments}.
	 */
	private scanFStringSegments(
		content: string,
		token: Token,
		startPos: SourcePosition,
		ctx: QuoteContext,
		inFormatSpec = false,
	): ExprNode[] {
		return this.scanInterleavedSegments(
			content,
			token,
			startPos,
			ctx,
			inFormatSpec,
			(segment, tok, segStart, segEnd) =>
				this.buildFormattedValueNodes(segment, tok, segStart, segEnd, ctx),
		);
	}

	/**
	 * Scans a t-string's body into interleaved `Constant`/`Interpolation`
	 * nodes. See {@link scanInterleavedSegments}.
	 */
	private scanTemplateStrSegments(
		content: string,
		token: Token,
		startPos: SourcePosition,
		ctx: QuoteContext,
	): ExprNode[] {
		return this.scanInterleavedSegments(
			content,
			token,
			startPos,
			ctx,
			false,
			(segment, tok, segStart, segEnd) =>
				this.buildInterpolationNodes(segment, tok, segStart, segEnd, ctx),
		);
	}

	/**
	 * Splits an f-string/t-string `{expr}` segment into its value expression
	 * text, `!r`/`!s`/`!a` conversion code, optional format spec (always
	 * scanned as f-string-style content — even inside a t-string, CPython
	 * represents an interpolation's format spec as a `JoinedStr`, since
	 * formatting still goes through `str.format`-style rules), and — for a
	 * self-documenting `{expr=}` segment (PEP 501/572, e.g. `f"{x=}"`) — the
	 * literal text to render as a `Constant` immediately before the field.
	 *
	 * Self-documenting detection runs on the expression text left before the
	 * conversion/format spec, since the `=` marker always sits at its very
	 * end (`{x=}`, `{x=!r}`, `{x=:>10}`). It's recognized only when the
	 * trailing `=` (ignoring whitespace and `\`-newline continuations) isn't
	 * actually the tail of `==`/`!=`/`<=`/`>=`/`:=`, so comparisons and
	 * walrus assignments aren't misdetected. When recognized and no
	 * conversion was explicitly given, the conversion defaults to `114`
	 * (`!r`) — but only when there's also no format spec, matching CPython
	 * (`f"{x=}"` is `!r`, but `f"{x=:>10}"` stays unconverted).
	 *
	 * The returned `expression` is verbatim (untrimmed): it's what CPython
	 * records as a t-string `Interpolation.str`.
	 * @param segment The field's raw text and the offsets of its conversion `!` and format-spec `:`.
	 * @param token The f-string/t-string token, used for error position.
	 * @returns The value expression text, the conversion code, the raw
	 * format-spec text and its `:`'s offset within the segment if present,
	 * and the verbatim self-documenting literal text if this is a `{expr=}` segment.
	 * @throws {ParseError} If the conversion isn't exactly `r`, `s`, or `a`.
	 */
	private splitInterpolatedSegment(
		segment: FieldSegment,
		token: Token,
	): {
		expression: string;
		conversion: number;
		formatSpecText?: string;
		formatSpecColonOffset?: number;
		selfDocText?: string;
	} {
		const { text, conversion: bang, formatSpec: colon } = segment;
		const specEnd = colon === -1 ? text.length : colon;
		let expression = stripComments(text.slice(0, bang === -1 ? specEnd : bang));
		let conversion = -1;
		if (bang !== -1) {
			const name = text.slice(bang + 1, specEnd).trimEnd();
			conversion =
				name === "r" ? 114 : name === "s" ? 115 : name === "a" ? 97 : 0;
			if (conversion === 0) {
				throw this.errorAt(token, "f-string: invalid conversion character");
			}
		}
		const formatSpecText = colon === -1 ? undefined : text.slice(colon + 1);
		const formatSpecColonOffset = colon === -1 ? undefined : colon;

		let selfDocText: string | undefined;
		const trimmedEnd = expression.replace(/(?:\s|\\\n)+$/, "");
		if (trimmedEnd.endsWith("=")) {
			const prevChar = trimmedEnd[trimmedEnd.length - 2];
			const isComparisonOrWalrus =
				prevChar === "=" ||
				prevChar === "!" ||
				prevChar === "<" ||
				prevChar === ">" ||
				prevChar === ":";
			if (!isComparisonOrWalrus) {
				selfDocText = expression;
				expression = trimmedEnd.slice(0, -1);
				if (conversion === -1 && formatSpecText === undefined) {
					conversion = 114;
				}
			}
		}

		return {
			expression,
			conversion,
			formatSpecText,
			formatSpecColonOffset,
			selfDocText,
		};
	}

	/**
	 * Builds a field's format-spec `JoinedStr` (always f-string-style, even
	 * in a t-string), shared by {@link buildFormattedValueNodes} and
	 * {@link buildInterpolationNodes}.
	 * @param segmentText The field's raw text (between its braces).
	 * @param formatSpecText The format spec's raw text, if the field has one.
	 * @param colonOffset The offset of the spec's `:` within `segmentText`.
	 * @param token The f-string/t-string token, used for error position.
	 * @param exprSegStart The real source position just past the field's `{`.
	 * @param segEnd The real source position just past the field's closing `}`.
	 * @param ctx The enclosing literal's quote context.
	 * @returns The format spec node, or `undefined` if the field has none.
	 */
	private buildFormatSpec(
		segmentText: string,
		formatSpecText: string | undefined,
		colonOffset: number | undefined,
		token: Token,
		exprSegStart: SourcePosition,
		segEnd: SourcePosition,
		ctx: QuoteContext,
	): JoinedStr | undefined {
		if (formatSpecText === undefined || colonOffset === undefined) {
			return undefined;
		}
		const colonPos = this.advancePosition(
			exprSegStart,
			segmentText.slice(0, colonOffset),
		);
		return {
			nodeType: "JoinedStr",
			values: this.scanFStringSegments(
				formatSpecText,
				token,
				this.advancePosition(colonPos, ":"),
				ctx,
				true,
			),
			lineno: colonPos.lineno,
			col_offset: colonPos.col_offset,
			end_lineno: segEnd.lineno,
			end_col_offset: segEnd.col_offset - 1,
		};
	}

	/**
	 * Prepends a self-documenting `{expr=}` field's literal `Constant` (its
	 * verbatim `expr=` text) to the field node, if the field is self-documenting.
	 * @param field The `FormattedValue`/`Interpolation` node.
	 * @param selfDocText The verbatim self-documenting text, if any.
	 * @param exprSegStart The real source position just past the field's `{`.
	 * @returns The field's node(s), in source order.
	 */
	private withSelfDocText(
		field: ExprNode,
		selfDocText: string | undefined,
		exprSegStart: SourcePosition,
	): ExprNode[] {
		if (selfDocText === undefined) {
			return [field];
		}
		const selfDocEnd = this.advancePosition(exprSegStart, selfDocText);
		return [
			{
				nodeType: "Constant",
				value: selfDocText,
				lineno: exprSegStart.lineno,
				col_offset: exprSegStart.col_offset,
				end_lineno: selfDocEnd.lineno,
				end_col_offset: selfDocEnd.col_offset,
			},
			field,
		];
	}

	/**
	 * Builds the node(s) for an f-string `{expr}` segment, via
	 * {@link splitInterpolatedSegment} and {@link parseExpressionFromString}:
	 * normally a single-element `[FormattedValue]`, or
	 * `[literalConstant, FormattedValue]` for a self-documenting `{expr=}`
	 * segment.
	 * @param segment The field's raw text and the offsets of its conversion and format spec.
	 * @param token The f-string token, used for error position.
	 * @param segStart The segment's real source position (of its opening `{`).
	 * @param segEnd The real source position just past the segment's closing `}`.
	 * @param ctx The enclosing literal's quote context.
	 * @returns The segment's node(s), in source order.
	 */
	private buildFormattedValueNodes(
		segment: FieldSegment,
		token: Token,
		segStart: SourcePosition,
		segEnd: SourcePosition,
		ctx: QuoteContext,
	): ExprNode[] {
		const {
			expression,
			conversion,
			formatSpecText,
			formatSpecColonOffset,
			selfDocText,
		} = this.splitInterpolatedSegment(segment, token);
		const exprSegStart = this.advancePosition(segStart, "{");
		const exprAst = this.parseExpressionFromString(expression, token);
		this.shiftToSourcePosition(exprAst, exprSegStart);

		const formattedValue: FormattedValue = {
			nodeType: "FormattedValue",
			value: exprAst,
			conversion,
			format_spec: this.buildFormatSpec(
				segment.text,
				formatSpecText,
				formatSpecColonOffset,
				token,
				exprSegStart,
				segEnd,
				ctx,
			),
			lineno: segStart.lineno,
			col_offset: segStart.col_offset,
			end_lineno: segEnd.lineno,
			end_col_offset: segEnd.col_offset,
		};
		return this.withSelfDocText(formattedValue, selfDocText, exprSegStart);
	}

	/**
	 * Builds the node(s) for a t-string `{expr}` segment, via
	 * {@link splitInterpolatedSegment} and {@link parseExpressionFromString}:
	 * normally a single-element `[Interpolation]`, or
	 * `[literalConstant, Interpolation]` for a self-documenting `{expr=}`
	 * segment. Unlike {@link buildFormattedValueNodes}, the `Interpolation`
	 * also records `str`: the verbatim source text of the value expression
	 * (before any conversion/format-spec/`=` marker, whitespace included),
	 * matching `string.templatelib.Interpolation.str` / CPython's `ast` output.
	 * @param segment The field's raw text and the offsets of its conversion and format spec.
	 * @param token The t-string token, used for error position.
	 * @param segStart The segment's real source position (of its opening `{`).
	 * @param segEnd The real source position just past the segment's closing `}`.
	 * @param ctx The enclosing literal's quote context.
	 * @returns The segment's node(s), in source order.
	 */
	private buildInterpolationNodes(
		segment: FieldSegment,
		token: Token,
		segStart: SourcePosition,
		segEnd: SourcePosition,
		ctx: QuoteContext,
	): ExprNode[] {
		const {
			expression,
			conversion,
			formatSpecText,
			formatSpecColonOffset,
			selfDocText,
		} = this.splitInterpolatedSegment(segment, token);
		const exprSegStart = this.advancePosition(segStart, "{");
		const exprAst = this.parseExpressionFromString(expression, token);
		this.shiftToSourcePosition(exprAst, exprSegStart);

		const interpolation: Interpolation = {
			nodeType: "Interpolation",
			value: exprAst,
			str: expression,
			conversion,
			format_spec: this.buildFormatSpec(
				segment.text,
				formatSpecText,
				formatSpecColonOffset,
				token,
				exprSegStart,
				segEnd,
				ctx,
			),
			lineno: segStart.lineno,
			col_offset: segStart.col_offset,
			end_lineno: segEnd.lineno,
			end_col_offset: segEnd.col_offset,
		};
		return this.withSelfDocText(interpolation, selfDocText, exprSegStart);
	}

	/**
	 * Parses a standalone expression string (an f-string/t-string
	 * interpolation's expression text) using a fresh nested {@link Parser}
	 * instance. Matches CPython's `yield_expr | star_expressions` grammar for
	 * replacement fields: any expression that CPython's `ast.parse` would
	 * reject (empty, malformed, or with trailing/leftover tokens after the
	 * expression) raises here too, rather than silently degrading to a
	 * placeholder node.
	 *
	 * The text is lexed with implicit line joining, as if inside brackets:
	 * a replacement field may span lines, contain comments, and use `\`
	 * continuations, none of which end the expression. Positions come out
	 * relative to the text's start (`(1, 0)`), for the caller to shift.
	 * @param exprText The expression source text to parse, verbatim.
	 * @param token The originating f-string/t-string token, used for error position.
	 * @returns The parsed expression.
	 * @throws {ParseError} If `exprText` is empty or is not a complete, valid expression.
	 */
	private parseExpressionFromString(exprText: string, token: Token): ExprNode {
		if (exprText.trim() === "") {
			throw this.errorAt(
				token,
				"f-string: valid expression required before '}'",
			);
		}

		// Save parser state and reuse `this` (avoiding a throwaway `new Parser("")`
		// and its redundant empty `Lexer` run). Re-entrant for nested f-strings.
		const savedTokens = this.tokens;
		const savedCurrent = this.current;
		const savedIncludeComments = this.includeComments;
		const savedLastLine = this.lastNonCommentTokenLine;
		const savedTrailingSemi = this.trailingSemicolonSuiteEnd;

		let expr: ExprNode;
		let hasLeftover = false;
		try {
			try {
				this.tokens = new Lexer(exprText, {
					implicitLineJoining: true,
					comments: false,
				}).tokenize();
				this.current = 0;
				this.includeComments = false;
				this.lastNonCommentTokenLine = 0;
				this.trailingSemicolonSuiteEnd = undefined;
				expr = this.parseYieldOrStarExpressions();
			} catch (_error) {
				throw this.errorAt(
					token,
					"f-string: invalid syntax in interpolated expression",
				);
			}

			// The lexer always synthesizes a trailing `NEWLINE` before `EOF`
			// (see `Lexer.tokenize`), which isn't leftover content — consume it
			// before checking for anything real left over.
			this.match(TokenType.NEWLINE);
			hasLeftover = !this.isAtEnd();
		} finally {
			this.tokens = savedTokens;
			this.current = savedCurrent;
			this.includeComments = savedIncludeComments;
			this.lastNonCommentTokenLine = savedLastLine;
			this.trailingSemicolonSuiteEnd = savedTrailingSemi;
		}

		if (hasLeftover) {
			throw this.errorAt(
				token,
				"f-string: invalid syntax in interpolated expression",
			);
		}

		return expr;
	}

	// ==== Parser utilities ====

	/**
	 * Consumes the current token if it matches `type`.
	 * @param type Token type to accept.
	 * @returns `true` (and advances) if the current token matched `type`; otherwise `false`.
	 */
	private match(type: TokenType): boolean {
		if (this.peek().type === type) {
			this.advance();
			return true;
		}
		return false;
	}

	/**
	 * Reports whether the current token (comments skipped) is of `type`, without consuming it.
	 * @param type Token type to test for.
	 * @returns `true` if the current token matches `type`.
	 */
	private check(type: TokenType): boolean {
		return this.peek().type === type;
	}

	/**
	 * Reports whether the token immediately after the current one is of
	 * `type`, without consuming anything. Unlike {@link check}, this looks
	 * at the raw next token and does not skip comments.
	 * @param type Token type to test for.
	 * @returns `true` if the next raw token matches `type`.
	 */
	private checkNext(type: TokenType): boolean {
		return this.tokens[this.current + 1].type === type;
	}

	/**
	 * Reports whether the parser has consumed all tokens (reached `EOF`).
	 * @returns `true` at end of input.
	 */
	private isAtEnd(): boolean {
		return this.peek().type === TokenType.EOF;
	}

	/**
	 * Returns the current token without consuming it. As a side effect,
	 * any `COMMENT` tokens at the current position are skipped over and
	 * buffered into {@link pendingComments} so callers never observe them
	 * directly (comments are re-attached to statements elsewhere). The
	 * lexer always terminates the token stream with a real `EOF` token, so
	 * this comment-skipping loop always stops there and `this.current`
	 * never runs past the end of {@link tokens}.
	 * @returns The current non-comment token.
	 */
	private peek(): Token {
		const token = this.tokens[this.current];
		if (token.type !== TokenType.COMMENT) {
			return token;
		}
		return this.skipCommentsAndPeek();
	}

	/**
	 * Slow path for {@link peek} when the current token is a `COMMENT`:
	 * buffers all consecutive comment tokens into {@link pendingComments}
	 * and returns the next non-comment token.
	 */
	private skipCommentsAndPeek(): Token {
		let currentIndex = this.current;
		let token = this.tokens[currentIndex];
		while (token.type === TokenType.COMMENT) {
			this.pendingComments.push({
				nodeType: "Comment",
				value: token.value,
				inline: token.lineno === this.lastNonCommentTokenLine,
				lineno: token.lineno,
				col_offset: token.col_offset,
				end_lineno: token.end_lineno,
				end_col_offset: token.end_col_offset,
			});
			currentIndex++;
			token = this.tokens[currentIndex];
		}
		this.current = currentIndex;
		return token;
	}

	/**
	 * Returns the raw token immediately after the current position, without
	 * skipping comments and without consuming anything.
	 * @returns The next raw token.
	 */
	private peekNext(): Token {
		return this.tokens[this.current + 1];
	}

	/**
	 * Consumes and returns the current token, updating
	 * {@link lastNonCommentTokenLine} when comments are enabled and the
	 * consumed token isn't a comment or newline (used to detect inline vs.
	 * standalone comments).
	 * @returns The token that was just consumed.
	 */
	private advance(): Token {
		// Every call site checks/peeks the current token first, which is
		// never EOF when advance() is reached, so the isAtEnd() guard other
		// token-consuming helpers use isn't needed here.
		const token = this.tokens[this.current++];

		// Track the line number of non-comment, non-newline tokens when
		// comment attachment is enabled.
		if (
			this.includeComments &&
			token.type !== TokenType.COMMENT &&
			token.type !== TokenType.NEWLINE
		) {
			this.lastNonCommentTokenLine = token.end_lineno;
		}

		return token;
	}

	/**
	 * Returns the most recently consumed token.
	 * @returns The token at the position just before the current cursor.
	 */
	private previous(): Token {
		return this.tokens[this.current - 1];
	}

	/**
	 * Computes a compound statement's end position from its clause bodies,
	 * mirroring CPython: a block's `end_lineno`/`end_col_offset` is that of
	 * its own last statement, not of the `DEDENT` token that closes it (the
	 * last token consumed by {@link parseSuite} is the `DEDENT`, whose own
	 * position is the following line, not useful here). `groups` should be
	 * passed in ascending priority order (e.g. `body` before `orelse`) —
	 * the last non-empty group wins, matching which clause CPython considers
	 * the statement's true tail (an `else`/`finally` clause overrides the
	 * primary body).
	 * @param groups Candidate statement lists, lowest priority first.
	 * @returns The end position of the last statement in the highest-priority non-empty group, or of the last consumed token if every group is empty.
	 */
	private lastStmtEnd(...groups: (Located[] | undefined)[]): {
		end_lineno: number;
		end_col_offset: number;
	} {
		// A trailing `;` on the suite just parsed extends the *compound*
		// statement's own end past it (see `trailingSemicolonSuiteEnd`'s
		// docstring); consume it here so it doesn't leak into unrelated
		// later end-position computations.
		if (this.trailingSemicolonSuiteEnd) {
			const end = this.trailingSemicolonSuiteEnd;
			this.trailingSemicolonSuiteEnd = undefined;
			return { end_lineno: end.lineno, end_col_offset: end.col_offset };
		}
		for (let i = groups.length - 1; i >= 0; i--) {
			const group = groups[i];
			if (group && group.length > 0) {
				const last = group[group.length - 1];
				// Every statement this parser produces always carries its own
				// end position (set at construction time), so these are never
				// actually undefined here.
				return {
					end_lineno: last.end_lineno as number,
					end_col_offset: last.end_col_offset as number,
				};
			}
		}
		// Every call site passes at least one non-empty statement group —
		// every suite this parser produces has >=1 statement — so this
		// fallback is unreachable defensive code.
		/* v8 ignore next */
		const token = this.previous();
		/* v8 ignore next 4 */
		return {
			end_lineno: token.end_lineno,
			end_col_offset: token.end_col_offset,
		};
	}

	/**
	 * Advances a source position past `text`, accounting for any embedded
	 * newlines (each resets the column to 0), used to compute real source
	 * positions for pieces of an f-string/t-string's content without
	 * re-scanning from the token's start each time.
	 * @param pos The starting position.
	 * @param text The text being "consumed" from `pos`.
	 * @returns The position immediately after `text`.
	 */
	private advancePosition(pos: SourcePosition, text: string): SourcePosition {
		let { lineno, col_offset } = pos;
		const len = text.length;
		for (let i = 0; i < len; i++) {
			const code = text.charCodeAt(i);
			if (code < 0x80) {
				if (code === 10) {
					lineno++;
					col_offset = 0;
				} else {
					col_offset++;
				}
			} else {
				const bytes = utf8LengthAt(text, i);
				col_offset += bytes;
				if (bytes === 4) {
					i++;
				}
			}
		}
		return { lineno, col_offset };
	}

	/**
	 * Recursively shifts `node` and every descendant's `lineno`/`col_offset`/
	 * `end_lineno`/`end_col_offset` from the local `(1, 0)`-relative
	 * coordinates a nested {@link Parser} instance produces (parsing just an
	 * f-string/t-string interpolation's expression text in isolation) into
	 * real source coordinates anchored at `base`. Only positions on the
	 * subtree's first local line have their column shifted — later lines
	 * already have source-relative columns, since the interpolation's
	 * expression text is a verbatim slice of the real source (same line
	 * breaks), only the first line is missing `base`'s column offset.
	 * @param node The subtree to shift, mutated in place.
	 * @param base The real source position of the subtree's local `(1, 0)` origin.
	 */
	private shiftToSourcePosition(node: unknown, base: SourcePosition): void {
		if (!node || typeof node !== "object") return;
		const rec = node as Record<string, unknown>;

		if (typeof rec.lineno === "number") {
			if (rec.lineno === 1) {
				rec.col_offset = (rec.col_offset as number) + base.col_offset;
			}
			rec.lineno += base.lineno - 1;
		}
		if (typeof rec.end_lineno === "number") {
			if (rec.end_lineno === 1) {
				rec.end_col_offset = (rec.end_col_offset as number) + base.col_offset;
			}
			rec.end_lineno += base.lineno - 1;
		}

		for (const key in rec) {
			if (key === "nodeType") continue;
			const value = rec[key];
			if (Array.isArray(value)) {
				for (let i = 0; i < value.length; i++) {
					this.shiftToSourcePosition(value[i], base);
				}
			} else if (value && typeof value === "object") {
				this.shiftToSourcePosition(value, base);
			}
		}
	}

	/**
	 * Consumes the current token if it matches `type`, otherwise raises a syntax error.
	 * @param type Expected token type.
	 * @param message Error message to use if the current token doesn't match.
	 * @returns The consumed token.
	 * @throws {ParseError} If the current token is not of `type`.
	 */
	private consume(type: TokenType, message: string): Token {
		if (this.check(type)) {
			return this.advance();
		}
		throw this.error(message);
	}

	/**
	 * Builds a {@link ParseError} for `message`, positioned at the current token.
	 * @param message Description of the syntax error.
	 * @returns A `ParseError` ready to be thrown, carrying the current token's source location.
	 */
	private error(message: string): ParseError {
		const token = this.peek();
		const error = new Error(
			`${message} at line ${token.lineno}, column ${token.col_offset}`,
		) as ParseError;
		error.lineno = token.lineno;
		error.col_offset = token.col_offset;
		error.end_lineno = token.end_lineno;
		error.end_col_offset = token.end_col_offset;
		return error;
	}

	/**
	 * Builds a {@link ParseError} for `message`, positioned at `token`
	 * (rather than the current token — see {@link error}).
	 * @param token The token whose source location the error should carry.
	 * @param message Description of the syntax error.
	 * @returns A `ParseError` ready to be thrown, carrying `token`'s source location.
	 */
	private errorAt(token: Token, message: string): ParseError {
		const error = new Error(
			`${message} at line ${token.lineno}, column ${token.col_offset}`,
		) as ParseError;
		error.lineno = token.lineno;
		error.col_offset = token.col_offset;
		error.end_lineno = token.end_lineno;
		error.end_col_offset = token.end_col_offset;
		return error;
	}

	/**
	 * Recursively checks that an expression is a syntactically valid
	 * assignment target (name, attribute, subscript, list/tuple of targets,
	 * or a starred target), matching CPython's assignment-target rules.
	 * @param expr The expression to validate as an assignment target.
	 * @throws {ParseError} If `expr` (or one of its nested elements) cannot be assigned to.
	 */
	private validateAssignmentTarget(expr: ExprNode): void {
		switch (expr.nodeType) {
			case "Name":
			case "Attribute":
			case "Subscript":
			case "List":
			case "Tuple":
				// These are valid assignment targets
				break;
			case "Starred":
				// Starred expressions are valid in assignment contexts
				this.validateAssignmentTarget(expr.value);
				break;
			case "Constant":
				throw this.error(`cannot assign to literal`);
			case "BinOp":
			case "UnaryOp":
			case "Call":
			case "Compare":
				throw this.error(`cannot assign to expression`);
			default:
				throw this.error(`cannot assign to ${expr.nodeType}`);
		}

		// For containers, validate all elements
		if (expr.nodeType === "List" || expr.nodeType === "Tuple") {
			for (const elt of expr.elts) {
				this.validateAssignmentTarget(elt);
			}
		}
	}

	/**
	 * Checks that an expression is a valid target for augmented assignment
	 * (`+=`, `-=`, etc.), matching CPython's stricter rule: only a single
	 * `Name`, `Attribute`, or `Subscript` is allowed — unlike plain
	 * assignment, tuples, lists, and starred targets are rejected.
	 * @param expr The expression to validate as an augmented-assignment target.
	 * @throws {ParseError} If `expr` is not a `Name`, `Attribute`, or `Subscript`.
	 */
	private validateAugAssignTarget(expr: ExprNode): void {
		switch (expr.nodeType) {
			case "Name":
			case "Attribute":
			case "Subscript":
				return;
			case "Tuple":
				throw this.error(
					`'tuple' is an illegal expression for augmented assignment`,
				);
			case "List":
				throw this.error(
					`'list' is an illegal expression for augmented assignment`,
				);
			case "Starred":
				throw this.error(
					`'starred' is an illegal expression for augmented assignment`,
				);
			default:
				this.validateAssignmentTarget(expr);
		}
	}

	/**
	 * PEP 798 allows a full expression after a leading `**` in a dict
	 * comprehension or `*` in a generator. Until we reach the following
	 * token this could also be a display, where the operand must bind at
	 * bitwise-or precedence. Grouping parentheses start before the inner
	 * node, so they exempt even a low-precedence expression from that check.
	 */
	private parseUnpackingHead(): ExprNode {
		const start = this.peek();
		const value = this.parseTest();
		if (
			!this.isComprehensionStart() &&
			start.lineno === value.lineno &&
			start.col_offset === value.col_offset &&
			(value.nodeType === "BoolOp" ||
				value.nodeType === "Compare" ||
				value.nodeType === "IfExp" ||
				value.nodeType === "Lambda" ||
				(value.nodeType === "UnaryOp" && value.op.nodeType === "Not"))
		) {
			throw this.errorAt(start, "invalid syntax");
		}
		return value;
	}

	/**
	 * Parses a `test`, or a starred expression (`*expr`) used as an element
	 * of a list/tuple/call-argument context.
	 * @param mayStartGenerator Whether a leading star can introduce a generator.
	 * @returns The parsed expression, or a `Starred` node.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseTestOrStarred(mayStartGenerator = false): ExprNode {
		if (this.match(TokenType.STAR)) {
			const start = this.previous();
			const value = mayStartGenerator
				? this.parseUnpackingHead()
				: this.parseExpr();
			return {
				nodeType: "Starred",
				value,
				ctx: this.createLoad(),
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}
		return this.parseTest();
	}

	/**
	 * Parses a comma-separated list of (possibly starred) test expressions,
	 * collapsing into a `Tuple` when more than one element is present
	 * (trailing comma allowed). Used for expression statements and
	 * assignment left-hand sides that may include starred targets.
	 * @param allowNamed Whether items may be unparenthesized walruses
	 * (`star_named_expressions`, as in a match subject) rather than plain
	 * `star_expressions`.
	 * @returns The single expression, or a `Tuple` node.
	 * @throws {ParseError} On malformed expression syntax.
	 */
	private parseTestListWithStar(allowNamed = false): ExprNode {
		const start = this.peek();
		const parseItem = () =>
			allowNamed ? this.parseStarNamedExpression() : this.parseTestOrStarred();
		const expr = parseItem();

		if (this.match(TokenType.COMMA)) {
			const elts = [expr];

			// Handle trailing commas and additional elements. `=` also ends
			// the list: a single-element assignment target can end in a
			// trailing comma with nothing after it (`x, = y`), making a
			// single-element `Tuple` target rather than starting a new one.
			while (
				!this.check(TokenType.NEWLINE) &&
				!this.isAtEnd() &&
				!this.check(TokenType.RPAR) &&
				!this.check(TokenType.RSQB) &&
				!this.check(TokenType.RBRACE) &&
				!this.check(TokenType.EQUAL) &&
				!this.check(TokenType.COLON)
			) {
				elts.push(parseItem());
				if (!this.match(TokenType.COMMA)) break;
			}

			return {
				nodeType: "Tuple",
				elts,
				ctx: this.createLoad(),
				lineno: start.lineno,
				col_offset: start.col_offset,
				end_lineno: this.previous().end_lineno,
				end_col_offset: this.previous().end_col_offset,
			};
		}

		return expr;
	}

	// ==== Type parameter parsing ====

	/**
	 * Parses an optional PEP 695 `[...]` type-parameter list on a
	 * `def`/`class`/`type` statement: regular `TypeVar`s (with optional
	 * `: bound` and `= default`), `*Ts` `TypeVarTuple`s, and `**P` `ParamSpec`s.
	 * @returns The parsed type parameters, or an empty array if no `[` is present.
	 * @throws {ParseError} On malformed type-parameter syntax.
	 */
	private parseTypeParams(): TypeParamNode[] {
		const params: TypeParamNode[] = [];

		if (!this.match(TokenType.LSQB)) {
			return params;
		}

		do {
			const start = this.peek();

			// Check for ParamSpec (**P)
			if (this.match(TokenType.DOUBLESTAR)) {
				const name = this.consume(
					TokenType.NAME,
					"Expected parameter name after '**'",
				).value;
				let default_value: ExprNode | undefined;

				if (this.match(TokenType.EQUAL)) {
					default_value = this.parseTestOrStarred();
				}

				params.push({
					nodeType: "ParamSpec",
					name,
					default_value,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				});
			} // Check for TypeVarTuple (*Ts)
			else if (this.match(TokenType.STAR)) {
				const name = this.consume(
					TokenType.NAME,
					"Expected parameter name after '*'",
				).value;
				let default_value: ExprNode | undefined;

				if (this.match(TokenType.EQUAL)) {
					default_value = this.parseTestOrStarred();
				}

				params.push({
					nodeType: "TypeVarTuple",
					name,
					default_value,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				});
			} // Regular TypeVar (T, T: bound, T = default)
			else {
				const name = this.consume(
					TokenType.NAME,
					"Expected type parameter name",
				).value;
				let bound: ExprNode | undefined;
				let default_value: ExprNode | undefined;

				// Parse bound (T: SomeBound)
				if (this.match(TokenType.COLON)) {
					bound = this.parseTest();
				}

				// Parse default value (T = SomeDefault)
				if (this.match(TokenType.EQUAL)) {
					default_value = this.parseTestOrStarred();
				}

				params.push({
					nodeType: "TypeVar",
					name,
					bound,
					default_value,
					lineno: start.lineno,
					col_offset: start.col_offset,
					end_lineno: this.previous().end_lineno,
					end_col_offset: this.previous().end_col_offset,
				});
			}
		} while (this.match(TokenType.COMMA) && !this.check(TokenType.RSQB));

		this.consume(TokenType.RSQB, "Expected ']' after type parameters");
		return params;
	}
}

// ==== Main parse functions ====

/**
 * Parses Python source code from a string into an AST, mirroring
 * CPython's `ast.parse`.
 * @param source Python source code to parse.
 * @param options Parsing options; see {@link ParseOptions}.
 * @returns The root `Module` AST node.
 * @throws {ParseError} On any syntax error in `source`.
 */
export function parse(source: string, options: ParseOptions = {}): Module {
	const parser = new Parser(source, options);
	return parser.parse();
}

/**
 * Parses Python source code from a file path. Not yet implemented: this is
 * a Node.js-oriented placeholder — read the file's contents yourself and
 * pass them to {@link parse} instead.
 * @param _filename Path to the Python source file (currently unused).
 * @param _options Parsing options; see {@link ParseOptions} (currently unused).
 * @returns Never returns.
 * @throws {Error} Always — this function is not implemented.
 */
export function parseFile(
	_filename: string,
	_options: ParseOptions = {},
): Module {
	// This would need to be implemented based on the environment
	// For now, just provide the interface
	throw new Error(
		"parseFile not implemented - read file content and use parse() instead",
	);
}

// ==== Additional utility functions ====

/**
 * Parses `source` and evaluates its first expression statement as a Python
 * literal, mirroring CPython's `ast.literal_eval`. Supports constants,
 * lists, tuples, sets, dicts (no unpacking), and unary/binary +/- on
 * numeric literals.
 * @param source Python source containing a single literal expression.
 * @returns The evaluated JavaScript value corresponding to the literal.
 * @throws {Error} If `source` contains no expression statement, or the
 * expression isn't a supported literal form.
 */
// biome-ignore lint/suspicious/noExplicitAny: Function evaluates Python literals which can be any type
export function literalEval(source: string): any {
	// For literal evaluation, we just parse the source and evaluate the first expression
	const ast = parse(source);

	// Find the first expression statement
	for (const stmt of ast.body) {
		if (stmt.nodeType === "Expr") {
			return evaluateLiteral(stmt.value);
		}
	}

	throw new Error("No expression found to evaluate");
}

/**
 * Recursively evaluates an expression node as a Python literal (constant,
 * list, tuple, dict, set, or +/- unary/binary op on numbers), the worker
 * behind {@link literalEval}.
 * @param node The expression node to evaluate.
 * @returns The evaluated JavaScript value.
 * @throws {Error} If `node` (or a nested key/value) isn't a supported
 * literal form, e.g. an unrecognized node type.
 */
// biome-ignore lint/suspicious/noExplicitAny: Function evaluates Python literals which can be any type
function evaluateLiteral(node: ExprNode): any {
	switch (node.nodeType) {
		case "Constant":
			return node.value;
		case "List":
			return node.elts.map(evaluateLiteral);
		case "Tuple":
			return node.elts.map(evaluateLiteral);
		case "Dict": {
			// biome-ignore lint/suspicious/noExplicitAny: Dictionary values can be any type
			const result: Record<string, any> = {};
			for (let i = 0; i < node.keys.length; i++) {
				// `Dict.keys` allows `null` (for CPython AST shape parity with
				// `**dict` unpacking), but this parser's dict-literal grammar
				// never actually produces `**` entries, so a key here is
				// always a real expression.
				const key = node.keys[i] as ExprNode;
				const keyValue = evaluateLiteral(key);
				const value = evaluateLiteral(node.values[i]);
				result[keyValue] = value;
			}
			return result;
		}
		case "Set":
			return new Set(node.elts.map(evaluateLiteral));
		case "UnaryOp": {
			const operand = evaluateLiteral(node.operand);
			if (node.op.nodeType === "UAdd") {
				// `+bigint` throws in JS (unlike `-bigint`, which works), so
				// bigint operands must bypass the unary-plus coercion.
				if (operand instanceof PyComplex || typeof operand === "bigint") {
					return operand;
				}
				return +operand;
			} else if (node.op.nodeType === "USub") {
				return operand instanceof PyComplex
					? new PyComplex(-operand.real, -operand.imag)
					: -operand;
			}
			break;
		}
		case "BinOp": {
			const left = evaluateLiteral(node.left);
			const right = evaluateLiteral(node.right);
			if (left instanceof PyComplex || right instanceof PyComplex) {
				const l = left instanceof PyComplex ? left : new PyComplex(left, 0);
				const r = right instanceof PyComplex ? right : new PyComplex(right, 0);
				if (node.op.nodeType === "Add") {
					return new PyComplex(l.real + r.real, l.imag + r.imag);
				} else if (node.op.nodeType === "Sub") {
					return new PyComplex(l.real - r.real, l.imag - r.imag);
				}
			}
			// JS's `+`/`-` throw when mixing a `bigint` with a plain
			// `number` (e.g. a huge-int literal combined with a float);
			// only keep bigint+bigint precise, since Python itself
			// promotes an int-float mix to float.
			if (typeof left === "bigint" && typeof right === "bigint") {
				if (node.op.nodeType === "Add") return left + right;
				if (node.op.nodeType === "Sub") return left - right;
			} else {
				const l = Number(left);
				const r = Number(right);
				if (node.op.nodeType === "Add") return l + r;
				if (node.op.nodeType === "Sub") return l - r;
			}
			break;
		}
	}

	throw new Error(`Cannot evaluate ${node.nodeType} in literal context`);
}

/**
 * Copies source-location fields (`lineno`, `col_offset`, `end_lineno`,
 * `end_col_offset`) from `oldNode` onto `newNode`, mirroring CPython's
 * `ast.copy_location`. Useful when synthesizing or replacing AST nodes
 * that must retain their original position for error reporting.
 * @param newNode The node to receive the location.
 * @param oldNode The node to copy the location from.
 * @returns `newNode`, mutated in place.
 */
export function copyLocation(newNode: ASTNode, oldNode: ASTNode): ASTNode {
	newNode.lineno = oldNode.lineno;
	newNode.col_offset = oldNode.col_offset;
	newNode.end_lineno = oldNode.end_lineno;
	newNode.end_col_offset = oldNode.end_col_offset;
	return newNode;
}

/**
 * Recursively fills in missing `lineno`/`col_offset`/`end_lineno`/
 * `end_col_offset` fields on `node` and all its descendants by inheriting
 * them from the nearest ancestor that has them (or `(1, 0, 1, 0)` at the
 * root), mirroring CPython's `ast.fix_missing_locations`. Useful after
 * hand-constructing or transforming AST nodes that lack location info.
 * @param node The AST node (typically a `Module`) to fix in place.
 * @returns `node`, mutated in place.
 */
export function fixMissingLocations(node: ASTNode): ASTNode {
	function fix(
		// biome-ignore lint/suspicious/noExplicitAny: Supposed to be any
		node: any,
		parentLineno = 1,
		parentColOffset = 0,
		parentEndLineno = 1,
		parentEndColOffset = 0,
	): void {
		if (!node || typeof node !== "object") return;

		// Set missing location attributes from parent
		if (node.lineno === undefined && "lineno" in node) {
			node.lineno = parentLineno;
		}
		if (node.col_offset === undefined && "col_offset" in node) {
			node.col_offset = parentColOffset;
		}
		if (node.end_lineno === undefined && "end_lineno" in node) {
			node.end_lineno = parentEndLineno;
		}
		if (node.end_col_offset === undefined && "end_col_offset" in node) {
			node.end_col_offset = parentEndColOffset;
		}

		// Recursively fix child nodes
		for (const key in node) {
			const value = node[key];
			if (Array.isArray(value)) {
				for (let i = 0; i < value.length; i++) {
					fix(
						value[i],
						node.lineno || parentLineno,
						node.col_offset || parentColOffset,
						node.end_lineno || parentEndLineno,
						node.end_col_offset || parentEndColOffset,
					);
				}
			} else if (value && typeof value === "object" && "nodeType" in value) {
				fix(
					value,
					node.lineno || parentLineno,
					node.col_offset || parentColOffset,
					node.end_lineno || parentEndLineno,
					node.end_col_offset || parentEndColOffset,
				);
			}
		}
	}

	fix(node);
	return node;
}

/**
 * Recursively increments the `lineno` and `end_lineno` of `node` and all
 * its descendants by `n`, mirroring CPython's `ast.increment_lineno`.
 * Useful when splicing a parsed AST fragment into a larger source file at
 * a known line offset.
 * @param node The AST node (typically a `Module`) to adjust in place.
 * @param n Number of lines to add to every line number (default `1`).
 * @returns `node`, mutated in place.
 */
export function incrementLineno(node: ASTNode, n: number = 1): ASTNode {
	// biome-ignore lint/suspicious/noExplicitAny: Function needs to traverse any AST node structure
	function increment(node: any): void {
		if (!node || typeof node !== "object") return;

		// Increment line numbers
		if (typeof node.lineno === "number") {
			node.lineno += n;
		}
		if (typeof node.end_lineno === "number") {
			node.end_lineno += n;
		}

		// Recursively increment child nodes
		for (const key in node) {
			const value = node[key];
			if (Array.isArray(value)) {
				for (let i = 0; i < value.length; i++) {
					increment(value[i]);
				}
			} else if (value && typeof value === "object") {
				increment(value);
			}
		}
	}

	increment(node);
	return node;
}
