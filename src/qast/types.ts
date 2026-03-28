/**
 * Canonical Quoted AST (QAST) for the narrative language.
 *
 * The QAST is the canonical intermediate representation used by:
 *   - the macro system (quote/unquote work on QAST nodes)
 *   - the compile VM (eval operates on QAST)
 *   - the runtime VM (Ast is a first-class Value)
 *
 * All three phases share the same node shapes; only the context
 * (compile vs runtime) differs.
 *
 * Design decisions:
 *   - NodeId is a plain number — simple, comparable, serializable
 *   - children is QAST[] (not NodeId[]) for the lowering phase;
 *     downstream passes can assign IDs if needed
 *   - head is always a Symbol string (e.g. "module", "if", "text")
 *   - attrs is Map<Symbol, AttrValue> for O(1) attribute lookup
 *   - meta carries source-location and hygiene information
 */

import type { SourceSpan } from "../utils/span.js";

// ─────────────────────────────────────────────────────────────────────────────
// Expansion origin — tracks where a QAST node came from
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Describes the origin of a QAST node — whether it came from source text,
 * was produced by macro expansion, or was synthesized by the compiler.
 *
 * Per goal.txt §20.7 and §29.4, diagnostics must point back to the original
 * source location for macro-generated nodes.  This metadata is threaded
 * through the normalize and IR lowering passes so that every node carries
 * sufficient provenance to trace its origin.
 *
 * The origin is stored in QMeta.origin.  When origin is absent, the node is
 * treated as a direct source node (equivalent to { type: "source" }).
 */
export interface ExpansionOrigin {
  /** Discriminator so the union is exhaustive. */
  readonly _tag: "source" | "macro" | "compiler";
}

/** The node came directly from source text (no macro expansion). */
export interface OriginSource extends ExpansionOrigin {
  readonly _tag: "source";
}

/**
 * The node was produced by macro expansion.
 * `macroName` is the macro that produced this node (e.g. "__using__").
 * `callSite` is the source span of the macro invocation site.
 */
export interface OriginMacro extends ExpansionOrigin {
  readonly _tag: "macro";
  /** Name of the macro that produced this node. */
  readonly macroName: string;
  /** Source span of the macro invocation site. */
  readonly callSite: {
    readonly line: number;
    readonly col: number;
    readonly offset: number;
  };
}

/**
 * The node was synthesized by the compiler (e.g. synthetic group wrappers,
 * injected helper nodes, or compiler-generated code chunks).
 *
 * The optional `callSite` field preserves the original XML source location
 * where the compiler-synthesized node was created.  This lets diagnostics
 * trace back from a compiler-generated node to the XML source line that
 * produced it (e.g. the `<quote>` block that generated the node).
 */
export interface OriginCompiler extends ExpansionOrigin {
  readonly _tag: "compiler";
  /** Human-readable description of why the compiler synthesized this node. */
  readonly reason: string;
  /**
   * Optional: original XML source location where this compiler node was created.
   * Used for `<quote>`-generated nodes so diagnostics can point back to the
   * XML source where the `<quote>` block appeared.
   */
  readonly callSite?: {
    readonly line: number;
    readonly col: number;
    readonly offset: number;
  };
}

export type ExpansionOriginTag = "source" | "macro" | "compiler";

// ─────────────────────────────────────────────────────────────────────────────
// Node identity
// ─────────────────────────────────────────────────────────────────────────────

/** Unique integer identity for each QAST node in a tree.
 *  IDs are assigned sequentially during lowering; the root always has id=0. */
export type NodeId = number;

/** Meta information attached to every QAST node. */
export interface QMeta {
  /** Source location of this node (line, col, offset range). */
  readonly span: SourceSpan;
  /**
   * Optional source file path this node originated from.
   * Carried from compileSource's sourcePath through CST→QAST→normalize→IR
   * so that diagnostics and logs can report the originating file.
   */
  readonly sourceFile?: string;
  /**
   * Optional origin metadata: how this node came to exist.
   * When absent, the node is a direct source node (equivalent to { _tag: "source" }).
   *
   * Threaded through normalize and IR lowering so that macro-generated nodes
   * can be traced back to their call-site origin for diagnostics.
   */
  readonly origin?: ExpansionOrigin;
}

/**
 * Construct a QMeta with span, optional sourceFile, and optional origin.
 * Prefer this helper over writing { span: ... } inline so that all meta
 * objects follow the same shape.
 */
export function makeQMeta(
  span: SourceSpan,
  sourceFile?: string,
  origin?: ExpansionOrigin,
): QMeta {
  if (sourceFile) {
    return origin
      ? Object.freeze({ span, sourceFile, origin })
      : Object.freeze({ span, sourceFile });
  }
  return origin ? Object.freeze({ span, origin }) : Object.freeze({ span });
}

/**
 * Construct a QFRef (function reference) node.
 *
 * Per goal.txt §11.6 and Task 30: function references are dedicated AST forms
 * so they are clearly inert data in quoted contexts, never executable code.
 *
 * @param id     Node ID (from the ID allocator)
 * @param name   Module-qualified function name (e.g. "Game.foo")
 * @param span   Source span
 * @param sourceFile  Optional source file path
 * @param origin Optional expansion origin
 */
export function makeQFRef(
  id: NodeId,
  name: string,
  span: SourceSpan,
  sourceFile?: string,
  origin?: ExpansionOrigin,
): QFRef {
  const attrs: Record<Symbol, AttrValue> = { name };
  return Object.freeze({
    id,
    kind: QAST_KIND.FREF,
    head: QAST_KIND.FREF,
    attrs: Object.freeze(
      Object.freeze(new Map(Object.entries(attrs) as [Symbol, AttrValue][])),
    ) as ReadonlyMap<Symbol, AttrValue> & {
      get(k: "name"): string | undefined;
    },
    children: Object.freeze([]) as readonly QAst[],
    meta: makeQMeta(span, sourceFile, origin),
  }) as QFRef;
}

/**
 * Construct a QScriptRef (script reference) node.
 *
 * Per goal.txt §11.6 and Task 30: script references are dedicated AST forms
 * so they are clearly inert data in quoted contexts, never executable code.
 *
 * @param id     Node ID (from the ID allocator)
 * @param name   Module-qualified script name (e.g. "Game.enter")
 * @param span   Source span
 * @param sourceFile  Optional source file path
 * @param origin Optional expansion origin
 */
export function makeQScriptRef(
  id: NodeId,
  name: string,
  span: SourceSpan,
  sourceFile?: string,
  origin?: ExpansionOrigin,
): QScriptRef {
  const attrs: Record<Symbol, AttrValue> = { name };
  return Object.freeze({
    id,
    kind: QAST_KIND.SCRIPT_REF,
    head: QAST_KIND.SCRIPT_REF,
    attrs: Object.freeze(
      Object.freeze(new Map(Object.entries(attrs) as [Symbol, AttrValue][])),
    ) as ReadonlyMap<Symbol, AttrValue> & {
      get(k: "name"): string | undefined;
    },
    children: Object.freeze([]) as readonly QAst[],
    meta: makeQMeta(span, sourceFile, origin),
  }) as QScriptRef;
}

// ─────────────────────────────────────────────────────────────────────────────
// Attribute values
// ─────────────────────────────────────────────────────────────────────────────

/** Values that can appear inside QAST node attributes.
 *  This is the same Value union referenced by the runtime, ensuring that
 *  compile-time literal values and runtime values share a single canonical
 *  representation. */
export type AttrValue =
  | null
  | boolean
  | number
  | string
  | QAst
  | readonly AttrValue[];

// ─────────────────────────────────────────────────────────────────────────────
// Symbol
// ─────────────────────────────────────────────────────────────────────────────

/** A Symbol is a string identifier used as a QAST head tag or attribute key.
 *  Symbols are interned: the same string always refers to the same logical
 *  concept (module, text, name, etc.). */
export type Symbol = string;

// ─────────────────────────────────────────────────────────────────────────────
// Node kind constants
// ─────────────────────────────────────────────────────────────────────────────

export const QAST_KIND = {
  // File / compile block
  FILE: "file",
  COMPILE_BLOCK: "compile_block",

  // Declarations
  MODULE: "module",
  SCRIPT: "script",
  FUNCTION: "function",
  MACRO: "macro",
  ATTR: "attr",
  VAR: "var",
  TEMP: "temp",

  // Control flow
  IF: "if",
  WHILE: "while",
  FOR_EACH: "for_each",
  BREAK: "break",
  CONTINUE: "continue",
  GROUP: "group",

  // Runtime operations
  TEXT: "text",
  INPUT: "input",
  CALL: "call",
  GOTO: "goto",
  RETURN: "return",
  END: "end",

  // Module directives (compile-time only; disappear in normalized AST)
  ALIAS: "alias",
  IMPORT: "import",
  REQUIRE: "require",
  USE: "use",

  // High-level narrative constructs (expanded to core nodes by macro)
  CHOICE: "choice",
  OPTION: "option",
  OPTIONS: "options",

  // Code (raw embedded JavaScript text)
  CODE: "code",

  // Quote / unquote (macro system)
  QUOTE: "quote",
  UNQUOTE: "unquote",

  // Function and script references — dedicated AST forms per Task 30
  // These distinguish literal references from executable code nodes.
  FREF: "fref",
  SCRIPT_REF: "script_ref",
} as const;

export type QAstKind = (typeof QAST_KIND)[keyof typeof QAST_KIND];

// ─────────────────────────────────────────────────────────────────────────────
// QAST nodes
// ─────────────────────────────────────────────────────────────────────────────

/** Every QAST node carries its kind, head symbol, attribute map, children,
 *  and metadata (source span). */
export interface QAstBase {
  readonly id: NodeId;
  readonly kind: QAstKind;
  readonly head: Symbol;
  readonly attrs: ReadonlyMap<Symbol, AttrValue>;
  readonly children: readonly QAst[];
  readonly meta: QMeta;
}

/** The top-level file node. Its sole child is the file-level compile block. */
export interface QFile extends QAstBase {
  readonly kind: "file";
  /** The single compile-block child containing all file-top items. */
  readonly children: readonly [QCompileBlock];
}

/** A compile-time block: file-top, module body, macro body.
 *  Items execute sequentially; the block's "value" is the last item's value
 *  (null for most blocks — the value is only meaningful inside
 *  function/macro/input bodies). */
export interface QCompileBlock extends QAstBase {
  readonly kind: "compile_block";
}

// Declarations

/** A named module; may contain sub-modules and all declaration/compile-block nodes. */
export interface QModule extends QAstBase {
  readonly kind: "module";
  /** Module short-name (e.g. "Game" in <module name="Game">). */
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
  readonly children: readonly QAst[];
}

/** A named runtime script; contains script-body nodes (text, input, call, etc.). */
export interface QScript extends QAstBase {
  readonly kind: "script";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
  readonly children: readonly QAst[];
}

/** A named function. Per goal.txt §8.3: function body must be a direct CodeChunk leaf. */
export interface QFunction extends QAstBase {
  readonly kind: "function";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
  /** Function body: a single CODE child (or empty). No compile-block items allowed. */
  readonly children: readonly QCode[];
}

/** A named macro. */
export interface QMacro extends QAstBase {
  readonly kind: "macro";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
  readonly children: readonly QCompileBlock[];
}

/** A module/module-level attribute. */
export interface QAttr extends QAstBase {
  readonly kind: "attr";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
}

/** A module-level mutable variable. */
export interface QVar extends QAstBase {
  readonly kind: "var";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
}

/** A block-local temporary binding (compile or runtime frame). */
export interface QTemp extends QAstBase {
  readonly kind: "temp";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
}

// Control flow

export interface QIf extends QAstBase {
  readonly kind: "if";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "when"): string | undefined;
  };
  readonly children: readonly QCompileBlock[];
}

export interface QWhile extends QAstBase {
  readonly kind: "while";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "when"): string | undefined;
  };
  readonly children: readonly QCompileBlock[];
}

export interface QForEach extends QAstBase {
  readonly kind: "for_each";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "as"): string | undefined;
    get(k: "from"): string | undefined;
  };
  readonly children: readonly QCompileBlock[];
}

export interface QBreak extends QAstBase {
  readonly kind: "break";
}

export interface QContinue extends QAstBase {
  readonly kind: "continue";
}

/** Group: a named or anonymous sequence of items. */
export interface QGroup extends QAstBase {
  readonly kind: "group";
  readonly children: readonly QAst[];
}

// Runtime operations

export interface QText extends QAstBase {
  readonly kind: "text";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "tag"): string | undefined;
  };
  readonly children: readonly QAst[]; // interpolation nodes (code chunks)
}

export interface QInput extends QAstBase {
  readonly kind: "input";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "bind"): string | undefined;
    get(k: "prompt"): string | undefined;
    get(k: "transform"): string | undefined;
  };
  readonly children: readonly QCompileBlock[]; // body: result transformation
}

export interface QCall extends QAstBase {
  readonly kind: "call";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "script"): string | undefined;
  };
  readonly children: readonly QAst[]; // call arguments
}

export interface QGoto extends QAstBase {
  readonly kind: "goto";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "script"): string | undefined;
  };
}

export interface QReturn extends QAstBase {
  readonly kind: "return";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "code"): string | undefined;
  };
}

export interface QEnd extends QAstBase {
  readonly kind: "end";
}

// Module directives (compile-time)

export interface QAlias extends QAstBase {
  readonly kind: "alias";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "as"): string | undefined;
    get(k: "from"): string | undefined;
  };
}

export interface QImport extends QAstBase {
  readonly kind: "import";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "function"): string | undefined;
    get(k: "from"): string | undefined;
  };
}

export interface QRequire extends QAstBase {
  readonly kind: "require";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "module"): string | undefined;
  };
}

export interface QUse extends QAstBase {
  readonly kind: "use";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "module"): string | undefined;
    get(k: "opts"): string | undefined;
  };
}

/**
 * A high-level choice node — expanded to autosave text, menu prompt, input,
 * and branching by the standard library `choice` macro (Task 127).
 *
 * Per goal.txt §21: choice is not a core node; it is a standard-library macro.
 * `<option>` children become numbered branches; `<options>` children become
 * runtime-dynamic branches.
 */
export interface QChoice extends QAstBase {
  readonly kind: "choice";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "prompt"): string | undefined;
  };
  readonly children: readonly QAst[];
}

/**
 * A single static option inside a `<choice>` block.
 * The `text` attr is the option display text; the `goto` attr is the target script.
 * Children are the body to execute when this option is selected.
 */
export interface QOption extends QAstBase {
  readonly kind: "option";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "text"): string | undefined;
    get(k: "goto"): string | undefined;
  };
  readonly children: readonly QCompileBlock[];
}

/**
 * A dynamic-options node inside a `<choice>` block.
 * The `from` attr is a code expression returning a list.
 * The `as` attr names the loop variable.
 * The `text` attr is a code expression for the display text of each option.
 * Children are the body to execute when a dynamic option is selected.
 */
export interface QOptions extends QAstBase {
  readonly kind: "options";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "from"): string | undefined;
    get(k: "as"): string | undefined;
    get(k: "text"): string | undefined;
  };
  readonly children: readonly QCompileBlock[];
}

/** Raw embedded JavaScript code block. */
export interface QCode extends QAstBase {
  readonly kind: "code";
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "text"): string | undefined;
  };
}

// Quote / unquote (macro system)

/**
 * A quote node — converts its children into a first-class Ast value.
 *
 * Per goal.txt §20.4: `<quote>` converts an XML subtree into an AST value.
 * Inside a quote, `<unquote>` evaluates its expression and inserts the result
 * into the quoted AST.
 *
 * Quote nodes are only meaningful at compile/macro time; they should be
 * processed during macro expansion, not at runtime.
 */
export interface QQuote extends QAstBase {
  readonly kind: "quote";
  /**
   * Quote body: the AST fragment being captured.
   * These are stored as QAST children (not yet evaluated).
   */
  readonly children: readonly QAst[];
}

/**
 * An unquote node — evaluates an expression and inserts the result into
 * the enclosing quote's AST.
 *
 * Per goal.txt §20.4: `<unquote>` is only valid inside `<quote>`.
 * The `code` attribute contains an expression evaluated at quote-time;
 * the result (an AST or escaped literal value) replaces the unquote node
 * in the parent quote's output.
 */
export interface QUnquote extends QAstBase {
  readonly kind: "unquote";
  /**
   * The code expression to evaluate.  Stored in the `code` attribute
   * (matching how QCode stores embedded JavaScript text).
   */
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "code"): string | undefined;
  };
}

/**
 * A literal function reference node — represents `#module.function_name` as data.
 *
 * Per goal.txt §11.6 and Task 30: function references must be preserved as
 * dedicated AST forms so that:
 *   - Quoted function references are clearly inert data, never auto-run
 *   - The Value layer (VFunctionRef) and AST layer (QFRef) are aligned
 *
 * A QFRef node carries the module-qualified name as a `name` attribute.
 * It is NOT executable code — it is a literal reference that the evaluator
 * treats as data (unlike QCode which is embedded code text evaluated by evalCode).
 */
export interface QFRef extends QAstBase {
  readonly kind: "fref";
  /** The module-qualified function name (e.g. "Game.foo"). */
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
}

/**
 * A literal script reference node — represents `@module.script_name` as data.
 *
 * Per goal.txt §11.6 and Task 30: script references must be preserved as
 * dedicated AST forms so that:
 *   - Quoted script references are clearly inert data, never auto-run
 *   - The Value layer (VScriptRef) and AST layer (QScriptRef) are aligned
 *
 * A QScriptRef node carries the module-qualified name as a `name` attribute.
 * It is NOT executable code — it is a literal reference that the evaluator
 * treats as data (unlike QCode which is embedded code text evaluated by evalCode).
 */
export interface QScriptRef extends QAstBase {
  readonly kind: "script_ref";
  /** The module-qualified script name (e.g. "Game.enter"). */
  readonly attrs: ReadonlyMap<Symbol, AttrValue> & {
    get(k: "name"): string | undefined;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Union type
// ─────────────────────────────────────────────────────────────────────────────

export type QAst =
  | QFile
  | QCompileBlock
  | QModule
  | QScript
  | QFunction
  | QMacro
  | QAttr
  | QVar
  | QTemp
  | QIf
  | QWhile
  | QForEach
  | QBreak
  | QContinue
  | QGroup
  | QText
  | QInput
  | QCall
  | QGoto
  | QReturn
  | QEnd
  | QAlias
  | QImport
  | QRequire
  | QUse
  | QChoice
  | QOption
  | QOptions
  | QCode
  | QQuote
  | QUnquote
  | QFRef
  | QScriptRef;

// ─────────────────────────────────────────────────────────────────────────────
// Type guards
// ─────────────────────────────────────────────────────────────────────────────

export function isFile(n: QAst): n is QFile {
  return n.kind === QAST_KIND.FILE;
}
export function isCompileBlock(n: QAst): n is QCompileBlock {
  return n.kind === QAST_KIND.COMPILE_BLOCK;
}
export function isModule(n: QAst): n is QModule {
  return n.kind === QAST_KIND.MODULE;
}
export function isScript(n: QAst): n is QScript {
  return n.kind === QAST_KIND.SCRIPT;
}
export function isFunction(n: QAst): n is QFunction {
  return n.kind === QAST_KIND.FUNCTION;
}
export function isMacro(n: QAst): n is QMacro {
  return n.kind === QAST_KIND.MACRO;
}
export function isAttr(n: QAst): n is QAttr {
  return n.kind === QAST_KIND.ATTR;
}
export function isVar(n: QAst): n is QVar {
  return n.kind === QAST_KIND.VAR;
}
export function isTemp(n: QAst): n is QTemp {
  return n.kind === QAST_KIND.TEMP;
}
export function isIf(n: QAst): n is QIf {
  return n.kind === QAST_KIND.IF;
}
export function isWhile(n: QAst): n is QWhile {
  return n.kind === QAST_KIND.WHILE;
}
export function isForEach(n: QAst): n is QForEach {
  return n.kind === QAST_KIND.FOR_EACH;
}
export function isBreak(n: QAst): n is QBreak {
  return n.kind === QAST_KIND.BREAK;
}
export function isContinue(n: QAst): n is QContinue {
  return n.kind === QAST_KIND.CONTINUE;
}
export function isGroup(n: QAst): n is QGroup {
  return n.kind === QAST_KIND.GROUP;
}
export function isText(n: QAst): n is QText {
  return n.kind === QAST_KIND.TEXT;
}
export function isInput(n: QAst): n is QInput {
  return n.kind === QAST_KIND.INPUT;
}
export function isCall(n: QAst): n is QCall {
  return n.kind === QAST_KIND.CALL;
}
export function isGoto(n: QAst): n is QGoto {
  return n.kind === QAST_KIND.GOTO;
}
export function isReturn(n: QAst): n is QReturn {
  return n.kind === QAST_KIND.RETURN;
}
export function isEnd(n: QAst): n is QEnd {
  return n.kind === QAST_KIND.END;
}
export function isAlias(n: QAst): n is QAlias {
  return n.kind === QAST_KIND.ALIAS;
}
export function isImport(n: QAst): n is QImport {
  return n.kind === QAST_KIND.IMPORT;
}
export function isRequire(n: QAst): n is QRequire {
  return n.kind === QAST_KIND.REQUIRE;
}
export function isUse(n: QAst): n is QUse {
  return n.kind === QAST_KIND.USE;
}
export function isChoice(n: QAst): n is QChoice {
  return n.kind === QAST_KIND.CHOICE;
}
export function isOption(n: QAst): n is QOption {
  return n.kind === QAST_KIND.OPTION;
}
export function isOptions(n: QAst): n is QOptions {
  return n.kind === QAST_KIND.OPTIONS;
}
export function isCode(n: QAst): n is QCode {
  return n.kind === QAST_KIND.CODE;
}
export function isQuote(n: QAst): n is QQuote {
  return n.kind === QAST_KIND.QUOTE;
}
export function isUnquote(n: QAst): n is QUnquote {
  return n.kind === QAST_KIND.UNQUOTE;
}
export function isFRef(n: QAst): n is QFRef {
  return n.kind === QAST_KIND.FREF;
}
export function isScriptRef(n: QAst): n is QScriptRef {
  return n.kind === QAST_KIND.SCRIPT_REF;
}
