/**
 * Canonical evaluator core — types.
 *
 * Per goal.txt §6.4 and §22, there must be exactly ONE evaluator core shared by
 * compile, macro, and runtime phases.  The eval() function operates identically on
 * QAST nodes regardless of phase; the only differences are:
 *   - ctx.phase       (compile | macro | runtime)
 *   - ctx.capabilities  (which node kinds are allowed)
 *   - ctx.handlers   (the side-effect interface)
 *
 * Design decisions:
 *   - EvalResult is a discriminated union covering normal values and control-flow
 *     signals (break / continue / return / end).  Throwing is NOT used for control
 *     flow — signals are explicit values, making the evaluator deterministically
 *     testable.
 *   - EvalHandlers is the pluggable side-effect layer.  The same eval() body
 *     calls different handler implementations for compile vs runtime.
 *   - Capabilities are a Set<string> of allowed QAST node kinds.  The evaluator
 *     checks a capability before processing a node and throws a descriptive error
 *     if the node kind is not allowed in the current phase.
 *   - All three phases share the same Env structure (§6.3); Env carries no phase.
 *   - Phase is stored in EvalCtx so the same Env can be reused across phases
 *     (e.g. a macro's Env is passed back into the runtime evaluator unchanged).
 */

import type { Env, ModuleRef } from "../env/types.js";
import type { Phase } from "../env/types.js";
import type { SaveJson, VmSaveState } from "../ir/save.js";
import type { Value } from "../value/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// EvalResult — explicit result including control-flow signals
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Control-flow signals produced by break / continue / return / end nodes.
 * These are NOT thrown — they are returned as ordinary values so that the
 * evaluator can propagate them up the call stack without try/catch overhead.
 */
export type EvalSignal =
  | { readonly type: "break"; readonly label?: string }
  | { readonly type: "continue"; readonly label?: string }
  | { readonly type: "return"; readonly value: Value }
  | { readonly type: "end" }
  | { readonly type: "input_waiting"; readonly prompt: string };

/** True when the result is a control-flow signal (break/continue/return/end). */
export function isSignal(v: EvalSignal | Value): v is EvalSignal {
  return (
    v !== null &&
    typeof v === "object" &&
    "type" in v &&
    (v.type === "break" ||
      v.type === "continue" ||
      v.type === "return" ||
      v.type === "end" ||
      v.type === "input_waiting")
  );
}

/** Extract the value from a return signal, or return the value as-is. */
export function signalValue(v: EvalSignal | Value): Value {
  if (isSignal(v)) {
    if (v.type === "return") return v.value;
    return null;
  }
  return v;
}

export type RuntimeFrameCursor = {
  readonly scriptId: string;
  readonly pc: number;
};

export type RuntimeEvent =
  | {
      readonly type: "text";
      readonly text: string;
      readonly tag?: string;
    }
  | {
      readonly type: "input";
      readonly prompt: string;
    }
  | {
      readonly type: "end";
    };

export type RuntimeTraceEvent =
  | {
      readonly type: "script_enter";
      readonly scriptId: string;
      readonly depth: number;
    }
  | {
      readonly type: "step";
      readonly scriptId: string;
      readonly pc: number;
      readonly nodeKind: string;
      readonly sourceFile?: string;
      readonly line?: number;
      readonly col?: number;
    }
  | {
      readonly type: "input_waiting";
      readonly scriptId: string;
      readonly pc: number;
      readonly prompt: string;
    }
  | {
      readonly type: "autosave";
      readonly scriptId: string;
      readonly pc: number;
    }
  | {
      readonly type: "script_exit";
      readonly scriptId: string;
      readonly depth: number;
      readonly outcome: "value" | "return" | "end";
    };

// ─────────────────────────────────────────────────────────────────────────────
// Capabilities — which node kinds are allowed per phase
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The set of QAST node kinds (head symbols) that the evaluator is allowed to
 * process in a given phase.
 *
 * - Compile phase: declarations + control flow + code evaluation
 *   (no runtime nodes: text / input / call / goto / end)
 * - Macro phase: same as compile, plus macros transform AST
 * - Runtime phase: all script-body nodes + runtime control flow
 *   (no compile directives: alias / import / require / use)
 */
export type EvalCapabilities = ReadonlySet<string>;

/** Capability constants for the compile phase. */
export const COMPILE_CAPABILITIES: EvalCapabilities = Object.freeze(
  new Set([
    // Declarations (processed during compile)
    "module",
    "function",
    "macro",
    "attr",
    "var",
    // Compile-block nodes
    "compile_block",
    "temp",
    "code",
    "if",
    "while",
    "for_each",
    "break",
    "continue",
    "return",
    "group",
    // Module directives
    "alias",
    "import",
    "require",
    "use",
    // Script declaration (registered but not executed at compile time)
    "script",
    // Quote / unquote (macro system)
    "quote",
    "unquote",
  ]),
);

/** Capability constants for the macro phase (same as compile; macro transformer
 *  has access to the same nodes but treats them as AST fragments). */
export const MACRO_CAPABILITIES: EvalCapabilities = Object.freeze(
  new Set([
    "module",
    "function",
    "macro",
    "attr",
    "var",
    "compile_block",
    "temp",
    "code",
    "if",
    "while",
    "for_each",
    "break",
    "continue",
    "group",
    "alias",
    "import",
    "require",
    "use",
    "script",
    // Additional nodes accessible during macro expansion
    "text",
    "input",
    "call",
    "goto",
    "return",
    "end",
    // Quote / unquote (macro system)
    "quote",
    "unquote",
  ]),
);

/** Capability constants for the runtime phase. */
export const RUNTIME_CAPABILITIES: EvalCapabilities = Object.freeze(
  new Set([
    // Declarations visible at runtime (script only — no new module/function defs)
    "script",
    // Runtime-block nodes
    "compile_block",
    "temp",
    "code",
    "if",
    "while",
    "for_each",
    "break",
    "continue",
    "group",
    // Script-body nodes
    "text",
    "input",
    "call",
    "goto",
    "return",
    "end",
  ]),
);

// ─────────────────────────────────────────────────────────────────────────────
// EvalHandlers — the pluggable side-effect interface
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The side-effect operations that eval() delegates to the surrounding context.
 *
 * By providing different handler implementations, the same eval() core can serve:
 *   - Compile phase: evaluate embedded JavaScript expressions against the compile Env
 *   - Macro phase: same, but macro bodies return AST fragments
 *   - Runtime phase: emit text/input events, manage call stack, interact with the VM
 *
 * Handlers are NOT responsible for control-flow signals (break/continue/return/end).
 * Those are detected and returned directly by the evaluator.
 */
export interface EvalHandlers {
  /**
   * Evaluate an embedded JavaScript code snippet and return its result as a Value.
   *
   * Compile/runtime: this is the host JavaScript evaluation call.
   * Macro phase: used to evaluate `when=` conditions and unquote expressions.
   *
   * @param code    The embedded JavaScript source text (e.g. the content of a <code> node).
   * @param env     The current lexical environment.
   * @returns The Value produced by evaluating the code.
   */
  readonly evalCode: (code: string, env: Env) => Value | Promise<Value>;

  /**
   * Look up a callable by its local name in the current environment.
   *
   * @param name  The function / macro name to look up.
   * @param env   The current lexical environment.
   * @returns The CallableEntry if found, or undefined.
   */
  readonly lookupCallable: (name: string, env: Env) => unknown;

  /**
   * Resolve a module name to its absolute module prefix.
   *
   * @param name  The module name or alias to resolve.
   * @param env   The current lexical environment.
   * @returns The resolved absolute module name, or undefined if not found.
   */
  readonly resolveModule: (name: string, env: Env) => string | undefined;

  /**
   * Emit a text runtime event with the exact text payload and tag.
   *
   * Called by the evaluator when processing a TEXT node.  The handler receives
   * the exact text content and tag (e.g. "autosave") from the QAST and
   * emits the corresponding TextEvent to the host.
   *
   * Per goal.txt §27: Text { text, tag } is the core runtime VM event.
   * Per goal.txt §26.4: autosave is triggered by an empty text tag='autosave'.
   *
   * @param text  The exact text content (already evaluated from interpolations).
   * @param tag   Optional tag from the TEXT node's `tag` attribute (e.g. "autosave").
   * @param env   The current lexical environment (for context lookups).
   */
  readonly emitText?: (text: string, tag: string | undefined, env: Env) => void;

  /**
   * Emit an input runtime event, suspending until the host provides text.
   *
   * Called by the evaluator when processing an INPUT node.  The handler shows the
   * prompt to the user, collects their input, applies the optional transform
   * expression, and returns the resulting text.
   *
   * Per goal.txt §27: Input { prompt } is the core runtime VM event.
   * Per goal.txt §28: the host is responsible for collecting and returning input.
   *
   * This method returns a Promise so the evaluator can suspend and resume after
   * the host provides input (Tasks 88, 89).
   *
   * @param prompt    The prompt string to show the user (from `prompt` attr).
   * @param transform Optional JavaScript expression applied to the raw input text
   *                  (from `transform` attr). If absent, raw input is used.
   * @param env       The current lexical environment (for transform evaluation).
   * @returns A Promise resolving to the transformed input text.
   */
  readonly emitInput?: (
    prompt: string,
    transform: string | null,
    env: Env,
  ) => Promise<string>;

  /**
   * Emit one of the public runtime host events.
   *
   * This is the narrow host-adapter surface defined by goal.txt §27:
   * Text, Input, and End only. For Input events, the host may either return a
   * raw text string immediately or return undefined to suspend and resume later.
   */
  readonly emitRuntimeEvent?: (
    event: RuntimeEvent,
    env: Env,
  ) => void | string | Promise<void | string>;

  /**
   * Emit optional runtime trace events for debugging and lightweight logs.
   *
   * These events must remain observational only: they describe VM/script
   * progress but must not be required for normal execution or save/resume.
   */
  readonly traceRuntime?: (
    event: RuntimeTraceEvent,
    env: Env,
  ) => void | Promise<void>;

  /**
   * Emit a save snapshot when runtime autosave reaches the committed boundary.
   *
   * This hook is distinct from the public Text/Input/End runtime events: it is
   * the host's save API bridge, triggered only after an autosave-tag TEXT side
   * effect has committed and the runtime pc has advanced to the next instruction.
   */
  readonly emitAutosave?: (save: VmSaveState, env: Env) => void;

  /**
   * Capture the deterministic RNG state that should enter save payloads.
   *
   * When absent, runtime save snapshots fall back to null until a concrete RNG
   * implementation exists.
   */
  readonly captureRngState?: (env: Env) => SaveJson;

  /**
   * AST operation primitive dispatched from evalCode when embedded code calls
   * `__ast_op__("op", args...)`.
   *
   * Per goal.txt §19.5: the runtime must be able to read, construct, transform,
   * and return AST values as evaluator-visible primitives over the canonical Value
   * model.  This method is the single dispatch point for all such operations.
   *
   * Task 107: Expose AST read, construct, and transform operations as
   * evaluator-visible primitives over the canonical Value model.
   *
   * Supported operations:
   *   - "kind":      readAst.kind → returns the node kind as a string
   *   - "children":   readAst.children → returns a list of VAst child nodes
   *   - "construct":  constructAst(kind, attrs?, children?) → returns a new VAst
   *   - "escape":    escape a Value to a QCODE/QFRef/QScriptRef Ast node
   *   - "is_ast":    test whether a Value is a VAst
   *
   * @param op    The operation name (kind | children | construct | escape | is_ast).
   * @param args  Operation-specific arguments (varies by op).
   * @param env   The current lexical environment.
   * @returns The operation result as a Value.
   */
  readonly astOp?: (
    op: string,
    args: unknown[],
    env: Env,
  ) => Value | Promise<Value>;
}

// ─────────────────────────────────────────────────────────────────────────────
// EvalCtx — the phase-aware evaluation context
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The canonical evaluation context.
 *
 * All phases share the same structure; only the fields differ:
 *   - phase          (compile | macro | runtime)
 *   - capabilities   (which node kinds are permitted)
 *   - handlers       (the side-effect implementation)
 *
 * The evaluator core (eval) reads only these three fields to determine what
 * operations are permitted and how side-effects are performed.  Every other
 * difference between compile and runtime entrypoints flows from these three.
 *
 * @see makeCompileCtx  — compile-time entrypoint
 * @see makeRuntimeCtx  — runtime entrypoint
 */
export interface EvalCtx {
  /** The current evaluation phase. */
  readonly phase: Phase;

  /**
   * The set of QAST node kinds permitted in this phase.
   * The evaluator checks this set before processing a node.
   */
  readonly capabilities: EvalCapabilities;

  /**
   * The side-effect interface.  Different implementations give compile,
   * macro, and runtime behaviour from the same eval() core.
   */
  readonly handlers: EvalHandlers;

  /**
   * The current lexical environment (shared across phases; Env carries no phase).
   * Mutable so the evaluator can propagate env changes through a sequence of
   * directive evaluations within the same context.
   */
  env: Env;

  /**
   * Internal lexical lookup scope for macro bodies.
   *
   * Macro expansion keeps `env.currentModule` bound to the caller so
   * `__MODULE__` and `__CALLER__` reflect the call site, but bare local names
   * inside the macro body still resolve against the macro's defining module.
   */
  readonly _definingModuleRef?: ModuleRef | null;

  /**
   * Internal runtime frame cursors for autosave/save-resume support.
   *
   * Each entry tracks the active script id and the next pc position for that
   * active frame. The current script is the last entry; earlier entries are the
   * caller stack.
   */
  readonly _runtimeFrames?: readonly {
    readonly scriptId: string;
    readonly pc: number;
  }[];

  /**
   * Internal pending input continuation state for suspend/resume.
   */
  readonly _pendingInput?: {
    readonly bind: string;
    readonly transform: string | null;
    readonly prompt: string;
  };
}
