/**
 * Canonical Env model for the narrative language.
 *
 * Per goal.txt §6.3, there must be exactly ONE canonical Env type shared by
 * compile, macro, and runtime phases.  The Env model covers:
 *   - Lexical scoping (nested frames, chain lookup)
 *   - Three namespaces: values, callables, modules
 *   - Compile directives: alias / import / require / use
 *   - Module-level metadata (__MODULE__, __CALLER__)
 *
 * All three phases share this same Env representation; the evaluator core
 * operates on the same Env structure regardless of phase.  Only the
 * surrounding context (ctx.phase) determines what side-effects are allowed.
 *
 * Design decisions:
 *   - Immutable: every mutating operation returns a NEW Env (frames are
 *     frozen objects).  This guarantees no hidden shared state across phases.
 *   - Frame stack: the Env owns a stack of lexical frames; lookups cascade
 *     through the chain from innermost to outermost.
 *   - Three namespaces per frame:
 *       values    — temp / args / visible attr / var
 *       callables — function / macro / imported function
 *       scripts   — local script definitions
 *       modules   — module definitions / alias prefixes
 *   - ModuleRef carries compile-time metadata (attrs, line 1 col 1 source loc)
 *     so that __MODULE__ and __CALLER__ can be populated during expansion.
 *   - No phase field here — phase belongs to the surrounding EvalCtx, which
 *     is the only thing that differs between compile and runtime entry-points.
 */

import type { QAst } from "../qast/types.js";
import type { Value } from "../value/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Phase (documented intent; the field lives in EvalCtx, not Env)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The compilation / evaluation phase.
 *
 * Phase is stored in EvalCtx, not Env, so that the same Env can be used
 * in different phases (e.g. a macro called during compile, or a function
 * called at runtime — both use the same Env structure).
 */
export const PHASE = {
  COMPILE: "compile",
  MACRO: "macro",
  RUNTIME: "runtime",
} as const;

export type Phase = (typeof PHASE)[keyof typeof PHASE];

// ─────────────────────────────────────────────────────────────────────────────
// Hygiene identity (goal.txt §20.6)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A hygienic local identity following Elixir-style hygiene.
 *
 * Per goal.txt §20.6: 局部变量 identity 应是类似 (name, context, counter).
 *
 * The three fields have these roles:
 *   - name     — the source-level name the author wrote (e.g. `"item"`)
 *   - context  — distinguishes bindings introduced by different macros / expansions;
 *                 conventionally the macro name or `"anon"` for generated code
 *   - counter  — per-context serial counter; enables multiple distinct bindings
 *                 of the same name within the same expansion context
 *
 * Only these locals get hygienic identities:
 *   - temps introduced in compile blocks, function bodies, macro bodies
 *   - macro-internal local bindings
 *   - function / macro formal parameters (args)
 *   - `options as="item"` dynamic option locals
 *
 * NOT covered by hygiene (stays as bare string):
 *   - module names
 *   - script names
 *   - #m.f function literals
 *   - @m.s script literals
 *
 * The HygienicId is frozen; equality is by reference.  For storage in Env maps
 * the canonical string key from hygieneKey(id) is used.
 */
export interface HygienicId {
  readonly name: string;
  readonly context: string;
  readonly counter: number;
}

/**
 * The string key used to store hygiene-keyed bindings in Env maps.
 *
 * Format: `"name@context#N"` where N is the decimal counter.
 * This format is stable, human-readable, and sorts related keys together.
 *
 * Examples:
 *   hygieneKey({ name: "item", context: "each_option", counter: 0 }) → "item@each_option#0"
 *   hygieneKey({ name: "x", context: "anon", counter: 42 })        → "x@anon#42"
 */
export type HygienicKey = string & { readonly __brand: unique symbol };

// ─────────────────────────────────────────────────────────────────────────────
// Frame type
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The syntactic construct that introduced a new lexical scope.
 *
 * Used for diagnostics, for break/continue validation (loop frames), and
 * for __MODULE__ / __CALLER__ tracking.
 */
export const FRAME_TYPE = {
  FILE: "file",
  MODULE: "module",
  FUNCTION: "function",
  MACRO: "macro",
  SCRIPT: "script",
  COMPILE_BLOCK: "compile_block",
  LOOP: "loop",
} as const;

export type FrameType = (typeof FRAME_TYPE)[keyof typeof FRAME_TYPE];

// ─────────────────────────────────────────────────────────────────────────────
// Callable entry
// ─────────────────────────────────────────────────────────────────────────────

/** The variant of a callable registered in the callable namespace. */
export const CALLABLE_VARIANT = {
  FUNCTION: "function",
  MACRO: "macro",
  IMPORTED_FUNCTION: "imported_function",
} as const;

export type CallableVariant =
  (typeof CALLABLE_VARIANT)[keyof typeof CALLABLE_VARIANT];

/** A registered callable (function or macro) in the callable namespace. */
export interface CallableEntry {
  readonly variant: CallableVariant;
  /** The QAST node that defines this callable (QFunction or QMacro). */
  readonly node: QAst;
  /**
   * For imported functions: the original module prefix (e.g. `"Utils"`).
   * Undefined for locally defined or macro callables.
   */
  readonly importedFrom?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Module reference
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A module reference in the module namespace.
 *
 * Carries the module's own QAST node plus compile-time metadata so that
 * __MODULE__ and __CALLER__ can be populated accurately during expansion.
 */
export interface ModuleRef {
  /** The defining QModule node. */
  readonly node: QAst;
  /**
   * Module name (e.g. `"Game"`).  Used for diagnostics and __MODULE__ population.
   */
  readonly name: string;
  /**
   * Stable absolute module name.
   *
   * Top-level modules use their own name (e.g. `"Game"`). Nested modules use a
   * dotted absolute name (e.g. `"Game.Shop"`).
   */
  readonly absoluteName: string;
  /**
   * Source location of the module declaration (line 1, col 1 of the <module> tag).
   * Used for __MODULE__ / __CALLER__ tracking.
   */
  readonly loc: {
    readonly line: number;
    readonly col: number;
  };
}

/**
 * An alias entry: maps a short alias name to the resolved module prefix.
 *
 * Example: `<alias as="U" from="Utils"/>` → alias `"U"` → resolved `"Utils"`.
 */
export interface AliasEntry {
  /** The alias short name (e.g. `"U"`). */
  readonly as: string;
  /** The resolved module prefix (e.g. `"Utils"`). */
  readonly from: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Frame
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One lexical scope frame.
 *
 * A frame groups bindings for three namespaces that are visible within that
 * scope.  Child scopes can shadow names from parent frames; lookups always
 * search from the innermost frame outward.
 *
 * Value namespace is split into four categories (goal.txt §12.2 lookup order):
 *   temps  — block-local compile-time or runtime temps
 *   args   — function / macro formal parameters
 *   attrs  — compile-time attributes (attr mode="persist" / "compile" / "inline")
 *   vars   — module-level mutable runtime globals
 *
 * Lookup order for bare name resolution:
 *   1. temps  (innermost frame → outermost)
 *   2. args   (innermost frame → outermost)
 *   3. attrs  (innermost frame → outermost)
 *   4. vars   (current module frame only)
 */
export interface EnvFrame {
  /** What syntactic construct opened this frame. */
  readonly frameType: FrameType;
  /**
   * Optional human-readable name (e.g. the module name, function name, or
   * script name).  Used for diagnostics and __MODULE__ population.
   */
  readonly name?: string;
  /**
   * temps namespace: block-local temp bindings.
   * Keys are name strings; values are canonical Values.
   */
  readonly temps: ReadonlyMap<string, Value>;
  /**
   * args namespace: function / macro formal parameters.
   */
  readonly args: ReadonlyMap<string, Value>;
  /**
   * attrs namespace: compile-time attributes.
   * Keys are name strings; values are the evaluated attribute values.
   */
  readonly attrs: ReadonlyMap<string, Value>;
  /**
   * vars namespace: module-level mutable runtime globals.
   * Only meaningful on FILE and MODULE frames.
   */
  readonly vars: ReadonlyMap<string, Value>;
  /**
   * Callable namespace: locally defined function/macro nodes.
   * Stored separately from imports so both can coexist under the same name.
   */
  readonly locals: ReadonlyMap<string, CallableEntry>;
  /**
   * Callable namespace: imported functions registered in this scope.
   * Stored separately from locals so both can coexist under the same name.
   * Lookup order: locals first (per goal.txt §12.3).
   */
  readonly imports: ReadonlyMap<string, CallableEntry>;
  /**
   * Script namespace: local script definitions visible in this scope.
   *
   * Scripts are entered through <call>/<goto> and are not value-level
   * callables for code/function evaluation.
   */
  readonly scripts: ReadonlyMap<string, QAst>;
  /**
   * Module namespace: module definitions and alias prefixes visible in this scope.
   */
  readonly modules: ReadonlyMap<string, ModuleRef | AliasEntry>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Env
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The canonical lexical environment.
 *
 * Per goal.txt §6.3, there must be exactly ONE canonical Env type shared by
 * compile, macro, and runtime phases.
 *
 * Env is an immutable stack of lexical frames.  The top frame is the current
 * scope; lookups cascade through the frame chain from innermost to outermost.
 *
 * The `phase` field tracks which evaluation phase is currently active.  This
 * allows the same Env to be safely reused across phases: compile temps are
 * stored in `compileTemps` and filtered out of value lookups during runtime
 * phase, keeping compile state out of runtime state per goal.txt §6.4.
 *
 * Every mutating operation (push, set, register) returns a NEW Env rather
 * than mutating the receiver, guaranteeing no shared mutable state across
 * phases or concurrent evaluations.
 */
export interface Env {
  /**
   * The current evaluation phase (compile | macro | runtime).
   *
   * This field is the key to keeping compile temps out of runtime state:
   * - In compile/macro phase: new temps go into `compileTemps`; getValue reads both
   * - In runtime phase: getValue skips `compileTemps`; only runtime temps are visible
   *
   * When the evaluator switches from compile/macro to runtime, it should either
   * use a fresh Env (compile pipeline) or create a runtime-only Env via
   * `envForPhase(phase)` that filters out compileTemps.
   */
  readonly phase: Phase;

  /**
   * The stack of lexical frames, innermost last.
   * The last element is the current (innermost) scope.
   */
  readonly frames: readonly EnvFrame[];

  /**
   * The module in which the current evaluation is happening.
   * Used to populate __MODULE__ for macros and to resolve bare references.
   */
  readonly currentModule: ModuleRef | null;

  /**
   * The compile-time caller context for the current macro invocation.
   * Only populated when eval() is called inside macro expansion.
   * Used to populate __CALLER__ for __using__ macros.
   */
  readonly caller: ModuleRef | null;

  /**
   * Compile/macro-phase temps stored separately from runtime temps.
   *
   * Rationale (goal.txt §6.4, §10.3, §22.3):
   * - Compile temps belong to the compile frame and do NOT enter runtime state.
   * - Module-body compile temps persist here (not in frame.temps) so they are
   *   excluded from runtime value lookups.
   * - The same evaluator core is used for both phases; compile temps are isolated
   *   here and filtered in getValue when phase is "runtime".
   *
   * In runtime phase: this map is skipped by getValue.
   * In compile/macro phase: new temps go here via setTemp.
   *
   * Type: Map<name, Value> mirroring frame.temps structure.
   */
  readonly compileTemps: ReadonlyMap<string, Value>;

  /**
   * Stack of outer compileTemps for lexical scoping of compile blocks.
   *
   * Each entry in the array represents the compileTemps that was active before the
   * corresponding COMPILE_BLOCK was entered (innermost block = last entry).
   * This is the "saved outer compileTemps" stack:
   *   compileTempsStack[0] = compileTemps before entering the 1st COMPILE_BLOCK
   *   compileTempsStack[n-1] = compileTemps before entering the nth COMPILE_BLOCK
   *
   * When entering a COMPILE_BLOCK: push current compileTemps onto stack, reset to empty.
   * When leaving a COMPILE_BLOCK: pop stack and restore.
   *
   * Per goal.txt §10.1 and §10.3: compile temps are block-scoped; exiting
   * a compile block discards that block's temps and restores the outer state.
   */
  readonly compileTempsStack: readonly ReadonlyMap<string, Value>[];

  /**
   * Runtime persistable temps: a subset of frame temps that are save-safe.
   *
   * Per goal.txt §11.2 and Task 59: runtime temps are kept in script frames,
   * but only save-safe values (null, bool, int, float, string, list, map) may
   * enter the save payload.  This map tracks the subset of runtime temps whose
   * values are save-safe, enabling the save/serialize layer to enumerate
   * persistable temps without re-evaluating or re-checking types.
   *
   * Key: temp name; Value: the save-safe value.
   * This map is populated by setRuntimePersistableTemp() which validates the
   * value is save-safe before storing.
   */
  readonly runtimePersistableTemps: ReadonlyMap<string, Value>;
}

// ─────────────────────────────────────────────────────────────────────────────
// EnvFrame factory (plain frozen objects)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a new empty EnvFrame with the given frame type and optional name.
 *
 * All four value namespaces plus callable, script, and module namespaces are
 * initialised as empty frozen Maps so that the frame is safe to share
 * immediately.
 */
export function makeFrame(frameType: FrameType, name?: string): EnvFrame {
  return Object.freeze({
    frameType,
    name,
    temps: Object.freeze(new Map<string, Value>()),
    args: Object.freeze(new Map<string, Value>()),
    attrs: Object.freeze(new Map<string, Value>()),
    vars: Object.freeze(new Map<string, Value>()),
    locals: Object.freeze(new Map<string, CallableEntry>()),
    imports: Object.freeze(new Map<string, CallableEntry>()),
    scripts: Object.freeze(new Map<string, QAst>()),
    modules: Object.freeze(new Map<string, ModuleRef | AliasEntry>()),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Initial / empty Env
// ─────────────────────────────────────────────────────────────────────────────

/** An empty Env with a single empty file-level frame. */
export function emptyEnv(phase: Phase = PHASE.COMPILE): Env {
  const root = makeFrame(FRAME_TYPE.FILE);
  return Object.freeze({
    phase,
    frames: Object.freeze([root]),
    currentModule: null,
    caller: null,
    compileTemps: Object.freeze(new Map<string, Value>()),
    compileTempsStack: Object.freeze([]),
    runtimePersistableTemps: Object.freeze(new Map<string, Value>()),
  });
}
