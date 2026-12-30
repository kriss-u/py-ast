import { importsBarryAsFLUFL } from "./future.js";
import type {
	Arg,
	Arguments,
	ASTNodeUnion,
	CmpOpNode,
	Comment,
	ExprNode,
	Keyword,
	ModuleNode,
	OperatorNode,
	StmtNode,
	UnaryOpNode,
	WithItem,
} from "./types.js";
import { PyComplex } from "./types.js";
import { NodeVisitor } from "./visitor.js";

/**
 * Relative binding power of Python operators/expression forms, used to decide
 * whether an expression must be wrapped in parentheses when unparsed inside
 * a larger expression. Higher values bind tighter (e.g. `POWER` binds tighter
 * than `TERM`). `BOR` is an alias for `EXPR` because `|` sits at the bottom of
 * the binary-operator precedence chain in CPython's grammar.
 */
enum Precedence {
	TUPLE = 0,
	YIELD = 1,
	TEST = 2,
	OR = 3,
	AND = 4,
	NOT = 5,
	CMP = 6,
	EXPR = 7,
	BOR = EXPR,
	BXOR = 8,
	BAND = 9,
	SHIFT = 10,
	ARITH = 11,
	TERM = 12,
	FACTOR = 13,
	POWER = 14,
	AWAIT = 15,
	ATOM = 16,
}

/**
 * How an f-string/t-string's literal text segments must be escaped, derived
 * from its chosen quote style. See {@link Unparser.escapeInterpolatedStringLiteral}.
 */
interface InterpolatedStringLiteralStyle {
	/** Whether the enclosing literal has a `r`/`R` prefix (backslashes/newlines are already exact source text). */
	isRaw: boolean;
	/** Whether the enclosing literal uses triple quotes (`"""`/`'''`) rather than a single quote char. */
	isTriple: boolean;
	/** The quote character (`"` or `'`) the enclosing literal uses, tripled if `isTriple`. */
	quoteChar: string;
}

/**
 * Mutable state threaded through a single `unparse` call. `source` accumulates
 * the emitted text as an array of fragments (joined once at the end);
 * `precedence` tracks the minimum precedence the currently-visited expression
 * must have to avoid parenthesization; `indent`/`indentString` track the
 * current block nesting; `isFirstStatement` suppresses the leading newline
 * before the very first statement written.
 */
interface UnparseContext {
	precedence: Precedence;
	source: string[];
	indent: number;
	indentString: string;
	isFirstStatement: boolean;
	/** An expression statement's value, the one place a `yield` may render unparenthesized. */
	bareYieldValue?: ExprNode;
	// For handling inline comments during unparsing
	inlineComments?: Comment[];
	commentsByLine?: Map<number, Comment[]>;
}

/** Compound statement node types whose body determines indentation width. */
const INDENT_BLOCK_NODES = new Set([
	"FunctionDef",
	"AsyncFunctionDef",
	"ClassDef",
	"If",
	"For",
	"While",
	"With",
	"Try",
]);

/** Node types that can contain nested statements (and thus indented blocks). */
const STMT_CONTAINER_NODES = new Set([
	"Module",
	"Interactive",
	"FunctionDef",
	"AsyncFunctionDef",
	"ClassDef",
	"If",
	"For",
	"AsyncFor",
	"While",
	"With",
	"AsyncWith",
	"Try",
	"TryStar",
	"ExceptHandler",
	"Match",
	"MatchCase",
]);

/**
 * Splits a recorded `quote_style` (e.g. `rb"""`, `f'`, `"`) into its prefix
 * letters and trailing quote delimiter without regex allocation.
 */
function splitQuoteStyle(recordedStyle: string): [string, string] {
	let i = 0;
	while (
		i < recordedStyle.length &&
		recordedStyle.charCodeAt(i) !== 34 &&
		recordedStyle.charCodeAt(i) !== 39
	) {
		i++;
	}
	return [recordedStyle.slice(0, i), recordedStyle.slice(i)];
}

/**
 * Infer the indentation string used by the original source by walking the
 * AST for the first indented block (function/class/if/for/while/with/try)
 * and comparing the `col_offset` of its first body statement to its own
 * `col_offset`. Falls back to four spaces if no usable offset is found.
 *
 * @param node - Root AST node to search.
 * @returns The detected indentation unit, e.g. `"    "` or `"\t"`.
 */
function detectIndentStyle(node: ASTNodeUnion): string {
	// Default to 4 spaces if we can't detect
	let detectedIndent = "    ";

	function traverse(n: Record<string, unknown>): void {
		const nodeType = n.nodeType as string;

		// Look for indented blocks (functions, classes, if statements, etc.)
		if (INDENT_BLOCK_NODES.has(nodeType)) {
			const body = n.body;
			if (Array.isArray(body) && body.length > 0) {
				const firstBodyStmt = body[0] as Record<string, unknown> | undefined;
				if (
					firstBodyStmt &&
					typeof firstBodyStmt.col_offset === "number" &&
					typeof n.col_offset === "number"
				) {
					const indentSize = firstBodyStmt.col_offset - n.col_offset;
					if (indentSize > 0 && indentSize <= 8) {
						detectedIndent = indentSize === 1 ? "\t" : " ".repeat(indentSize);
						return;
					}
				}
			}
		}

		// Only statement containers can hold nested compound statements; skip
		// descending into expressions, literals, and leaf nodes.
		if (!STMT_CONTAINER_NODES.has(nodeType)) {
			return;
		}

		for (const key in n) {
			const value = n[key];
			if (Array.isArray(value)) {
				for (let i = 0; i < value.length; i++) {
					const item = value[i];
					if (item && typeof item === "object") {
						traverse(item as Record<string, unknown>);
					}
				}
			} else if (value && typeof value === "object") {
				traverse(value as Record<string, unknown>);
			}
		}
	}

	traverse(node as unknown as Record<string, unknown>);
	return detectedIndent;
}

/**
 * Convert an AST node back into Python source code.
 *
 * @param node - The AST node to unparse (typically a `Module`, but any node
 *   reachable from the visitor is supported).
 * @param options - Unparsing options.
 * @param options.indent - Indentation unit to use for nested blocks. If
 *   omitted, it is auto-detected from `node` via {@link detectIndentStyle}.
 * @returns The generated Python source text.
 */
export function unparse(
	node: ASTNodeUnion,
	options: { indent?: string } = {},
): string {
	const detectedIndent = options.indent || detectIndentStyle(node);

	const context: UnparseContext = {
		precedence: Precedence.TUPLE,
		source: [],
		indent: 0,
		indentString: detectedIndent,
		isFirstStatement: true,
	};

	const unparser = new Unparser(context);
	unparser.visit(node);

	return context.source.join("");
}

/**
 * Tree-walking unparser that converts AST nodes into Python source text.
 * Extends {@link NodeVisitor} and implements one `visit_<NodeType>` method
 * per AST node kind; each writes its fragment(s) directly onto the shared
 * {@link UnparseContext}. Instances are single-use, driven by {@link unparse}.
 */
class Unparser extends NodeVisitor {
	private barryAsFLUFL = false;
	/** Cached `"\n" + indentString.repeat(level)` prefixes indexed by indent level. */
	private indentPrefixes: string[] = ["\n"];

	/**
	 * @param context - Shared mutable state (output buffer, indentation,
	 *   current precedence) that all `visit_*` methods read from and write to.
	 */
	constructor(private context: UnparseContext) {
		super();
	}

	/**
	 * Dispatches to the matching `visit_<NodeType>` method directly via the
	 * static {@link UNPARSER_DISPATCH} table, then appends any trailing inline
	 * comment attached to the node. Statement nodes may carry an
	 * `inlineComment` produced by the parser for `# comment` text following
	 * them on the same line.
	 *
	 * @param node - The AST node to render.
	 * @returns Whatever the underlying `visit_*` method returns (unused by
	 *   callers here; typed `any` to satisfy the base visitor's signature).
	 */
	// biome-ignore lint/suspicious/noExplicitAny: Visitor pattern requires dynamic return types
	visit(node: ASTNodeUnion): any {
		const method = UNPARSER_DISPATCH[node.nodeType];
		const result = method ? method.call(this, node) : this.genericVisit(node);

		// After visiting a statement node, check for inline comments
		if ("inlineComment" in node && node.inlineComment) {
			this.write("  ", node.inlineComment.value);
		}

		return result;
	}

	/**
	 * Appends 1–3 raw text fragments to the output buffer without rest-array
	 * allocation or indentation handling.
	 */
	private write(a: string, b?: string, c?: string): void {
		const src = this.context.source;
		src.push(a);
		if (b !== undefined) {
			src.push(b);
			if (c !== undefined) {
				src.push(c);
			}
		}
	}

	/**
	 * Starts a new statement line: indents to the current block depth and
	 * writes `text`. The very first statement of the whole output is written
	 * without a leading newline (tracked via `isFirstStatement`); every
	 * subsequent call prefixes a `"\n"` before indenting. The very first
	 * `fill()` call of a run always happens at `indent === 0` — every
	 * `visit_*` for a compound statement calls `fill()` for its own header
	 * line before incrementing `context.indent` — so the first call never
	 * needs indentation of its own.
	 *
	 * @param text - Text to write at the start of the new line (defaults to
	 *   empty, e.g. when the statement itself will `visit()` its content).
	 */
	private fill(text: string = ""): void {
		if (this.context.isFirstStatement) {
			this.context.isFirstStatement = false;
			this.context.source.push(text);
		} else {
			const indent = this.context.indent;
			let prefix = this.indentPrefixes[indent];
			if (prefix === undefined) {
				prefix = `\n${this.context.indentString.repeat(indent)}`;
				this.indentPrefixes[indent] = prefix;
			}
			this.context.source.push(prefix, text);
		}
	}

	/**
	 * Renders each item of `seq` via `f`, writing `inter` between consecutive
	 * items (but not before the first or after the last) — mirrors Python's
	 * `str.join` for sequences of AST nodes.
	 *
	 * @param inter - Separator text written between items.
	 * @param f - Callback that renders a single item.
	 * @param seq - Items to render.
	 */
	private interleave<T>(inter: string, f: (item: T) => void, seq: T[]): void {
		for (let i = 0; i < seq.length; i++) {
			if (i > 0) {
				this.write(inter);
			}
			f(seq[i]);
		}
	}

	/**
	 * Visits `node` with `precedence` temporarily installed as the ambient
	 * minimum precedence, restoring the previous value afterward. Used by
	 * operator visitors to tell the child expression what precedence context
	 * it is being rendered in, so the child can decide (via
	 * {@link requireParens}) whether it needs its own parentheses.
	 *
	 * @param precedence - Precedence level of the enclosing operator.
	 * @param node - Child expression to render under that precedence.
	 */
	private withPrecedence(precedence: Precedence, node: ExprNode): void {
		const oldPrecedence = this.context.precedence;
		this.context.precedence = precedence;
		this.visit(node);
		this.context.precedence = oldPrecedence;
	}

	/**
	 * Decides whether `node` must be parenthesized to be rendered correctly
	 * at a context requiring at least `precedence` binding power — true when
	 * the node's own precedence is strictly lower.
	 *
	 * @param precedence - Minimum precedence required by the surrounding
	 *   expression.
	 * @param node - Candidate child expression.
	 * @returns `true` if parentheses are required around `node`.
	 */
	private requireParens(precedence: Precedence, node: ExprNode): boolean {
		return this.getPrecedence(node) < precedence;
	}

	/**
	 * Looks up the {@link Precedence} of an expression node's operator/form.
	 * Nodes with no meaningful operator precedence (literals, calls,
	 * subscripts, etc.) are treated as {@link Precedence.ATOM}, the tightest
	 * level, so they never need parenthesization on their own account.
	 *
	 * @param node - Expression node to classify.
	 * @returns The node's binding precedence.
	 */
	private getPrecedence(node: ExprNode): Precedence {
		switch (node.nodeType) {
			case "Tuple":
				// `visit_Tuple` always writes its own `(...)` unconditionally
				// (see there), so — per this method's own stated principle —
				// it's self-delimited and never needs a caller-added
				// wrapping paren on top, i.e. `ATOM`, not the (unrelated)
				// `Precedence.TUPLE` used only as `unparse`'s loosest initial
				// context. Reporting `TUPLE` here caused a real bug: e.g. a
				// starred/IfExp/Compare operand that's an empty tuple would
				// get double-wrapped, `*(())`, once by `visit_Tuple` itself
				// and once more by the caller's precedence check.
				return Precedence.ATOM;
			case "IfExp":
			case "Lambda":
				return Precedence.TEST;
			case "BoolOp":
				return node.op.nodeType === "Or" ? Precedence.OR : Precedence.AND;
			case "UnaryOp":
				return node.op.nodeType === "Not" ? Precedence.NOT : Precedence.FACTOR;
			case "Compare":
				return Precedence.CMP;
			case "BinOp":
				return this.getBinOpPrecedence(node.op);
			case "Await":
				return Precedence.AWAIT;
			default:
				return Precedence.ATOM;
		}
	}

	/**
	 * Maps a binary `OperatorNode` to its {@link Precedence} level, following
	 * Python's operator precedence table (bitwise OR lowest, power highest
	 * among binary operators).
	 *
	 * @param op - The binary operator node.
	 * @returns The operator's binding precedence.
	 */
	private getBinOpPrecedence(op: OperatorNode): Precedence {
		switch (op.nodeType) {
			case "BitOr":
				return Precedence.BOR;
			case "BitXor":
				return Precedence.BXOR;
			case "BitAnd":
				return Precedence.BAND;
			case "LShift":
			case "RShift":
				return Precedence.SHIFT;
			case "Add":
			case "Sub":
				return Precedence.ARITH;
			case "Mult":
			case "MatMult":
			case "Div":
			case "Mod":
			case "FloorDiv":
				return Precedence.TERM;
			case "Pow":
				return Precedence.POWER;
		}
	}

	// Module visitors
	/** Renders a `Module` node: each top-level statement, in order. */
	visit_Module(node: Extract<ModuleNode, { nodeType: "Module" }>): void {
		for (const stmt of node.body) {
			this.visit(stmt);
		}
	}

	/** Renders an `Interactive` node (REPL-style statement list). */
	visit_Interactive(
		node: Extract<ModuleNode, { nodeType: "Interactive" }>,
	): void {
		for (const stmt of node.body) {
			this.visit(stmt);
		}
	}

	/** Renders an `Expression` node (a bare expression used as `eval` input). */
	visit_Expression(
		node: Extract<ModuleNode, { nodeType: "Expression" }>,
	): void {
		this.visit(node.body);
	}

	/**
	 * Writes each decorator in `decorators` on its own `@decorator` line
	 * immediately above the following `def`/`class`.
	 *
	 * @param decorators - Decorator expressions, outermost first.
	 */
	private writeDecorators(decorators: ExprNode[]): void {
		for (const decorator of decorators) {
			this.fill("@");
			this.visit(decorator);
		}
	}

	/**
	 * Determines the opening/closing quote text for an f-string/t-string,
	 * preserving the original quote style (including prefix casing and
	 * triple-quotes) captured on `node.quote_style` when available, so
	 * round-tripped literals don't silently change from `f'...'` to `f"..."`
	 * or vice versa.
	 *
	 * @param node - The `JoinedStr` (f-string) or `TemplateStr` (t-string) node.
	 * @param defaultPrefix - The prefix to fall back to when no quote style was recorded (`f"` or `t"`).
	 * @returns A tuple of `[openingDelimiter, closingQuote]`, e.g. `['f"', '"']`.
	 */
	private chooseInterpolatedStringQuotes(
		node: Extract<ExprNode, { nodeType: "JoinedStr" | "TemplateStr" }>,
		defaultPrefix: string,
	): [string, string] {
		// If we have the original quote style, use it exactly
		const recordedStyle = node.quote_style;
		if (recordedStyle !== undefined) {
			const [, quote] = splitQuoteStyle(recordedStyle);
			return [recordedStyle, quote];
		}

		// Default to double quotes if no original style info
		return [defaultPrefix, '"'];
	}

	// Statement visitors
	/** Renders a `def` statement: decorators, signature, and indented body. */
	visit_FunctionDef(
		node: Extract<StmtNode, { nodeType: "FunctionDef" }>,
	): void {
		this.writeDecorators(node.decorator_list);
		this.fill("def ");
		this.write(node.name);
		this.writeTypeParams(node.type_params);
		this.write("(");
		this.visit_arguments(node.args);
		this.write(")");
		if (node.returns) {
			this.write(" -> ");
			this.visit(node.returns);
		}
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
	}

	/** Renders a `class` statement: decorators, name, bases/keywords, and indented body. */
	visit_ClassDef(node: Extract<StmtNode, { nodeType: "ClassDef" }>): void {
		this.writeDecorators(node.decorator_list);
		this.fill("class ");
		this.write(node.name);
		this.writeTypeParams(node.type_params);
		if (node.bases.length > 0 || node.keywords.length > 0) {
			this.write("(");
			this.interleave(", ", (base) => this.visit(base), node.bases);
			if (node.bases.length > 0 && node.keywords.length > 0) {
				this.write(", ");
			}
			this.interleave(", ", (kw) => this.visit(kw), node.keywords);
			this.write(")");
		}
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
	}

	/** Renders a `return` statement, with or without a return value. */
	visit_Return(node: Extract<StmtNode, { nodeType: "Return" }>): void {
		this.fill("return");
		if (node.value) {
			this.write(" ");
			this.visit(node.value);
		}
	}

	/**
	 * Renders an assignment statement (`a = b = value`). Also re-emits any
	 * standalone/inline comments recorded on `expressionComments` that
	 * weren't already handled via `inlineComment`, so comments attached
	 * around a multi-target or wrapped assignment aren't dropped.
	 */
	visit_Assign(node: Extract<StmtNode, { nodeType: "Assign" }>): void {
		this.fill();
		this.interleave(" = ", (target) => this.visit(target), node.targets);
		this.write(" = ");
		this.visit(node.value);

		// Handle additional expression comments (avoid duplicating inlineComment)
		const assignNode = node as Extract<StmtNode, { nodeType: "Assign" }> & {
			expressionComments?: Comment[];
		};
		if (assignNode.expressionComments) {
			// Find comments that aren't already handled as inlineComment
			const inlineCommentValue = assignNode.inlineComment?.value;
			const additionalComments = assignNode.expressionComments.filter(
				(comment) => comment.value !== inlineCommentValue,
			);

			for (const comment of additionalComments) {
				if (comment.inline) {
					this.write("  ", comment.value);
				} else {
					this.write("\n", comment.value);
				}
			}
		}
	}

	/** Renders an augmented assignment statement (`a += value`, `a **= value`, ...). */
	visit_AugAssign(node: Extract<StmtNode, { nodeType: "AugAssign" }>): void {
		this.fill();
		this.visit(node.target);
		this.write(" ", this.getAugAssignOp(node.op), " ");
		this.visit(node.value);
	}

	/**
	 * Maps an `OperatorNode` to its augmented-assignment spelling (`+=`, `**=`, ...).
	 *
	 * @param op - The operator node.
	 * @returns The augmented-assignment operator text.
	 */
	private getAugAssignOp(op: OperatorNode): string {
		switch (op.nodeType) {
			case "Add":
				return "+=";
			case "Sub":
				return "-=";
			case "Mult":
				return "*=";
			case "MatMult":
				return "@=";
			case "Div":
				return "/=";
			case "Mod":
				return "%=";
			case "Pow":
				return "**=";
			case "LShift":
				return "<<=";
			case "RShift":
				return ">>=";
			case "BitOr":
				return "|=";
			case "BitXor":
				return "^=";
			case "BitAnd":
				return "&=";
			case "FloorDiv":
				return "//=";
		}
	}

	/** Renders a `for target in iter:` loop, including an optional `else:` clause. */
	visit_For(node: Extract<StmtNode, { nodeType: "For" }>): void {
		this.fill("for ");
		this.visit(node.target);
		this.write(" in ");
		this.visit(node.iter);
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
		if (node.orelse.length > 0) {
			this.fill("else:");
			this.context.indent++;
			for (const stmt of node.orelse) {
				this.visit(stmt);
			}
			this.context.indent--;
		}
	}

	/** Renders a `while test:` loop, including an optional `else:` clause. */
	visit_While(node: Extract<StmtNode, { nodeType: "While" }>): void {
		this.fill("while ");
		this.visit(node.test);
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
		if (node.orelse.length > 0) {
			this.fill("else:");
			this.context.indent++;
			for (const stmt of node.orelse) {
				this.visit(stmt);
			}
			this.context.indent--;
		}
	}

	/**
	 * Renders an `if` statement. When `orelse` is exactly a single nested
	 * `If` node, it is collapsed into an `elif` clause rather than a nested
	 * `else:\n    if ...:`, matching idiomatic Python source. This collapsing
	 * is only applied one level deep: a further `elif` chained off that first
	 * `elif`'s own `orelse` is rendered as a nested `else:`/`if` block instead
	 * of a second `elif`.
	 */
	visit_If(node: Extract<StmtNode, { nodeType: "If" }>): void {
		this.fill("if ");
		this.visit(node.test);
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
		if (node.orelse.length > 0) {
			if (node.orelse.length === 1 && node.orelse[0].nodeType === "If") {
				this.fill("elif ");
				const elifNode = node.orelse[0] as Extract<
					StmtNode,
					{ nodeType: "If" }
				>;
				this.visit(elifNode.test);
				this.write(":");
				this.context.indent++;
				for (const stmt of elifNode.body) {
					this.visit(stmt);
				}
				this.context.indent--;
				if (elifNode.orelse.length > 0) {
					this.fill("else:");
					this.context.indent++;
					for (const stmt of elifNode.orelse) {
						this.visit(stmt);
					}
					this.context.indent--;
				}
			} else {
				this.fill("else:");
				this.context.indent++;
				for (const stmt of node.orelse) {
					this.visit(stmt);
				}
				this.context.indent--;
			}
		}
	}

	/** Renders a `pass` statement. */
	visit_Pass(_node: Extract<StmtNode, { nodeType: "Pass" }>): void {
		this.fill("pass");
	}

	/** Renders a `break` statement. */
	visit_Break(_node: Extract<StmtNode, { nodeType: "Break" }>): void {
		this.fill("break");
	}

	/** Renders a `continue` statement. */
	visit_Continue(_node: Extract<StmtNode, { nodeType: "Continue" }>): void {
		this.fill("continue");
	}

	/**
	 * Renders a standalone `Comment` pseudo-statement (`# ...` text tracked
	 * by the parser as its own node, distinct from the `inlineComment`
	 * attached to other statements). Inline comments append to the current
	 * line; standalone ones start a new indented line.
	 */
	visit_Comment(node: Extract<StmtNode, { nodeType: "Comment" }>): void {
		if (node.inline) {
			// For inline comments, append to current line with a space
			this.write("  ", node.value);
		} else {
			// For standalone comments, start a new line
			this.fill(node.value);
		}
	}

	/** Renders a `del target, ...` statement. */
	visit_Delete(node: Extract<StmtNode, { nodeType: "Delete" }>): void {
		this.fill("del ");
		this.interleave(", ", (target) => this.visit(target), node.targets);
	}

	/** Renders a `nonlocal name, ...` statement. */
	visit_Nonlocal(node: Extract<StmtNode, { nodeType: "Nonlocal" }>): void {
		this.fill("nonlocal ");
		this.interleave(", ", (name) => this.write(name), node.names);
	}

	/** Renders a PEP 695 `type Name[params] = value` alias statement. */
	visit_TypeAlias(node: Extract<StmtNode, { nodeType: "TypeAlias" }>): void {
		this.fill("type ");
		this.visit(node.name);
		if (node.type_params.length > 0) {
			this.write("[");
			this.interleave(", ", (param) => this.visit(param), node.type_params);
			this.write("]");
		}
		this.write(" = ");
		this.visit(node.value);
	}

	/** Renders a `match subject:` statement with its indented `case` blocks. */
	visit_Match(node: Extract<StmtNode, { nodeType: "Match" }>): void {
		this.fill("match ");
		this.visit(node.subject);
		this.write(":");
		this.context.indent++;
		for (const case_ of node.cases) {
			this.visit(case_);
		}
		this.context.indent--;
	}

	/** Renders one `case pattern [if guard]:` clause of a `match` statement. */
	visit_MatchCase(
		node: Extract<import("./types.js").MatchCase, { nodeType: "MatchCase" }>,
	): void {
		this.fill("case ");
		this.visit(node.pattern);
		if (node.guard) {
			this.write(" if ");
			this.visit(node.guard);
		}
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
	}

	/** Renders an expression-statement (an expression evaluated for its side effects). */
	visit_Expr(node: Extract<StmtNode, { nodeType: "Expr" }>): void {
		this.fill();
		this.context.bareYieldValue = node.value;
		this.visit(node.value);
	}

	/**
	 * Renders an `import module [as alias], ...` statement, prefixed with
	 * `lazy` when `node.is_lazy` is set (PEP 810, Python 3.15+).
	 */
	visit_Import(node: Extract<StmtNode, { nodeType: "Import" }>): void {
		this.fill(node.is_lazy ? "lazy import " : "import ");
		this.interleave(", ", (alias) => this.visit(alias), node.names);
	}

	/**
	 * Renders a `from module import name, ...` statement, including relative
	 * import dots for `node.level` (e.g. `level: 2` -> `from ..module import ...`)
	 * and a `lazy` prefix when `node.is_lazy` is set (PEP 810, Python 3.15+).
	 */
	visit_ImportFrom(node: Extract<StmtNode, { nodeType: "ImportFrom" }>): void {
		this.barryAsFLUFL ||= importsBarryAsFLUFL(
			node.module,
			node.level,
			node.names,
		);
		this.fill(node.is_lazy ? "lazy from " : "from ");
		if (node.level && node.level > 0) {
			this.write(".".repeat(node.level));
		}
		if (node.module) {
			this.write(node.module);
		}
		this.write(" import ");
		this.interleave(", ", (alias) => this.visit(alias), node.names);
	}

	/** Renders a `global name, ...` statement. */
	visit_Global(node: Extract<StmtNode, { nodeType: "Global" }>): void {
		this.fill("global ");
		this.interleave(", ", (name) => this.write(name), node.names);
	}

	/** Renders a `raise [exc [from cause]]` statement. */
	visit_Raise(node: Extract<StmtNode, { nodeType: "Raise" }>): void {
		this.fill("raise");
		if (node.exc) {
			this.write(" ");
			this.visit(node.exc);
			if (node.cause) {
				this.write(" from ");
				this.visit(node.cause);
			}
		}
	}

	/** Renders a `try:` statement with its `except`, `else:`, and `finally:` clauses. */
	visit_Try(node: Extract<StmtNode, { nodeType: "Try" }>): void {
		this.fill("try:");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;

		for (const handler of node.handlers) {
			this.visit(handler);
		}

		if (node.orelse.length > 0) {
			this.fill("else:");
			this.context.indent++;
			for (const stmt of node.orelse) {
				this.visit(stmt);
			}
			this.context.indent--;
		}

		if (node.finalbody.length > 0) {
			this.fill("finally:");
			this.context.indent++;
			for (const stmt of node.finalbody) {
				this.visit(stmt);
			}
			this.context.indent--;
		}
	}

	/**
	 * Renders a `try:` statement using PEP 654 `except*` exception-group
	 * handlers, rather than delegating to `visit_ExceptHandler` (which emits
	 * plain `except`), since `TryStar` handlers always use the `except*` form.
	 */
	visit_TryStar(node: Extract<StmtNode, { nodeType: "TryStar" }>): void {
		this.fill("try:");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;

		for (const handler of node.handlers) {
			// Handle except* syntax for TryStar nodes
			this.fill("except*");
			if (handler.type) {
				this.write(" ");
				this.visit(handler.type);
				if (handler.name) {
					this.write(" as ");
					this.write(handler.name);
				}
			}
			this.write(":");
			this.context.indent++;
			for (const stmt of handler.body) {
				this.visit(stmt);
			}
			this.context.indent--;
		}

		if (node.orelse.length > 0) {
			this.fill("else:");
			this.context.indent++;
			for (const stmt of node.orelse) {
				this.visit(stmt);
			}
			this.context.indent--;
		}

		if (node.finalbody.length > 0) {
			this.fill("finally:");
			this.context.indent++;
			for (const stmt of node.finalbody) {
				this.visit(stmt);
			}
			this.context.indent--;
		}
	}

	/** Renders an `assert test[, msg]` statement. */
	visit_Assert(node: Extract<StmtNode, { nodeType: "Assert" }>): void {
		this.fill("assert ");
		this.visit(node.test);
		if (node.msg) {
			this.write(", ");
			this.visit(node.msg);
		}
	}

	/** Renders a `with item, ...:` statement and its indented body. */
	visit_With(node: Extract<StmtNode, { nodeType: "With" }>): void {
		this.fill("with ");
		this.writeWithItems(node.items);
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
	}

	/** Renders an `async with item, ...:` statement and its indented body. */
	visit_AsyncWith(node: Extract<StmtNode, { nodeType: "AsyncWith" }>): void {
		this.fill("async with ");
		this.writeWithItems(node.items);
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
	}

	/** Renders an `async for target in iter:` loop, including an optional `else:` clause. */
	visit_AsyncFor(node: Extract<StmtNode, { nodeType: "AsyncFor" }>): void {
		this.fill("async for ");
		this.visit(node.target);
		this.write(" in ");
		this.visit(node.iter);
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
		if (node.orelse.length > 0) {
			this.fill("else:");
			this.context.indent++;
			for (const stmt of node.orelse) {
				this.visit(stmt);
			}
			this.context.indent--;
		}
	}

	/** Renders an `async def` statement: decorators, signature, and indented body. */
	visit_AsyncFunctionDef(
		node: Extract<StmtNode, { nodeType: "AsyncFunctionDef" }>,
	): void {
		this.writeDecorators(node.decorator_list);
		this.fill("async def ");
		this.write(node.name);
		this.writeTypeParams(node.type_params);
		this.write("(");
		this.visit_arguments(node.args);
		this.write(")");
		if (node.returns) {
			this.write(" -> ");
			this.visit(node.returns);
		}
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
	}

	/** Renders an annotated assignment (`target: annotation[ = value]`). */
	visit_AnnAssign(node: Extract<StmtNode, { nodeType: "AnnAssign" }>): void {
		this.fill();
		// A non-simple `Name` target was parenthesized in the source
		// (`(x): int`); keeping the parens preserves `simple`, as CPython does.
		const parenthesize = !node.simple && node.target.nodeType === "Name";
		if (parenthesize) this.write("(");
		this.visit(node.target);
		if (parenthesize) this.write(")");
		this.write(": ");
		this.visit(node.annotation);
		if (node.value) {
			this.write(" = ");
			this.visit(node.value);
		}
	}

	// Expression visitors
	/**
	 * Renders a binary operator expression (`left op right`), parenthesizing
	 * either operand as needed to preserve evaluation order. Parenthesization
	 * of the whole `BinOp` expression itself (relative to whatever contains
	 * it) is decided by the caller, via `leftNeedsParens`/`rightNeedsParens`
	 * at its own parent's call site. The operand on the "non-associative"
	 * side gets extra scrutiny: for a left-associative operator, a
	 * right-hand child of *equal* precedence still needs parens (`a - (b -
	 * c)` is not the same as `a - b - c`); for the right-associative `**`
	 * operator it's the left-hand child that needs parens at equal
	 * precedence instead (`(2 ** 3) ** 2` is not the same as `2 ** 3 ** 2`).
	 */
	visit_BinOp(node: Extract<ExprNode, { nodeType: "BinOp" }>): void {
		const precedence = this.getBinOpPrecedence(node.op);

		const leftNeedsParens =
			this.requireParens(precedence, node.left) ||
			(this.getPrecedence(node.left) === precedence &&
				!this.isLeftAssociative(node.op));
		if (leftNeedsParens) this.write("(");
		this.withPrecedence(precedence, node.left);
		if (leftNeedsParens) this.write(")");

		this.write(" ", this.getBinOpSymbol(node.op), " ");

		const rightNeedsParens =
			this.requireParens(precedence, node.right) ||
			(this.getPrecedence(node.right) === precedence &&
				this.isLeftAssociative(node.op));
		if (rightNeedsParens) this.write("(");
		this.withPrecedence(precedence, node.right);
		if (rightNeedsParens) this.write(")");
	}

	/**
	 * Reports whether a binary operator is left-associative in Python.
	 * All binary operators are left-associative except `**` (power), which
	 * is right-associative (`2 ** 3 ** 2 == 2 ** (3 ** 2)`).
	 *
	 * @param op - The binary operator node.
	 * @returns `true` unless `op` is `Pow`.
	 */
	private isLeftAssociative(op: OperatorNode): boolean {
		// Most binary operators are left-associative, except power
		return op.nodeType !== "Pow";
	}

	/**
	 * Maps a binary `OperatorNode` to its source symbol (`+`, `**`, `//`, ...).
	 *
	 * @param op - The binary operator node.
	 * @returns The operator's source text.
	 */
	private getBinOpSymbol(op: OperatorNode): string {
		switch (op.nodeType) {
			case "Add":
				return "+";
			case "Sub":
				return "-";
			case "Mult":
				return "*";
			case "MatMult":
				return "@";
			case "Div":
				return "/";
			case "Mod":
				return "%";
			case "Pow":
				return "**";
			case "LShift":
				return "<<";
			case "RShift":
				return ">>";
			case "BitOr":
				return "|";
			case "BitXor":
				return "^";
			case "BitAnd":
				return "&";
			case "FloorDiv":
				return "//";
		}
	}

	/**
	 * Renders a unary operator expression (`-x`, `~x`, `not x`, `+x`).
	 * `not` is written with a trailing space (word operator); the symbolic
	 * operators (`-`, `~`, `+`) are written flush against the operand.
	 *
	 * Doesn't parenthesize itself based on the ambient `this.context.precedence`
	 * — like `visit_BinOp`, it only wraps its own operand, and relies on the
	 * caller (`visitParenthesizedIfNeeded`/`withPrecedence` at the point this
	 * node is visited as someone else's child) to wrap the whole node when the
	 * surrounding context needs it, using `getPrecedence`'s per-operator-kind
	 * value (`NOT` for `not`, `FACTOR` for `-`/`~`/`+`).
	 */
	visit_UnaryOp(node: Extract<ExprNode, { nodeType: "UnaryOp" }>): void {
		const operandPrecedence =
			node.op.nodeType === "Not" ? Precedence.NOT : Precedence.FACTOR;

		this.write(this.getUnaryOpSymbol(node.op));
		if (node.op.nodeType === "Not") this.write(" ");
		this.visitParenthesizedIfNeeded(operandPrecedence, node.operand);
	}

	/**
	 * Maps a `UnaryOpNode` to its source symbol/keyword (`~`, `not`, `+`, `-`).
	 *
	 * @param op - The unary operator node.
	 * @returns The operator's source text.
	 */
	private getUnaryOpSymbol(op: UnaryOpNode): string {
		switch (op.nodeType) {
			case "Invert":
				return "~";
			case "Not":
				return "not";
			case "UAdd":
				return "+";
			case "USub":
				return "-";
		}
	}

	/**
	 * Renders a boolean operator expression, joining `values` with
	 * `" and "`/`" or "`. An operand that is itself a `BoolOp` with the
	 * *same* operator always gets explicit parens, even though flattening
	 * it would be semantically equivalent (`and`/`or` are associative) —
	 * `values` is a flat n-ary list, so without parens a nested same-op
	 * `BoolOp` and a naturally-flat chain unparse identically and can't be
	 * told apart on re-parse. Matches CPython's own `ast.unparse`, which
	 * makes the same choice to preserve the original tree shape.
	 */
	visit_BoolOp(node: Extract<ExprNode, { nodeType: "BoolOp" }>): void {
		const precedence =
			node.op.nodeType === "Or" ? Precedence.OR : Precedence.AND;
		const opSymbol = node.op.nodeType === "Or" ? " or " : " and ";

		this.interleave(
			opSymbol,
			(value) => {
				const needsParens =
					value.nodeType === "BoolOp" && value.op.nodeType === node.op.nodeType;
				if (needsParens) {
					this.write("(");
					this.visit(value);
					this.write(")");
				} else {
					this.visitParenthesizedIfNeeded(precedence, value);
				}
			},
			node.values,
		);
	}

	/**
	 * Renders a chained comparison expression (`left op1 c1 op2 c2 ...`).
	 * Each operand is rendered at `Precedence.EXPR` (CPython's grammar:
	 * `comparison: bitor_expr (comp_op bitor_expr)*`), one level tighter
	 * than `Precedence.CMP` itself — comparisons aren't associative the way
	 * left-associative `BinOp`s are, so a `Compare` operand (equal
	 * precedence to the enclosing one) always needs parens to keep
	 * `(a == b) != c` from rendering as the chained `a == b != c`, which
	 * means something different.
	 */
	visit_Compare(node: Extract<ExprNode, { nodeType: "Compare" }>): void {
		const precedence = Precedence.EXPR;

		this.visitParenthesizedIfNeeded(precedence, node.left);
		for (let i = 0; i < node.ops.length; i++) {
			this.write(" ", this.getCmpOpSymbol(node.ops[i]), " ");
			this.visitParenthesizedIfNeeded(precedence, node.comparators[i]);
		}
	}

	/**
	 * Renders `node` under `precedence`, wrapping it in parentheses first if
	 * its own precedence is too low to appear unparenthesized there. Used by
	 * visitors (`BoolOp`, `Compare`) whose grammar productions don't already
	 * bind tighter than every lower-precedence child on their own (unlike
	 * `BinOp`/`UnaryOp`, which parenthesize inline as they render each side).
	 *
	 * @param precedence - Minimum precedence required by the surrounding
	 *   expression.
	 * @param node - Child expression to render.
	 */
	private visitParenthesizedIfNeeded(
		precedence: Precedence,
		node: ExprNode,
	): void {
		const needsParens = this.requireParens(precedence, node);
		if (needsParens) this.write("(");
		this.withPrecedence(precedence, node);
		if (needsParens) this.write(")");
	}

	/**
	 * Renders `node` as the base of a postfix trailer (`base(...)`,
	 * `base.attr`, `base[...]`), parenthesizing it if it isn't already an
	 * atom — e.g. a `Lambda`, `IfExp`, or `NamedExpr` used as a call target
	 * (`(lambda x: x)(1)`) would otherwise merge into the trailer and change
	 * meaning (`lambda x: x(1)`).
	 *
	 * @param node - The expression the trailer is applied to.
	 */
	private visitAtomBase(node: ExprNode): void {
		this.visitParenthesizedIfNeeded(Precedence.ATOM, node);
	}

	/**
	 * Renders a walrus/named expression, always parenthesized
	 * (`(target := value)`) like CPython's `ast.unparse`: that's valid in
	 * every context, whereas a bare walrus is a syntax error in many (an
	 * expression statement, a with-item) and changes meaning in others (an
	 * f-string field, where `:` would start a format spec). Since it's
	 * self-delimited, {@link getPrecedence} reports it as an atom.
	 */
	visit_NamedExpr(node: Extract<ExprNode, { nodeType: "NamedExpr" }>): void {
		this.write("(");
		this.visit(node.target);
		this.write(" := ");
		this.visit(node.value);
		this.write(")");
	}

	/** Renders a `lambda [params]: body` expression. */
	/**
	 * Renders a `lambda` expression. The body is rendered at
	 * `Precedence.TEST`: CPython's grammar (`lambdef: 'lambda' [params] ':'
	 * test`) excludes a bare `yield`/`yield from` there (`YIELD` is one
	 * level looser) — `lambda: yield x` is a syntax error, it must be
	 * `lambda: (yield x)`.
	 */
	visit_Lambda(node: Extract<ExprNode, { nodeType: "Lambda" }>): void {
		this.write("lambda");
		if (
			node.args.posonlyargs.length > 0 ||
			node.args.args.length > 0 ||
			node.args.vararg ||
			node.args.kwarg ||
			node.args.kwonlyargs.length > 0
		) {
			this.write(" ");
			this.visit_arguments(node.args);
		}
		this.write(": ");
		this.visitParenthesizedIfNeeded(Precedence.TEST, node.body);
	}

	/**
	 * Renders a conditional expression (`body if test else orelse`).
	 * CPython's grammar (`test: or_test ['if' or_test 'else' test]`)
	 * restricts both the `body` and `test` slots to `or_test` — a bare
	 * nested ternary, `lambda`, or `NamedExpr` (all `Precedence.TEST`,
	 * CPython's `namedexpr_test`/`test`) is a syntax error unparenthesized
	 * in either slot (`(a if b else c) if d else e` needs its parens, and
	 * `x if y := 1 else z` is a `SyntaxError` outright). `orelse` has no
	 * such restriction — it's the recursive `test` itself, which is how
	 * `a if b else c if d else e` chains without parens — so it's rendered
	 * bare.
	 */
	visit_IfExp(node: Extract<ExprNode, { nodeType: "IfExp" }>): void {
		this.visitParenthesizedIfNeeded(Precedence.OR, node.body);
		this.write(" if ");
		this.visitParenthesizedIfNeeded(Precedence.OR, node.test);
		this.write(" else ");
		this.withPrecedence(Precedence.TEST, node.orelse);
	}

	/**
	 * Renders an `await value` expression. CPython's grammar only allows a
	 * primary after `await` (`await_primary: 'await' primary`), so any other
	 * operand — including another `await` — is parenthesized.
	 */
	visit_Await(node: Extract<ExprNode, { nodeType: "Await" }>): void {
		this.write("await ");
		this.visitParenthesizedIfNeeded(Precedence.ATOM, node.value);
	}

	/**
	 * Renders a `yield [value]` expression, parenthesized unless it is an
	 * expression statement's whole value — like CPython's `ast.unparse`,
	 * since a bare `yield` is a syntax error in most expression contexts
	 * (call arguments, conditions, tuple items, `return` values).
	 */
	visit_Yield(node: Extract<ExprNode, { nodeType: "Yield" }>): void {
		this.writeYield(node, "yield", node.value);
	}

	/** Renders a `yield from value` expression; see {@link visit_Yield}. */
	visit_YieldFrom(node: Extract<ExprNode, { nodeType: "YieldFrom" }>): void {
		this.writeYield(node, "yield from", node.value);
	}

	/**
	 * Writes a `yield`/`yield from` expression, parenthesized unless it's
	 * the current expression statement's value.
	 * @param node - The `Yield`/`YieldFrom` node.
	 * @param keyword - `"yield"` or `"yield from"`.
	 * @param value - The yielded value, if any.
	 */
	private writeYield(
		node: ExprNode,
		keyword: string,
		value: ExprNode | undefined,
	): void {
		const bare = this.context.bareYieldValue === node;
		if (!bare) this.write("(");
		this.write(keyword);
		if (value) {
			this.write(" ");
			this.visit(value);
		}
		if (!bare) this.write(")");
	}

	/** Renders a starred expression (`*value`), e.g. in call args or assignment targets. */
	/**
	 * Renders a starred expression (`*x`). CPython's grammar restricts the
	 * operand to `bitor` (`star_expr: '*' bitor`) — a bare `BoolOp`,
	 * `Compare`, ternary, or `lambda` there is a syntax error unparenthesized
	 * (`*a or b` doesn't parse), so it's rendered at `Precedence.EXPR`.
	 */
	visit_Starred(node: Extract<ExprNode, { nodeType: "Starred" }>): void {
		this.write("*");
		this.visitParenthesizedIfNeeded(Precedence.EXPR, node.value);
	}

	/** Renders a slice (`lower:upper[:step]`) used inside a `Subscript`. */
	visit_Slice(node: Extract<ExprNode, { nodeType: "Slice" }>): void {
		if (node.lower) {
			this.visit(node.lower);
		}
		this.write(":");
		if (node.upper) {
			this.visit(node.upper);
		}
		if (node.step) {
			this.write(":");
			this.visit(node.step);
		}
	}

	/**
	 * Renders an f-string (`JoinedStr`), preserving its original quote style.
	 *
	 * A literal part with `kind: "u"` came from a `u"..."` string concatenated
	 * into the f-string (`f"{a}" u"b"`), so it's written back as its own `u`
	 * string, split out of the surrounding f-string parts, for `kind` to
	 * survive a round trip. An `f""` is appended if nothing else would make
	 * the result an f-string.
	 */
	visit_JoinedStr(node: Extract<ExprNode, { nodeType: "JoinedStr" }>): void {
		const isUnicodeLiteral = (value: ExprNode) =>
			value.nodeType === "Constant" && value.kind === "u";
		if (!node.values.some(isUnicodeLiteral)) {
			this.writeJoinedStr(node);
			return;
		}
		let pending: ExprNode[] = [];
		let wroteAny = false;
		let wroteFString = false;
		const separate = () => {
			if (wroteAny) this.write(" ");
			wroteAny = true;
		};
		const flush = () => {
			if (pending.length === 0) return;
			separate();
			this.writeJoinedStr({ ...node, values: pending });
			wroteFString = true;
			pending = [];
		};
		for (const value of node.values) {
			if (value.nodeType === "Constant" && value.kind === "u") {
				flush();
				separate();
				const literal = { ...value, quote_style: undefined };
				this.write("u", this.formatString(String(value.value), literal));
			} else {
				pending.push(value);
			}
		}
		flush();
		if (!wroteFString) this.write(' f""');
	}

	/** Renders an f-string's parts as a single `f"..."` literal. */
	private writeJoinedStr(
		node: Extract<ExprNode, { nodeType: "JoinedStr" }>,
	): void {
		const [openQuote, closeQuote] = this.chooseInterpolatedStringQuotes(
			node,
			'f"',
		);
		this.write(openQuote);
		this.writeInterpolatedStringContent(
			node.values,
			this.interpolatedStringLiteralStyle(openQuote, closeQuote),
		);
		this.write(closeQuote);
	}

	/** Renders a t-string (`TemplateStr`), preserving its original quote style. */
	visit_TemplateStr(
		node: Extract<ExprNode, { nodeType: "TemplateStr" }>,
	): void {
		const [openQuote, closeQuote] = this.chooseInterpolatedStringQuotes(
			node,
			't"',
		);
		this.write(openQuote);
		this.writeInterpolatedStringContent(
			node.values,
			this.interpolatedStringLiteralStyle(openQuote, closeQuote),
		);
		this.write(closeQuote);
	}

	/**
	 * Derives how an f-string/t-string's literal text segments must be
	 * escaped from its chosen open/close quote text.
	 * @param openQuote - The full prefix+quote text (e.g. `rf"""`).
	 * @param closeQuote - Just the quote part (e.g. `"""`).
	 */
	private interpolatedStringLiteralStyle(
		openQuote: string,
		closeQuote: string,
	): InterpolatedStringLiteralStyle {
		const prefix = openQuote.slice(0, openQuote.length - closeQuote.length);
		return {
			isRaw: /r/i.test(prefix),
			isTriple: closeQuote.length === 3,
			quoteChar: closeQuote[0],
		};
	}

	/**
	 * Writes the interior parts of an f-string/t-string (between the
	 * quotes), handling literal text segments and
	 * `{expr[!conv][:format_spec]}` replacement/interpolation fields inline.
	 * Extracted from {@link visit_JoinedStr}/{@link visit_TemplateStr}
	 * because nested format specs that are themselves f-strings (e.g.
	 * `f"{x:{width}}"`) need their content written without an extra pair of
	 * surrounding quotes.
	 *
	 * @param values - The `JoinedStr`/`TemplateStr` node's `values` to render.
	 * @param style - The enclosing f-string/t-string's raw/triple/quote-char style, for escaping literal segments.
	 * @param inFormatSpec - Whether `values` are a format spec's (see {@link escapeInterpolatedStringLiteral}).
	 */
	private writeInterpolatedStringContent(
		values: ExprNode[],
		style: InterpolatedStringLiteralStyle,
		inFormatSpec = false,
	): void {
		for (const value of values) {
			if (value.nodeType === "Constant") {
				this.write(
					this.escapeInterpolatedStringLiteral(
						String(value.value),
						style,
						inFormatSpec,
					),
				);
			} else if (
				value.nodeType === "FormattedValue" ||
				value.nodeType === "Interpolation"
			) {
				this.writeReplacementField(
					value.value,
					value.conversion,
					value.format_spec,
					style,
					value.nodeType === "Interpolation" ? value.str : undefined,
				);
			} else {
				this.visit(value);
			}
		}
	}

	/**
	 * Escapes an f-string/t-string literal text segment for safe
	 * re-embedding. `{`/`}` are always re-doubled to `{{`/`}}` (the parser's
	 * `decodeDoubledBraces` folded them the other way when reading the
	 * segment, regardless of raw-ness — braces are structurally significant
	 * in every f-string), since otherwise they'd misread as a field
	 * boundary. Raw literals need nothing else (their backslashes/newlines
	 * are already exactly the original source text); non-raw literals go
	 * through the same backslash/control-character escaping as a plain
	 * string ({@link escapeString}/{@link escapeTripleQuoted}).
	 *
	 * Inside a format spec `{{` isn't an escape (every `{` opens a nested
	 * field), so a literal brace there is written as `\x7b`/`\x7d` instead
	 * — the only way to spell one, which a raw literal can't express at all.
	 */
	private escapeInterpolatedStringLiteral(
		value: string,
		{ isRaw, isTriple, quoteChar }: InterpolatedStringLiteralStyle,
		inFormatSpec: boolean,
	): string {
		if (isRaw) return value.replace(/\{/g, "{{").replace(/\}/g, "}}");
		const escaped = isTriple
			? this.escapeTripleQuoted(value, quoteChar)
			: this.escapeString(value, quoteChar);
		return inFormatSpec
			? escaped.replace(/\{/g, "\\x7b").replace(/\}/g, "\\x7d")
			: escaped.replace(/\{/g, "{{").replace(/\}/g, "}}");
	}

	/**
	 * Writes a single `{expr[!conv][:format_spec]}` replacement/
	 * interpolation field body (braces included). Shared by
	 * {@link writeInterpolatedStringContent} (fields inline in a
	 * `JoinedStr`/`TemplateStr`) and {@link visit_FormattedValue}/
	 * {@link visit_Interpolation} (a field visited standalone). The
	 * `conversion` field holds the ASCII code point of the conversion letter
	 * (115 = `s`, 114 = `r`, 97 = `a`) as produced by CPython's `ast` module;
	 * `-1` means no conversion.
	 *
	 * `exprText` is a t-string `Interpolation.str`: like CPython's
	 * `ast.unparse`, a non-empty one is written verbatim in place of
	 * re-rendering `value`, so the original expression text (spacing, line
	 * breaks, comments) survives a round trip.
	 */
	private writeReplacementField(
		value: ExprNode,
		conversion: number,
		formatSpec: ExprNode | undefined,
		style: InterpolatedStringLiteralStyle,
		exprText?: string,
	): void {
		this.write("{");
		// If `value` renders starting with its own literal `{` (a `Dict`,
		// `DictComp`, `Set`, or `SetComp`), that `{` would sit directly next
		// to this field's own opening `{` — CPython's f-string tokenizer
		// folds a leading `{{` to an escaped literal brace before it even
		// considers field boundaries, so `f"{{1: 2}}"` doesn't mean what it
		// looks like. A space between them disambiguates, matching what
		// CPython requires source-side for the same expression.
		const exprStart = this.context.source.length;
		if (exprText) {
			this.write(exprText);
		} else if (value.nodeType === "Lambda") {
			// A bare lambda's `:` would start the field's format spec.
			this.write("(");
			this.visit(value);
			this.write(")");
		} else {
			this.visit(value);
		}
		if (this.context.source[exprStart]?.startsWith("{")) {
			this.context.source.splice(exprStart, 0, " ");
		}
		if (conversion !== -1) {
			if (conversion === 115) this.write("!s");
			else if (conversion === 114) this.write("!r");
			else if (conversion === 97) this.write("!a");
		}
		if (formatSpec) {
			this.write(":");
			if (formatSpec.nodeType === "JoinedStr") {
				this.writeInterpolatedStringContent(formatSpec.values, style, true);
			} else {
				this.visit(formatSpec);
			}
		}
		this.write("}");
	}

	/**
	 * Renders a standalone `FormattedValue` (a `{expr[!conv][:format_spec]}`
	 * replacement field visited outside of a `JoinedStr` context — not
	 * something the parser ever produces, only a hand-built AST). Assumes
	 * the default non-raw double-quote style, matching
	 * {@link chooseInterpolatedStringQuotes}'s own fallback.
	 */
	visit_FormattedValue(
		node: Extract<ExprNode, { nodeType: "FormattedValue" }>,
	): void {
		this.writeReplacementField(node.value, node.conversion, node.format_spec, {
			isRaw: false,
			isTriple: false,
			quoteChar: '"',
		});
	}

	/**
	 * Renders a standalone `Interpolation` (a t-string's
	 * `{expr[!conv][:format_spec]}` field visited outside of a `TemplateStr`
	 * context — not something the parser ever produces, only a hand-built
	 * AST). Assumes the default non-raw double-quote style, matching
	 * {@link chooseInterpolatedStringQuotes}'s own fallback.
	 */
	visit_Interpolation(
		node: Extract<ExprNode, { nodeType: "Interpolation" }>,
	): void {
		this.writeReplacementField(
			node.value,
			node.conversion,
			node.format_spec,
			{ isRaw: false, isTriple: false, quoteChar: '"' },
			node.str,
		);
	}

	/**
	 * Maps a `CmpOpNode` to its source text (`==`, `is not`, `not in`, ...).
	 *
	 * @param op - The comparison operator node.
	 * @returns The operator's source text.
	 */
	private getCmpOpSymbol(op: CmpOpNode): string {
		switch (op.nodeType) {
			case "Eq":
				return "==";
			case "NotEq":
				return this.barryAsFLUFL ? "<>" : "!=";
			case "Lt":
				return "<";
			case "LtE":
				return "<=";
			case "Gt":
				return ">";
			case "GtE":
				return ">=";
			case "Is":
				return "is";
			case "IsNot":
				return "is not";
			case "In":
				return "in";
			case "NotIn":
				return "not in";
		}
	}

	/** Renders a call expression (`func(args, kw=value, ...)`). */
	visit_Call(node: Extract<ExprNode, { nodeType: "Call" }>): void {
		this.visitAtomBase(node.func);
		this.write("(");
		this.interleave(", ", (arg) => this.visit(arg), node.args);
		if (node.args.length > 0 && node.keywords.length > 0) {
			this.write(", ");
		}
		this.interleave(", ", (kw) => this.visit(kw), node.keywords);
		this.write(")");
	}

	/** Renders a call keyword argument (`name=value`), or `**value` when `arg` is absent. */
	visit_Keyword(node: Keyword): void {
		if (node.arg) {
			this.write(node.arg, "=");
		} else {
			this.write("**");
		}
		this.visit(node.value);
	}

	/** Renders a literal constant (`None`/`True`/`False`/number/string/ellipsis). */
	visit_Constant(node: Extract<ExprNode, { nodeType: "Constant" }>): void {
		this.write(this.formatConstant(node));
	}

	/**
	 * Formats a `Constant` node's raw JS value as Python source text.
	 *
	 * @param node - The `Constant` node. Its `value` is typed `any` because it
	 * may hold any JSON-like literal produced by the parser (string, number,
	 * boolean, `null`, or the sentinel `"..."` for `Ellipsis`).
	 * @returns The Python source representation of `node.value`.
	 */
	private formatConstant(
		node: Extract<ExprNode, { nodeType: "Constant" }>,
	): string {
		const value = node.value;
		if (value === null) return "None";
		if (value === true) return "True";
		if (value === false) return "False";
		// The parser represents `Ellipsis` as the bare string `"..."`; a real
		// `"..."` string literal is told apart by its recorded `quote_style`.
		if (value === "..." && node.quote_style === undefined) return "...";
		if (typeof value === "string") {
			return this.formatString(value, node);
		}
		if (typeof value === "number") {
			// `Infinity`/`NaN` have no float literal in Python — CPython's
			// own `ast.unparse` renders them as arithmetic on `1e309` (a
			// literal that itself overflows to `inf` at parse time), the
			// same trick used here. A negative-infinity `Constant` doesn't
			// reach this branch as `-Infinity`: CPython represents `-1e1000`
			// as `UnaryOp(USub, Constant(inf))`, not a directly negative
			// constant, so `visit_UnaryOp` supplies the `-` and only the
			// positive form needs handling here.
			if (Number.isNaN(value)) return "(1e309-1e309)";
			if (!Number.isFinite(value)) return this.formatInfinity(value);
			const text = value.toString();
			// A whole-number float beyond the safe-integer range (e.g.
			// `1e20`) still renders via `toString()` as bare digits with no
			// `.`/`e` marker (JS only switches to exponential notation past
			// 1e21, unlike CPython's `repr`) - reparsing that text would
			// then hit the integer branch in `Parser.parseNumber`, which
			// (correctly, for an *actual* huge int literal) yields a
			// `bigint`, silently turning this float into an int. Appending
			// `.0` keeps it recognizable as a float on reparse; ints in the
			// safe range are unaffected since `number` already can't
			// distinguish `5` from `5.0` (a separate, accepted gap - see
			// corpus/README.md).
			if (
				!Number.isSafeInteger(value) &&
				!text.includes(".") &&
				!text.includes("e") &&
				!text.includes("E")
			) {
				return `${text}.0`;
			}
			return text;
		}
		if (value instanceof PyComplex) {
			// An imaginary literal too large for a float (`1e1000j`) holds an
			// infinite part, which `PyComplex.toString` spells `Infinity`.
			if (Object.is(value.real, 0) && !Number.isFinite(value.imag)) {
				return `${this.formatInfinity(value.imag)}j`;
			}
			return value.toString();
		}
		return String(value);
	}

	/**
	 * Spells an infinite float as `1e309` (a literal that overflows to `inf`
	 * at parse time), like CPython's `ast.unparse`, since Python has no
	 * infinity literal.
	 * @param value - `Infinity` or `-Infinity`.
	 * @returns `"1e309"` or `"-1e309"`.
	 */
	private formatInfinity(value: number): string {
		return value > 0 ? "1e309" : "-1e309";
	}

	/**
	 * Formats a string constant as a quoted Python literal. When `node` still
	 * carries its originally-recorded `quote_style` (only set on a node this
	 * library's own parser produced), that exact style — quote character,
	 * triple-quoting, and `r`/`b`/`u` prefix — is reused so the literal
	 * round-trips unchanged. Falls back to double quotes (with no prefix)
	 * when no quote style was recorded, matching this unparser's
	 * long-standing default.
	 *
	 * @param value - The raw (unescaped) string value.
	 * @param node - The `Constant` node `value` came from.
	 * @returns The quoted, escaped Python string literal.
	 */
	private formatString(
		value: string,
		node: Extract<ExprNode, { nodeType: "Constant" }>,
	): string {
		const recordedStyle = node.quote_style;
		if (recordedStyle !== undefined) {
			if (recordedStyle === '"') {
				return `"${this.escapeString(value, '"')}"`;
			}
			if (recordedStyle === "'") {
				return `'${this.escapeString(value, "'")}'`;
			}

			const [prefix, quoteStyle] = splitQuoteStyle(recordedStyle);
			const isRaw = prefix.includes("r") || prefix.includes("R");

			// Raw strings' value is the exact original source text (their
			// escape sequences were never decoded), so it's always safe to
			// write back verbatim, regardless of quote style.
			if (isRaw) {
				return `${prefix}${quoteStyle}${value}${quoteStyle}`;
			}

			if (quoteStyle === '"""' || quoteStyle === "'''") {
				const quoteChar = quoteStyle[0];
				return `${prefix}${quoteStyle}${this.escapeTripleQuoted(value, quoteChar)}${quoteStyle}`;
			}

			if (quoteStyle === '"') {
				return `${prefix}"${this.escapeString(value, '"')}"`;
			}
			// A recorded style's quote part is always one of `"""`, `'''`,
			// `"`, or `'` (see getStringQuoteStyle) — having excluded the
			// first three above, this is always `'`.
			return `${prefix}'${this.escapeString(value, "'")}'`;
		}

		// Default to double quotes if no quote-style information is available
		return `"${this.escapeString(value, '"')}"`;
	}

	/**
	 * Escapes backslashes, newlines, carriage returns, tabs, and the given
	 * quote character in `value` in a single pass so it can be embedded in a
	 * single-quoted (non-triple) Python string literal without per-call
	 * `RegExp` compilation. Returns `value` unchanged when no escaping is
	 * needed.
	 *
	 * @param value - Raw string content to escape.
	 * @param quote - The quote character (`"` or `'`) the string will be wrapped in.
	 * @returns The escaped string body (without surrounding quotes).
	 */
	private escapeString(value: string, quote: string): string {
		const quoteCode = quote.charCodeAt(0);
		const len = value.length;
		let result = "";
		let lastIndex = 0;

		for (let i = 0; i < len; i++) {
			const code = value.charCodeAt(i);
			let esc: string;
			if (code === 92) {
				esc = "\\\\";
			} else if (code === 10) {
				esc = "\\n";
			} else if (code === 13) {
				esc = "\\r";
			} else if (code === 9) {
				esc = "\\t";
			} else if (code === quoteCode) {
				esc = quoteCode === 34 ? '\\"' : "\\'";
			} else {
				continue;
			}
			if (lastIndex < i) {
				result += value.slice(lastIndex, i);
			}
			result += esc;
			lastIndex = i + 1;
		}

		if (lastIndex === 0) {
			return value;
		}
		if (lastIndex < len) {
			result += value.slice(lastIndex);
		}
		return result;
	}

	/**
	 * Escapes a non-raw triple-quoted string literal's decoded content for
	 * safe re-embedding. Unlike {@link escapeString}, literal `\n`s are left
	 * as-is (triple-quoted strings span lines natively) — but backslashes
	 * must still be escaped, or a literal backslash in the decoded value
	 * (e.g. from a source `\\n`, decoding to a literal backslash + `n`, not
	 * a newline) would read back as the start of a new escape sequence and
	 * silently change meaning on re-parse. A literal `\r` must also be
	 * escaped (unlike `\n`): CPython's tokenizer applies universal-newline
	 * translation to a *raw* `\r`/`\r\n` in the source — including inside a
	 * triple-quoted literal's body — collapsing it to `\n` on re-parse, so a
	 * `Constant.value` that came from an explicit `\r` escape (as opposed to
	 * a real source line ending) would silently become `\n` if left
	 * unescaped here. The closing delimiter (`"""`/`'''`) is also escaped if
	 * it occurs in the content, or as a lone trailing quote char that would
	 * otherwise merge with the real closing delimiter appended right after
	 * this.
	 * @param value - Decoded string content to escape.
	 * @param quoteChar - The quote character (`"` or `'`) whose tripled form delimits the literal.
	 * @returns The escaped string body (without surrounding triple quotes).
	 */
	private escapeTripleQuoted(value: string, quoteChar: string): string {
		let result = value.replace(/\\/g, "\\\\").replace(/\r/g, "\\r");
		const closing = quoteChar.repeat(3);
		result = result
			.split(closing)
			.join(`\\${quoteChar}${quoteChar}${quoteChar}`);
		if (result.endsWith(quoteChar)) {
			result = `${result.slice(0, -1)}\\${quoteChar}`;
		}
		return result;
	}

	/** Renders a bare identifier reference. */
	visit_Name(node: Extract<ExprNode, { nodeType: "Name" }>): void {
		this.write(node.id);
	}

	/**
	 * Renders attribute access (`value.attr`). A bare integer literal base
	 * (`3571`) needs a space before the `.` — CPython's tokenizer would
	 * otherwise read `3571.` as the start of a float literal and fail to
	 * find `to_bytes` after it (`3571.to_bytes(...)` is a syntax error;
	 * `(3571).to_bytes(...)` or `3571 .to_bytes(...)` both work). This
	 * matches CPython's own `ast.unparse`, which also just adds a space
	 * rather than parenthesizing.
	 */
	visit_Attribute(node: Extract<ExprNode, { nodeType: "Attribute" }>): void {
		this.visitAtomBase(node.value);
		if (this.isBareIntegerLiteral(node.value)) {
			this.write(" ");
		}
		this.write(".", node.attr);
	}

	/**
	 * Reports whether `node` renders as a bare sequence of decimal digits
	 * with no `.`/`e`/`x` (a plain `Constant` int, not a float/hex/octal/
	 * binary literal) — see {@link visit_Attribute}.
	 */
	private isBareIntegerLiteral(node: ExprNode): boolean {
		return (
			node.nodeType === "Constant" &&
			(typeof node.value === "number" || typeof node.value === "bigint") &&
			/^\d+$/.test(node.value.toString())
		);
	}

	/**
	 * Renders a subscript expression (`value[slice]`). A `Tuple` slice (as in
	 * `a[1, 2]` or `a[i, j:k]`) is unpacked and its elements interleaved with
	 * `", "` directly, rather than delegating to `visit_Tuple`, so it isn't
	 * wrapped in the parentheses `visit_Tuple` would normally add.
	 */
	visit_Subscript(node: Extract<ExprNode, { nodeType: "Subscript" }>): void {
		this.visitAtomBase(node.value);
		this.write("[");
		// A non-empty tuple slice (`a[1, 2]`) doesn't need its own `(...)` —
		// matches CPython's own `ast.unparse`. An *empty* tuple slice
		// (`a[()]`, e.g. `Unpack[tuple[()]]`) is different: `a[]` isn't
		// valid syntax at all (a subscript can't be empty), so it must
		// still render through `visit_Tuple`, which writes the `()` itself.
		// A single-element tuple slice (`a[x,]`) needs its trailing comma
		// kept, unlike the bare multi-element case — `a[x]` and `a[x,]` mean
		// different things (a plain index vs. a 1-tuple index), whereas
		// `visit_Tuple`'s own comma-adding logic doesn't apply here since
		// this branch deliberately skips the wrapping parens it would add.
		// A lone starred item is the exception: `a[*Ts]` already parses as
		// a 1-tuple, so it needs no comma.
		if (node.slice.nodeType === "Tuple" && node.slice.elts.length > 0) {
			const [onlyElt] = node.slice.elts;
			this.interleave(", ", (elt) => this.visit(elt), node.slice.elts);
			if (node.slice.elts.length === 1 && onlyElt.nodeType !== "Starred") {
				this.write(",");
			}
		} else {
			this.visit(node.slice);
		}
		this.write("]");
	}

	/** Renders a list display (`[elt, ...]`). */
	visit_List(node: Extract<ExprNode, { nodeType: "List" }>): void {
		this.write("[");
		this.interleave(", ", (elt) => this.visit(elt), node.elts);
		this.write("]");
	}

	/**
	 * Renders a tuple display. A single-element tuple gets an explicit
	 * trailing comma (`(x,)`) since `(x)` alone would just be `x` in
	 * parentheses, not a tuple.
	 */
	visit_Tuple(node: Extract<ExprNode, { nodeType: "Tuple" }>): void {
		this.write("(");
		this.interleave(", ", (elt) => this.visit(elt), node.elts);
		if (node.elts.length === 1) {
			this.write(",");
		}
		this.write(")");
	}

	/**
	 * Renders a dict display (`{key: value, ...}`). A `null` key (paired with
	 * its value) represents a `**value` unpacking entry rather than an
	 * explicit `key: value` pair.
	 */
	/**
	 * Renders a dict display (`{key: value, ...}`), including `**expr`
	 * unpacking entries (`key` is `null`). A key/value pair's `value`
	 * accepts any expression (CPython's `test`), but `**expr`'s operand
	 * binds at `bitor` precedence — same restriction as `**kwargs` in a
	 * call — so a bare `BoolOp`/`Compare`/ternary/`lambda` there needs
	 * parens (`{**a or b}` doesn't parse).
	 */
	visit_Dict(node: Extract<ExprNode, { nodeType: "Dict" }>): void {
		this.write("{");
		for (let i = 0; i < node.keys.length; i++) {
			if (i > 0) this.write(", ");
			const key = node.keys[i];
			if (key) {
				this.visit(key);
				this.write(": ");
				this.visit(node.values[i]);
			} else {
				this.write("**");
				this.visitParenthesizedIfNeeded(Precedence.EXPR, node.values[i]);
			}
		}
		this.write("}");
	}

	/** Renders a set display (`{elt, ...}`). */
	visit_Set(node: Extract<ExprNode, { nodeType: "Set" }>): void {
		this.write("{");
		this.interleave(", ", (elt) => this.visit(elt), node.elts);
		this.write("}");
	}

	/** Renders a list comprehension (`[elt for ... ]`). */
	visit_ListComp(node: Extract<ExprNode, { nodeType: "ListComp" }>): void {
		this.write("[");
		this.visit(node.elt);
		for (const generator of node.generators) {
			this.visit(generator);
		}
		this.write("]");
	}

	/** Renders a set comprehension (`{elt for ... }`). */
	visit_SetComp(node: Extract<ExprNode, { nodeType: "SetComp" }>): void {
		this.write("{");
		this.visit(node.elt);
		for (const generator of node.generators) {
			this.visit(generator);
		}
		this.write("}");
	}

	/**
	 * Renders a dict comprehension (`{key: value for ... }`), or a PEP 798
	 * unpacking one (`{**key for ... }`) when there's no `value`.
	 */
	visit_DictComp(node: Extract<ExprNode, { nodeType: "DictComp" }>): void {
		this.write("{");
		if (node.value) {
			this.visit(node.key);
			this.write(": ");
			this.visit(node.value);
		} else {
			this.write("**");
			this.visitParenthesizedIfNeeded(Precedence.EXPR, node.key);
		}
		for (const generator of node.generators) {
			this.visit(generator);
		}
		this.write("}");
	}

	/** Renders a generator expression (`(elt for ... )`). */
	visit_GeneratorExp(
		node: Extract<ExprNode, { nodeType: "GeneratorExp" }>,
	): void {
		this.write("(");
		this.visit(node.elt);
		for (const generator of node.generators) {
			this.visit(generator);
		}
		this.write(")");
	}

	/**
	 * Renders one `[async] for target in iter [if cond ...]` clause of a
	 * comprehension. Writes its own leading space (` for `/` async for `) so
	 * multiple clauses concatenate correctly when a comprehension has more
	 * than one `for`. `iter` and each `if` condition are rendered at
	 * `Precedence.OR`: CPython's grammar restricts both to `or_test` (a bare
	 * ternary or `lambda` is `test`, one level looser, and a syntax error
	 * there unparenthesized — `for x in y if a else b` doesn't parse), so
	 * either needs explicit parens whenever the source actually had one.
	 */
	visit_Comprehension(
		node: Extract<
			import("./types.js").Comprehension,
			{ nodeType: "Comprehension" }
		>,
	): void {
		if (node.is_async) {
			this.write(" async for ");
		} else {
			this.write(" for ");
		}
		this.visit(node.target);
		this.write(" in ");
		this.visitParenthesizedIfNeeded(Precedence.OR, node.iter);
		for (const if_ of node.ifs) {
			this.write(" if ");
			this.visitParenthesizedIfNeeded(Precedence.OR, if_);
		}
	}

	// Handle helper types
	/**
	 * Renders one `except [type [as name]]:` clause of a `Try` statement
	 * (plain `except`, not the `except*` form — see {@link visit_TryStar}).
	 */
	visit_ExceptHandler(
		node: Extract<
			import("./types.js").ExceptHandler,
			{ nodeType: "ExceptHandler" }
		>,
	): void {
		this.fill("except");
		if (node.type) {
			this.write(" ");
			this.visit(node.type);
			if (node.name) {
				this.write(" as ");
				this.write(node.name);
			}
		}
		this.write(":");
		this.context.indent++;
		for (const stmt of node.body) {
			this.visit(stmt);
		}
		this.context.indent--;
	}

	/** Renders one `name [as asname]` entry of an `import`/`from ... import` clause. */
	visit_Alias(
		node: Extract<import("./types.js").Alias, { nodeType: "Alias" }>,
	): void {
		this.write(node.name);
		if (node.asname) {
			this.write(" as ");
			this.write(node.asname);
		}
	}

	/** Renders one `context_expr [as optional_vars]` entry of a `with`/`async with` clause. */
	/**
	 * Writes a `with` statement's items. A lone tuple item with no `as`
	 * target gets an extra pair of parens: `with (a, b):` would reparse as
	 * two items, so the tuple is written `with ((a, b)):`.
	 * @param items - The statement's with-items.
	 */
	private writeWithItems(items: WithItem[]): void {
		const [only] = items;
		const loneTuple =
			items.length === 1 &&
			!only.optional_vars &&
			only.context_expr.nodeType === "Tuple" &&
			only.context_expr.elts.length > 0;
		if (loneTuple) this.write("(");
		this.interleave(", ", (item) => this.visit(item), items);
		if (loneTuple) this.write(")");
	}

	visit_WithItem(
		node: Extract<import("./types.js").WithItem, { nodeType: "WithItem" }>,
	): void {
		this.visit(node.context_expr);
		if (node.optional_vars) {
			this.write(" as ");
			this.visit(node.optional_vars);
		}
	}

	// Handle arguments
	/**
	 * Renders a function/lambda parameter list: positional-only params (with
	 * trailing `/`), regular params, `*args`, keyword-only params, and
	 * `**kwargs`, each with defaults aligned to the correct (rightmost)
	 * parameters. Does not write the surrounding parentheses — callers
	 * (`visit_FunctionDef`, `visit_Lambda`, etc.) are responsible for those.
	 *
	 * @param node - The `Arguments` node describing the full parameter list.
	 */
	visit_arguments(node: Arguments): void {
		const all_args = [...node.posonlyargs, ...node.args];

		for (let i = 0; i < all_args.length; i++) {
			if (i > 0) this.write(", ");
			this.visit(all_args[i]);

			// Add default values - they apply to the rightmost arguments
			const defaultIndex = i - (all_args.length - node.defaults.length);
			if (defaultIndex >= 0 && defaultIndex < node.defaults.length) {
				this.write("=");
				this.visit(node.defaults[defaultIndex]);
			}

			// Add positional-only separator
			if (i === node.posonlyargs.length - 1 && node.posonlyargs.length > 0) {
				this.write(", /");
			}
		}

		if (node.vararg) {
			if (all_args.length > 0) this.write(", ");
			this.write("*");
			this.visit(node.vararg);
		}

		if (node.kwonlyargs.length > 0) {
			if (!node.vararg) {
				this.write(all_args.length > 0 ? ", *" : "*");
			}
			for (let i = 0; i < node.kwonlyargs.length; i++) {
				this.write(", ");
				this.visit(node.kwonlyargs[i]);
				const defaultValue =
					i < node.kw_defaults.length ? node.kw_defaults[i] : undefined;
				if (defaultValue) {
					this.write("=");
					this.visit(defaultValue);
				}
			}
		}

		if (node.kwarg) {
			if (all_args.length > 0 || node.vararg || node.kwonlyargs.length > 0) {
				this.write(", ");
			}
			this.write("**");
			this.visit(node.kwarg);
		}
	}

	/** Renders a single parameter (`name[: annotation]`) within a parameter list. */
	visit_Arg(node: Arg): void {
		this.write(node.arg);
		if (node.annotation) {
			this.write(": ");
			this.visit(node.annotation);
		}
	}

	// Pattern visitors
	/** Renders a `match` literal/value pattern (`case value:`). */
	visit_MatchValue(
		node: Extract<import("./types.js").PatternNode, { nodeType: "MatchValue" }>,
	): void {
		this.visit(node.value);
	}

	/** Renders a `match` singleton pattern (`case None:`/`True`/`False`). */
	visit_MatchSingleton(
		node: Extract<
			import("./types.js").PatternNode,
			{ nodeType: "MatchSingleton" }
		>,
	): void {
		if (node.value === null) this.write("None");
		else if (node.value === true) this.write("True");
		else if (node.value === false) this.write("False");
		else this.write(String(node.value));
	}

	/** Renders a `match` sequence pattern (`case [p1, p2, ...]:`). */
	visit_MatchSequence(
		node: Extract<
			import("./types.js").PatternNode,
			{ nodeType: "MatchSequence" }
		>,
	): void {
		this.write("[");
		this.interleave(", ", (pattern) => this.visit(pattern), node.patterns);
		this.write("]");
	}

	/**
	 * Renders a `match` mapping pattern (`case {key: pattern, ..., **rest}:`).
	 */
	visit_MatchMapping(
		node: Extract<
			import("./types.js").PatternNode,
			{ nodeType: "MatchMapping" }
		>,
	): void {
		this.write("{");
		for (let i = 0; i < node.keys.length; i++) {
			if (i > 0) this.write(", ");
			this.visit(node.keys[i]);
			this.write(": ");
			this.visit(node.patterns[i]);
		}
		if (node.rest) {
			if (node.keys.length > 0) this.write(", ");
			this.write("**");
			this.write(node.rest);
		}
		this.write("}");
	}

	/**
	 * Renders a `match` class pattern (`case Cls(p1, p2, kw=p3, ...):`),
	 * combining positional sub-patterns and keyword sub-patterns.
	 */
	visit_MatchClass(
		node: Extract<import("./types.js").PatternNode, { nodeType: "MatchClass" }>,
	): void {
		this.visit(node.cls);
		this.write("(");
		this.interleave(", ", (pattern) => this.visit(pattern), node.patterns);
		for (let i = 0; i < node.kwd_attrs.length; i++) {
			if (node.patterns.length > 0 || i > 0) this.write(", ");
			this.write(node.kwd_attrs[i]);
			this.write("=");
			this.visit(node.kwd_patterns[i]);
		}
		this.write(")");
	}

	/** Renders a `match` star pattern (`*name` or bare `*` inside a sequence pattern). */
	visit_MatchStar(
		node: Extract<import("./types.js").PatternNode, { nodeType: "MatchStar" }>,
	): void {
		this.write("*");
		this.write(node.name ?? "_");
	}

	/**
	 * Renders a `match` "as" pattern (`pattern as name`), or a bare capture
	 * name / wildcard `_` when `pattern` is absent.
	 */
	visit_MatchAs(
		node: Extract<import("./types.js").PatternNode, { nodeType: "MatchAs" }>,
	): void {
		if (node.pattern) {
			// `(p as x) as y` keeps its parens: `p as x as y` doesn't parse.
			const nested =
				node.pattern.nodeType === "MatchAs" && !!node.pattern.pattern;
			if (nested) this.write("(");
			this.visit(node.pattern);
			if (nested) this.write(")");
			this.write(" as ");
		}
		this.write(node.name ?? "_");
	}

	/**
	 * Renders an "or" pattern (`p1 | p2 | ...`). CPython's grammar
	 * (`or_pattern: '|'.closed_pattern+`) restricts each alternative to a
	 * `closed_pattern`, which excludes a bare `as`-pattern (`MatchAs` with
	 * a nested `pattern`, e.g. `X() as y`) — `X() as y | Z()` is a syntax
	 * error unparenthesized, so that shape needs `(X() as y) | Z()`. A
	 * plain capture (`MatchAs` with no nested `pattern`, just a bare name)
	 * is itself already a `closed_pattern` and needs no parens.
	 */
	visit_MatchOr(
		node: Extract<import("./types.js").PatternNode, { nodeType: "MatchOr" }>,
	): void {
		this.interleave(
			" | ",
			(pattern) => {
				// A nested `MatchOr` keeps its grouping (`(0 | 1) | 2`), as in CPython.
				const needsParens =
					(pattern.nodeType === "MatchAs" && pattern.pattern !== undefined) ||
					pattern.nodeType === "MatchOr";
				if (needsParens) this.write("(");
				this.visit(pattern);
				if (needsParens) this.write(")");
			},
			node.patterns,
		);
	}

	// Helper method for type parameters
	/**
	 * Writes a PEP 695 type-parameter list (`[T, *Ts, **P]`) if `type_params`
	 * is non-empty; writes nothing otherwise.
	 *
	 * @param type_params - Type parameters declared on a `def`/`class`/`type` statement.
	 */
	private writeTypeParams(
		type_params: import("./types.js").TypeParamNode[],
	): void {
		if (type_params && type_params.length > 0) {
			this.write("[");
			this.interleave(", ", (param) => this.visit(param), type_params);
			this.write("]");
		}
	}

	// Type parameter visitors
	/** Renders a PEP 695 `TypeVar` param (`T[: bound][ = default]`). */
	visit_TypeVar(
		node: Extract<import("./types.js").TypeParamNode, { nodeType: "TypeVar" }>,
	): void {
		this.write(node.name);
		if (node.bound) {
			this.write(": ");
			this.visit(node.bound);
		}
		if (node.default_value) {
			this.write(" = ");
			this.visit(node.default_value);
		}
	}

	/** Renders a PEP 695 `ParamSpec` param (`**P[ = default]`). */
	visit_ParamSpec(
		node: Extract<
			import("./types.js").TypeParamNode,
			{ nodeType: "ParamSpec" }
		>,
	): void {
		this.write("**");
		this.write(node.name);
		if (node.default_value) {
			this.write(" = ");
			this.visit(node.default_value);
		}
	}

	/** Renders a PEP 695 `TypeVarTuple` param (`*Ts[ = default]`). */
	visit_TypeVarTuple(
		node: Extract<
			import("./types.js").TypeParamNode,
			{ nodeType: "TypeVarTuple" }
		>,
	): void {
		this.write("*");
		this.write(node.name);
		if (node.default_value) {
			this.write(" = ");
			this.visit(node.default_value);
		}
	}

	// FunctionType module visitor
	/** Renders a `FunctionType` module node: a bare `(argtypes) -> returns` type signature. */
	visit_FunctionType(
		node: Extract<
			import("./types.js").ModuleNode,
			{ nodeType: "FunctionType" }
		>,
	): void {
		this.write("(");
		this.interleave(", ", (arg) => this.visit(arg), node.argtypes);
		this.write(") -> ");
		this.visit(node.returns);
	}
}

/**
 * Static `nodeType -> visit_<NodeType>` dispatch table built once from
 * {@link Unparser.prototype} so `Unparser.visit()` avoids per-node template
 * string construction and dual camelCase/snake_case property lookups.
 */
const UNPARSER_DISPATCH: Record<
	string,
	(this: Unparser, node: ASTNodeUnion) => unknown
> = Object.create(null);

for (const name of Object.getOwnPropertyNames(Unparser.prototype)) {
	if (name.startsWith("visit_")) {
		const fn = (Unparser.prototype as unknown as Record<string, unknown>)[name];
		UNPARSER_DISPATCH[name.slice(6)] = fn as (
			this: Unparser,
			node: ASTNodeUnion,
		) => unknown;
	}
}
