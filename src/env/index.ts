/**
 * Canonical Env model — operations.
 *
 * Every operation that modifies the Env returns a NEW Env object, preserving
 * the immutability guarantee established in types.ts.  No operation mutates
 * an existing Env or its frames.
 *
 * Value namespace lookup order (goal.txt §12.2):
 *   temp → args → visible attr → var(current-module)  (innermost frame first)
 * Callables: local function/macro → imported function → remote #m.f
 * Scripts:   local script names in lexical scope
 * Modules:  alias → absolute module name
 */

import type { QAst } from "../qast/types.js";
import type { Value } from "../value/types.js";
import { isSaveSafeValue } from "../value/types.js";
import type {
  AliasEntry,
  CallableEntry,
  Env,
  EnvFrame,
  FrameType,
  ModuleRef,
  Phase,
} from "./types.js";
import {
  CALLABLE_VARIANT,
  emptyEnv,
  FRAME_TYPE,
  makeFrame,
  PHASE,
} from "./types.js";
export { CALLABLE_VARIANT, emptyEnv, FRAME_TYPE, makeFrame, PHASE };
export type { Env, HygienicId, HygienicKey } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Hygiene identity helpers (goal.txt §20.6)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build the canonical string key for a hygienic local identity.
 *
 * Format: `"name@context#N"` where N is the decimal counter.
 * This key is used as the Map key in Env frame temps / args storage so that
 * all lookups and stores use the same canonical form.
 *
 * Two HygienicIds with the same (name, context, counter) produce the same key.
 * Keys for different identities are always distinct strings.
 *
 * Examples:
 *   hygieneKey({ name: "item", context: "each_option", counter: 0 }) → "item@each_option#0"
 *   hygieneKey({ name: "x",    context: "anon",        counter: 42 }) → "x@anon#42"
 */
export function hygieneKey(id: {
  name: string;
  context: string;
  counter: number;
}): string {
  return `${id.name}@${id.context}#${id.counter}` as string;
}

/**
 * Parse a hygienic key back into its component fields.
 *
 * The inverse of hygieneKey(): for a key produced by hygieneKey(id),
 * parseHygieneKey returns the original { name, context, counter }.
 *
 * Returns undefined if the key is not in the expected `"name@context#N"` format.
 * Non-hygienic bare names (names without `@` suffix) also return undefined;
 * use isHygienicKey() to distinguish.
 *
 * Examples:
 *   parseHygieneKey("item@each_option#0") → { name: "item", context: "each_option", counter: 0 }
 *   parseHygieneKey("score")               → undefined  (bare name, not a hygienic key)
 */
export function parseHygieneKey(
  key: string,
): { name: string; context: string; counter: number } | undefined {
  const at = key.indexOf("@");
  if (at < 0) return undefined;
  const hash = key.indexOf("#", at);
  if (hash < 0) return undefined;
  const name = key.slice(0, at);
  const context = key.slice(at + 1, hash);
  const counterStr = key.slice(hash + 1);
  const counter = Number.parseInt(counterStr, 10);
  if (!Number.isFinite(counter)) return undefined;
  return { name, context, counter };
}

/**
 * Return true when `key` is a hygienic key (contains `@` and `#`).
 *
 * Use this to distinguish hygienic keys from bare string names:
 *   - `"score"`        → false (bare name; not hygienic)
 *   - `"item@each#0"`  → true  (hygienic key)
 *
 * This is equivalent to parseHygieneKey(key) !== undefined but faster (O(1)
 * string scan vs parseInt).
 */
export function isHygienicKey(key: string): boolean {
  return key.includes("@") && key.includes("#");
}

/**
 * Return the source name component of a hygienic key.
 *
 * For a key like `"item@each_option#0"` returns `"item"`.
 * For a bare name like `"score"` returns `"score"`.
 *
 * This lets the evaluator or linter display or report the user-facing name
 * even when the binding is stored under a hygienic key internally.
 */
export function hygieneSourceName(key: string): string {
  const parsed = parseHygieneKey(key);
  return parsed?.name ?? key;
}

/**
 * Return a NEW HygienicId with the same name and context but counter incremented by 1.
 *
 * Use this to create a distinct identity for a second binding that shadows the first
 * within the same macro expansion context:
 *   const id1 = makeHygienicId("item", "each_option");
 *   const id2 = freshenHygienicId(id1);  // same context, counter+1
 *
 * The original id is not modified (immutability).
 */
export function freshenHygienicId(id: {
  name: string;
  context: string;
  counter: number;
}): {
  name: string;
  context: string;
  counter: number;
} {
  return { name: id.name, context: id.context, counter: id.counter + 1 };
}

// ─────────────────────────────────────────────────────────────────────────────
// Frame stack operations
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Push a new lexical frame onto the Env and return a NEW Env.
 *
 * @param env       The current Env.
 * @param frameType What syntactic construct opens the new scope.
 * @param name      Optional display name (module, function, or script name).
 */
export function pushFrame(env: Env, frameType: FrameType, name?: string): Env {
  const frame = makeFrame(frameType, name);
  return Object.freeze({
    ...env,
    frames: Object.freeze([...env.frames, frame]),
  });
}

/**
 * Pop the current (innermost) frame and return a NEW Env.
 *
 * The file-level frame can never be popped (the stack always has ≥1 frame).
 *
 * @throws Error if attempting to pop the root frame.
 */
export function popFrame(env: Env): Env {
  if (env.frames.length <= 1) {
    throw new Error("Cannot pop the root file-level frame");
  }
  return Object.freeze({
    ...env,
    frames: Object.freeze(env.frames.slice(0, -1)),
  });
}

/**
 * Return the current (innermost) frame, or the root frame if the stack is
 * somehow empty (defensive; should never happen with a well-formed Env).
 */
export function currentFrame(env: Env): EnvFrame {
  return env.frames[env.frames.length - 1] ?? env.frames[0]!;
}

// ─────────────────────────────────────────────────────────────────────────────
// Value namespace
// ─────────────────────────────────────────────────────────────────────────────

/**
 * True when a frame type is a valid scope for attr storage / lookup.
 * Per goal.txt §11.4 and §11.5: attrs are file/module-level compile attributes.
 * They must NOT appear in script, function, macro, loop, or compile_block scopes.
 */
function isAttrScope(frameType: FrameType): boolean {
  return frameType === FRAME_TYPE.FILE || frameType === FRAME_TYPE.MODULE;
}

/**
 * Look up a value (temp / args / attr / var) by searching from the innermost
 * frame outward, applying the required resolution order per goal.txt §12.2:
 *
 *   1. temps  (innermost frame → outermost frame)
 *      - In COMPILE/MACRO phase: also searches compileTemps (per-frame + env.compileTemps)
 *      - In RUNTIME phase: compileTemps are SKIPPED (compile state stays out of runtime)
 *   2. args   (innermost frame → outermost frame)
 *   3. attrs  (innermost FILE/MODULE frame → outermost; not searched in
 *              SCRIPT/FUNCTION/MACRO/LOOP/COMPILE_BLOCK frames)
 *   4. vars   (current module frame only; FILE frame when no module is active)
 *
 * Returns undefined if the name is not bound in any visible namespace.
 *
 * This ordering means that a temp shadows an arg, an arg shadows an attr,
 * and an attr shadows a var — even across frame boundaries.
 * vars are only looked up from the current module (or FILE if no module is set).
 *
 * Per goal.txt §6.4, §10.3, and Task 58: compile temps (stored in compileTemps)
 * are filtered out of runtime lookups, keeping compile state out of runtime state.
 */
export function getValue(env: Env, name: string): Value | undefined {
  // Phase 1: search temps in all frames, innermost → outermost
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.temps.has(name)) {
      return frame.temps.get(name);
    }
  }

  // Phase 1b: search compileTemps (compile/macro phase only).
  // In RUNTIME phase, compileTemps are skipped — this is the key isolation
  // mechanism that keeps compile state out of runtime state (Task 58).
  // Also search compileTempsStack for temps from outer COMPILE_BLOCK scopes.
  if (env.phase !== PHASE.RUNTIME) {
    if (env.compileTemps.has(name)) {
      return env.compileTemps.get(name);
    }
    // Search outer compile block scopes (stack is innermost last).
    for (let i = env.compileTempsStack.length - 1; i >= 0; i--) {
      const outer = env.compileTempsStack[i]!;
      if (outer.has(name)) {
        return outer.get(name);
      }
    }
  }

  // Phase 2: search args in all frames, innermost → outermost
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.args.has(name)) {
      return frame.args.get(name);
    }
  }

  // Phase 3: search attrs ONLY in FILE and MODULE frames
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (isAttrScope(frame.frameType) && frame.attrs.has(name)) {
      return frame.attrs.get(name);
    }
  }

  // Phase 4: search vars — current module frame only (or FILE if no module)
  if (env.currentModule) {
    for (let i = env.frames.length - 1; i >= 0; i--) {
      const frame = env.frames[i]!;
      if (frameDefinesModule(frame, env.currentModule.absoluteName)) {
        if (frame.vars.has(name)) {
          return frame.vars.get(name);
        }
        break; // only check the current module frame, not outer ones
      }
    }
  } else {
    // No current module: vars can only be in the FILE frame
    const fileFrame = env.frames[0]!;
    if (fileFrame.vars.has(name)) {
      return fileFrame.vars.get(name);
    }
  }

  return undefined;
}

/**
 * Set a temp binding (block-local variable).
 *
 * Phase-aware routing per goal.txt §6.4, §10.3, and Task 58:
 * - In COMPILE or MACRO phase: temp goes into `env.compileTemps`.
 *   These are compile-phase temps, not visible during runtime.
 * - In RUNTIME phase: temp goes into the current frame's temps map.
 *   These are runtime temps, visible during execution and subject to save.
 *
 * This is the core mechanism that keeps compile temps out of runtime state
 * when the same evaluator core executes both phases.
 */
export function setTemp(env: Env, name: string, value: Value): Env {
  if (env.phase === PHASE.COMPILE || env.phase === PHASE.MACRO) {
    // Compile/macro phase: isolate in compileTemps.
    const newCompileTemps = new Map(env.compileTemps);
    newCompileTemps.set(name, value);
    return Object.freeze({
      ...env,
      compileTemps: Object.freeze(newCompileTemps),
    });
  }
  // Runtime phase: store in current frame (runtime temp).
  const top = currentFrame(env);
  const newTemps = new Map(top.temps);
  newTemps.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    temps: Object.freeze(newTemps),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Set a persistable runtime temp — stores the value only if it is save-safe.
 *
 * Per goal.txt §11.2 and Task 59: runtime temps are kept in script frames,
 * but only save-safe values (null, bool, int, float, string, list, map) may
 * enter the save payload.  This function validates `value` against the
 * save-safe type list and silently ignores non-save-safe values.
 *
 * The value is stored in `runtimePersistableTemps` — a separate map from
 * `frame.temps` that the save/serialize layer can enumerate without
 * re-evaluating types.
 *
 * Returns a new Env (immutable).  If the value is not save-safe, returns
 * the input Env unchanged (no entry is made).
 *
 * This function should be called alongside setTemp() when a runtime temp
 * is created so both the full temp (in frame.temps) and the persistable
 * subset (in runtimePersistableTemps) are tracked.
 */
export function setRuntimePersistableTemp(
  env: Env,
  name: string,
  value: Value,
): Env {
  if (!isSaveSafeValue(value)) {
    // Non-save-safe values (function_ref, script_ref, ast) are silently ignored.
    return env;
  }
  const newMap = new Map(env.runtimePersistableTemps);
  newMap.set(name, value);
  return Object.freeze({
    ...env,
    runtimePersistableTemps: Object.freeze(newMap),
  });
}

/**
 * Set a function/macro argument binding in the CURRENT (innermost) frame.
 */
export function setArg(env: Env, name: string, value: Value): Env {
  const top = currentFrame(env);
  const newArgs = new Map(top.args);
  newArgs.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    args: Object.freeze(newArgs),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Set an attr binding in the CURRENT (innermost) frame.
 * attrs represent compile-time attributes; they shadow vars but are shadowed
 * by args and temps.
 *
 * Per goal.txt §11.4 and §11.5: attrs are restricted to file and module scopes.
 * This function throws if called in a SCRIPT, FUNCTION, MACRO, LOOP, or
 * COMPILE_BLOCK frame.
 */
export function setAttr(env: Env, name: string, value: Value): Env {
  const top = currentFrame(env);
  if (!isAttrScope(top.frameType)) {
    throw new Error(
      `[env] attr "${name}" cannot be set in ${top.frameType} scope; attrs are only valid in file or module scopes`,
    );
  }
  const newAttrs = new Map(top.attrs);
  newAttrs.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    attrs: Object.freeze(newAttrs),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Set a var binding (module-level mutable global) in the CURRENT (innermost)
 * frame's vars map.  vars are only meaningful on FILE and MODULE frames.
 * This creates a new Env; the previous frame is preserved unchanged.
 */
export function setVar(env: Env, name: string, value: Value): Env {
  const top = currentFrame(env);
  const newVars = new Map(top.vars);
  newVars.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    vars: Object.freeze(newVars),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Check whether a value name is bound in any visible frame.
 * (Short-hand for getValue(env, name) !== undefined.)
 */
export function hasValue(env: Env, name: string): boolean {
  return getValue(env, name) !== undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Callable namespace
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Look up a callable (function / macro / imported function) by searching from
 * the innermost frame outward with ordered precedence per goal.txt §12.3:
 *
 *   1. Local functions and macros  (FUNCTION | MACRO)
 *   2. Imported functions          (IMPORTED_FUNCTION)
 *
 * For each frame (innermost → outermost), local is checked before imported.
 * If a callable is found in an inner frame it wins even if an outer frame
 * has a callable of a more-preferred category.  This matches standard
 * lexical scoping where an inner scope completely shadows an outer scope,
 * and within a scope local definitions shadow imports.
 *
 * Remote #m.f lookups are NOT handled here — they go through resolveRemote().
 *
 * Resolution algorithm (innermost frame → outermost frame):
 *   1. Check local callable (FUNCTION | MACRO) in this frame
 *   2. If not found, check imported callable (IMPORTED_FUNCTION) in this frame
 *   3. If not found, proceed to the next outer frame
 *   4. If never found → undefined (caller handles remote resolution)
 */
export function getCallable(
  env: Env,
  name: string,
  scopeModuleAbsoluteName?: string,
): CallableEntry | undefined {
  const lookupScope = lookupModuleName(env, scopeModuleAbsoluteName);
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (!isFrameVisibleForModuleLookup(frame, lookupScope)) {
      continue;
    }
    const local = frame.locals.get(name);
    if (local !== undefined) return local;
    const imported = frame.imports.get(name);
    if (imported !== undefined) return imported;
  }
  return undefined;
}

/**
 * Look up a value-level callable that can be invoked from code/function contexts.
 *
 * Only ordinary functions and imported functions participate here. Scripts are
 * entered through control-flow nodes, and macros are compile-time transformers.
 */
export function getFunctionLikeCallable(
  env: Env,
  name: string,
  scopeModuleAbsoluteName?: string,
): CallableEntry | undefined {
  const entry = getCallable(env, name, scopeModuleAbsoluteName);
  if (
    entry?.variant === CALLABLE_VARIANT.FUNCTION ||
    entry?.variant === CALLABLE_VARIANT.IMPORTED_FUNCTION
  ) {
    return entry;
  }
  return undefined;
}

/**
 * Look up a callable inside a specific module's lexical frame.
 *
 * This is used for module-qualified references such as `M.__using__` and
 * `stdlib.choice`, which must resolve against the target module's own callable
 * namespace rather than whichever similarly named callable happens to be
 * lexically nearest to the consumer.
 */
export function getCallableInModule(
  env: Env,
  moduleName: string,
  name: string,
): CallableEntry | undefined {
  const resolvedModule = resolveModule(env, moduleName) ?? moduleName;
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frameDefinesModule(frame, resolvedModule)) {
      const local = frame.locals.get(name);
      if (local !== undefined) return local;
      const imported = frame.imports.get(name);
      if (imported !== undefined) return imported;
      return undefined;
    }
  }
  return undefined;
}

/**
 * Look up a script entry by searching from the innermost frame outward.
 *
 * Scripts are a distinct namespace: they are entered through <call>/<goto> and
 * never participate in value-level callable lookup for code/function contexts.
 */
export function getScript(env: Env, name: string): QAst | undefined {
  const lookupScope = lookupModuleName(env);
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (!isFrameVisibleForModuleLookup(frame, lookupScope)) {
      continue;
    }
    const script = frame.scripts.get(name);
    if (script !== undefined) {
      return script;
    }
  }
  return undefined;
}

/**
 * Locate a script definition without applying lexical visibility rules.
 *
 * Used to find the module context for an entry script before runtime execution
 * establishes the caller's current module.
 */
export function getScriptDefinition(
  env: Env,
  name: string,
): { node: QAst; moduleRef: ModuleRef | null } | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    const script = frame.scripts.get(name);
    if (script !== undefined) {
      return {
        node: script,
        moduleRef: getFrameModuleRef(frame) ?? null,
      };
    }
  }
  return undefined;
}

/**
 * Find the defining module for a specific script node.
 */
export function getScriptDefiningModule(
  env: Env,
  scriptNode: QAst,
): ModuleRef | null {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    for (const [, script] of frame.scripts) {
      if (script === scriptNode) {
        return getFrameModuleRef(frame) ?? null;
      }
    }
  }
  return null;
}

/**
 * Find the defining module for a callable entry.
 */
export function getCallableDefiningModule(
  env: Env,
  entry: CallableEntry,
): ModuleRef | null {
  if (entry.importedFrom !== undefined) {
    const resolved =
      resolveModule(env, entry.importedFrom) ?? entry.importedFrom;
    return findModuleRef(env, resolved) ?? null;
  }

  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    for (const [, candidate] of frame.locals) {
      if (candidate === entry) {
        return getFrameModuleRef(frame) ?? null;
      }
    }
  }

  return null;
}

/**
 * Register a callable (function or macro) in the current frame.
 * Returns a NEW Env.
 *
 * @param variant  FUNCTION | MACRO | IMPORTED_FUNCTION
 * @param name     Local name (may differ from the node's attr["name"]).
 * @param node     The defining QAST node.
 * @param importedFrom  Module prefix if imported.
 */
export function registerCallable(
  env: Env,
  variant: CallableEntry["variant"],
  name: string,
  node: CallableEntry["node"],
  importedFrom?: string,
): Env {
  const top = currentFrame(env);
  const entry: CallableEntry = Object.freeze({
    variant,
    node,
    ...(importedFrom !== undefined ? { importedFrom } : {}),
  });
  const newLocals = new Map(top.locals);
  newLocals.set(name, entry);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    locals: Object.freeze(newLocals),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Register a local function in the current frame.
 */
export function registerFunction(
  env: Env,
  name: string,
  node: CallableEntry["node"],
): Env {
  return registerCallable(env, CALLABLE_VARIANT.FUNCTION, name, node);
}

/**
 * Register a local macro in the current frame.
 */
export function registerMacro(
  env: Env,
  name: string,
  node: CallableEntry["node"],
): Env {
  return registerCallable(env, CALLABLE_VARIANT.MACRO, name, node);
}

/**
 * Register a local script in the current frame.
 */
export function registerScript(env: Env, name: string, node: QAst): Env {
  const top = currentFrame(env);
  const newScripts = new Map(top.scripts);
  newScripts.set(name, node);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    scripts: Object.freeze(newScripts),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Register an imported function in the current frame.
 */
export function registerImportedFunction(
  env: Env,
  localName: string,
  remoteName: string,
  node: CallableEntry["node"],
  importedFrom: string,
): Env {
  // The callable is stored under its LOCAL name; the importedFrom field
  // tracks the origin for diagnostics and remote resolution.
  const top = currentFrame(env);
  const entry: CallableEntry = Object.freeze({
    variant: CALLABLE_VARIANT.IMPORTED_FUNCTION,
    node,
    importedFrom,
  });
  const newImports = new Map(top.imports);
  newImports.set(localName, entry);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    imports: Object.freeze(newImports),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Module namespace
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Look up a module definition or alias in the current and parent frames.
 * Resolution order: alias → absolute module name (innermost frame first).
 *
 * Returns the ModuleRef or AliasEntry, or undefined if not found.
 */
export function getModuleEntry(
  env: Env,
  name: string,
): ModuleRef | AliasEntry | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.modules.has(name)) {
      return frame.modules.get(name);
    }
  }
  return undefined;
}

function getFrameModuleRef(frame: EnvFrame): ModuleRef | undefined {
  if (frame.frameType !== FRAME_TYPE.MODULE || frame.name === undefined) {
    return undefined;
  }
  const entry = frame.modules.get(frame.name);
  if (entry !== undefined && "node" in entry) {
    return entry;
  }
  return undefined;
}

function frameDefinesModule(frame: EnvFrame, moduleName: string): boolean {
  const moduleRef = getFrameModuleRef(frame);
  return moduleRef?.absoluteName === moduleName;
}

function findModuleRef(env: Env, moduleName: string): ModuleRef | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    const entry = frame.modules.get(moduleName);
    if (entry !== undefined && "node" in entry) {
      return entry;
    }
  }
  return undefined;
}

function lookupModuleName(
  env: Env,
  explicitModuleName?: string,
): string | undefined {
  return explicitModuleName ?? env.currentModule?.absoluteName;
}

function isFrameVisibleForModuleLookup(
  frame: EnvFrame,
  scopeModuleAbsoluteName: string | undefined,
): boolean {
  const frameModuleRef = getFrameModuleRef(frame);
  if (frameModuleRef === undefined) return true;
  if (!frameModuleRef.absoluteName.includes(".")) return true;
  if (scopeModuleAbsoluteName === undefined) return false;
  return isAncestorModule(frameModuleRef.absoluteName, scopeModuleAbsoluteName);
}

function isAncestorModule(
  ancestorModuleName: string,
  scopeModuleAbsoluteName: string,
): boolean {
  return (
    ancestorModuleName === scopeModuleAbsoluteName ||
    scopeModuleAbsoluteName.startsWith(ancestorModuleName + ".")
  );
}

/**
 * Register a module definition in the current frame.
 * Returns a NEW Env.
 */
export function registerModule(env: Env, ref: ModuleRef): Env {
  const top = currentFrame(env);
  const topModules = new Map(top.modules);
  topModules.set(ref.name, ref);
  const topFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(topModules),
  });

  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = topFrame;

  for (let i = 0; i < newFrames.length; i++) {
    const frame = newFrames[i]!;
    if (frame.frameType !== FRAME_TYPE.FILE) continue;
    const fileModules = new Map(frame.modules);
    fileModules.set(ref.absoluteName, ref);
    newFrames[i] = Object.freeze({
      ...frame,
      modules: Object.freeze(fileModules),
    });
  }

  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Register an alias (short-name → resolved-module-prefix mapping) in the
 * current frame.  Returns a NEW Env.
 */
export function registerAlias(env: Env, as: string, from: string): Env {
  const top = currentFrame(env);
  const entry: AliasEntry = Object.freeze({ as, from });
  const newModules = new Map(top.modules);
  newModules.set(as, entry);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(newModules),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Resolve a module name through the alias chain.
 *
 * Resolution order per goal.txt §12.4:
 *   1. Lexical alias  — look up the name in the module namespace; if it's an
 *      AliasEntry (has a "from" field), follow the target:
 *        - If the target starts with uppercase: it's an absolute module name →
 *          verify it exists as a ModuleRef and return it.
 *        - If the target is lowercase: recursively resolve it as another alias.
 *          If that yields nothing, treat the bare target as the final resolved name
 *          (supporting the common pattern of alias "U" → "Utils" where the target
 *          is the absolute module name even if lowercase).
 *   2. Absolute module name — if the name starts with an uppercase letter and
 *      is registered as a ModuleRef, return it.
 *
 * This means an alias registered with the same name as an absolute module
 * will shadow the absolute module, matching Elixir's alias shadowing rules.
 * Innermost frame is always searched first (lexical scoping).
 *
 * @returns The resolved absolute module name, or undefined if unresolved.
 */
function resolveModuleInternal(
  env: Env,
  name: string,
  seen: Set<string>,
): string | null | undefined {
  if (seen.has(name)) {
    return null;
  }
  seen.add(name);

  const entry = getModuleEntry(env, name);
  if (entry !== undefined && "from" in entry) {
    const resolved = resolveModuleInternal(env, entry.from, seen);
    if (typeof resolved === "string") {
      return resolved;
    }
    if (resolved === null) {
      return null;
    }

    if (!entry.from.includes(".")) {
      return entry.from;
    }

    return undefined;
  }

  if (/^[A-Z]/.test(name)) {
    const target = getModuleEntry(env, name);
    if (target !== undefined && "node" in target) {
      return target.absoluteName;
    }
  }

  return undefined;
}

export function resolveModule(env: Env, name: string): string | undefined {
  const resolved = resolveModuleInternal(env, name, new Set<string>());
  return typeof resolved === "string" ? resolved : undefined;
}

/**
 * Mark a module as "used" (宏模块已注入) in the current frame.
 *
 * This tracks which modules have been `use`d so that later items see the
 * correct lexical state.  The set of used modules is stored on the current
 * frame under a synthetic "__used" key in the modules map.
 *
 * Per goal.txt §17.5: use-injected definitions are tracked separately from
 * locally-defined names.  Conflicts between two use injections (with no
 * local override) are a compile error handled during validation, not here.
 */
export function recordUse(env: Env, moduleName: string): Env {
  const top = currentFrame(env);
  const newModules = new Map(top.modules);
  const used: ReadonlySet<string> =
    (newModules.get("__used") as unknown as ReadonlySet<string>) ??
    new Set<string>();
  const newUsed = new Set(used);
  newUsed.add(moduleName);
  newModules.set(
    "__used",
    Object.freeze(newUsed) as unknown as ModuleRef | AliasEntry,
  );
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(newModules),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Return the set of module names that have been `use`d in the current
 * frame (and all parent frames, innermost first).
 */
export function getUsedModules(env: Env): Set<string> {
  const result = new Set<string>();
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const used = env.frames[i]!.modules.get("__used") as unknown as
      | ReadonlySet<string>
      | undefined;
    if (used) {
      for (const m of used) result.add(m);
    }
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Require / use
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mark a module as "required" (宏模块已启用) in the current frame.
 *
 * This is a lightweight flag: unlike registerModule which stores a ModuleRef,
 * requiredModules just tracks which modules have been `require`d so that
 * macro calls can be dispatched correctly.
 *
 * The set of required modules is stored on the current frame under a
 * synthetic "__required" key in the modules map.
 */
export function requireModule(env: Env, moduleName: string): Env {
  const top = currentFrame(env);
  const newModules = new Map(top.modules);
  const required: ReadonlySet<string> =
    (newModules.get("__required") as unknown as ReadonlySet<string>) ??
    new Set<string>();
  const newRequired = new Set(required);
  newRequired.add(moduleName);
  newModules.set(
    "__required",
    Object.freeze(newRequired) as unknown as ModuleRef | AliasEntry,
  );
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(newModules),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

/**
 * Return the set of module names that have been `require`d in the current
 * frame (and all parent frames, innermost first).
 */
export function getRequiredModules(env: Env): Set<string> {
  const result = new Set<string>();
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const required = env.frames[i]!.modules.get("__required") as unknown as
      | ReadonlySet<string>
      | undefined;
    if (required) {
      for (const m of required) result.add(m);
    }
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Module context helpers (__MODULE__ / __CALLER__)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return the current module context (__MODULE__ equivalent).
 * Returns null when evaluation is happening at the file top level with no
 * enclosing module.
 */
export function getModuleContext(env: Env): ModuleRef | null {
  return env.currentModule;
}

/**
 * Return the compile-time caller context (__CALLER__ equivalent).
 * Only populated when eval() is called inside macro expansion.
 */
export function getCallerContext(env: Env): ModuleRef | null {
  return env.caller;
}

/**
 * Extract the module name string from a ModuleRef, or null if there is no module.
 *
 * This is the canonical way to obtain the `__MODULE__` value that should be
 * injected into the embedded-code scope by the evalCode handler.
 *
 * Usage in an evalCode handler:
 *   const moduleName = moduleRefName(getModuleContext(env));
 *   // inject moduleName as the "__MODULE__" variable in the embedded-code scope
 */
export function moduleRefName(ref: ModuleRef | null): string | null {
  return ref?.absoluteName ?? ref?.name ?? null;
}

/**
 * Extract the module name string from a caller ModuleRef, or null if there is no caller.
 *
 * This is the canonical way to obtain the `__CALLER__` value that should be
 * injected into the embedded-code scope by the evalCode handler when evaluating
 * code inside a macro body.
 *
 * Per goal.txt §17.6: __CALLER__ is the compile-time caller context, only
 * visible inside macro execution. It reflects the call-site module context.
 *
 * Usage in an evalCode handler:
 *   const callerName = callerRefName(getCallerContext(env));
 *   // inject callerName as the "__CALLER__" variable in the embedded-code scope
 */
export function callerRefName(ref: ModuleRef | null): string | null {
  return ref?.absoluteName ?? ref?.name ?? null;
}

/**
 * Return a NEW Env with the currentModule field set to `ref`.
 * This is called when entering a module body during expand.
 */
export function setModuleContext(env: Env, ref: ModuleRef | null): Env {
  return Object.freeze({
    ...env,
    currentModule: ref,
  });
}

/**
 * Return a NEW Env with the caller field set to `ref`.
 * This is called by the macro expander when invoking a macro.
 */
export function setCallerContext(env: Env, ref: ModuleRef | null): Env {
  return Object.freeze({
    ...env,
    caller: ref,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Scope helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return a NEW Env representing entering a named module scope.
 *
 * This is a convenience that:
 *   1. Pushes a MODULE frame
 *   2. Registers the module definition in the new MODULE frame
 *   3. Sets currentModule to the new ModuleRef
 *
 * The returned Env is ready for expanding the module body.
 *
 * Module definitions are stored in the MODULE frame's namespace (frame.modules),
 * not in the parent FILE frame.  This means that getModuleEntry() must search
 * all MODULE frames (not FILE frames) for module definitions.
 */
export function enterModule(env: Env, moduleRef: ModuleRef): Env {
  const withFrame = pushFrame(env, FRAME_TYPE.MODULE, moduleRef.name);
  const withDef = registerModule(withFrame, moduleRef);
  return setModuleContext(withDef, moduleRef);
}

/**
 * Return a NEW Env representing exiting the current module scope.
 *
 * This pops the MODULE frame and restores currentModule to the parent module
 * (or null if the parent was the file level).
 */
export function leaveModule(env: Env): Env {
  const popped = popFrame(env);
  // Restore currentModule to the enclosing module, if any.
  // Walk parent frames to find the nearest MODULE frame.
  let parentModule: ModuleRef | null = null;
  for (let i = popped.frames.length - 1; i >= 0; i--) {
    const f = popped.frames[i]!;
    if (f.frameType === FRAME_TYPE.MODULE && f.name) {
      const entry = f.modules.get(f.name);
      if (entry !== undefined && "node" in entry) {
        parentModule = entry;
        break;
      }
    }
  }
  return Object.freeze({
    ...popped,
    currentModule: parentModule,
  });
}

/**
 * Return a NEW Env representing entering a function body.
 *
 * The function's QAST node should already be registered via registerFunction
 * BEFORE calling this (so the callable is visible in the parent scope).
 *
 * @param name  The function name (for diagnostics).
 */
export function enterFunction(env: Env, name: string): Env {
  return pushFrame(env, FRAME_TYPE.FUNCTION, name);
}

/**
 * Return a NEW Env representing entering a macro body.
 *
 * The macro's QAST node should already be registered via registerMacro
 * BEFORE calling this.
 *
 * @param name  The macro name (for diagnostics).
 */
export function enterMacro(env: Env, name: string): Env {
  return pushFrame(env, FRAME_TYPE.MACRO, name);
}

/**
 * Return a NEW Env representing entering a script body.
 *
 * @param name  The script name (for diagnostics).
 */
export function enterScript(env: Env, name: string): Env {
  return pushFrame(env, FRAME_TYPE.SCRIPT, name);
}

/**
 * Return a NEW Env representing entering a loop body (for break/continue validation).
 *
 * @param name  Optional label for the loop.
 */
export function enterLoop(env: Env, name?: string): Env {
  return pushFrame(env, FRAME_TYPE.LOOP, name);
}

/**
 * Return a NEW Env representing entering a compile block scope.
 *
 * Per goal.txt §10.1, §10.3, and Task 58:
 * - enterCompileBlock pushes a COMPILE_BLOCK frame AND saves the current compileTemps
 *   on the compileTempsStack, resetting compileTemps to a fresh empty map.
 * - This gives each COMPILE_BLOCK its own temp namespace, preventing inner
 *   compile temps from leaking to outer scopes (correct lexical scoping).
 * - When the block exits (leaveCompileBlock), the saved compileTemps are
 *   restored, achieving "compile temps are discarded on scope exit" semantics.
 */
export function enterCompileBlock(env: Env): Env {
  const newFrame = pushFrame(env, FRAME_TYPE.COMPILE_BLOCK);
  // Push current compileTemps onto the stack (save for later restoration).
  const newStack = Object.freeze([...env.compileTempsStack, env.compileTemps]);
  return Object.freeze({
    ...newFrame,
    compileTempsStack: newStack,
    compileTemps: Object.freeze(new Map<string, Value>()),
  });
}

/**
 * Return a NEW Env representing exiting the current compile block scope.
 *
 * Restores the saved compileTemps (discards this COMPILE_BLOCK's temps).
 * Per goal.txt §10.1, §10.3: compile temps are block-scoped; exiting a
 * compile block discards that block's temps and restores the outer state.
 */
export function leaveCompileBlock(env: Env): Env {
  // Pop the saved compileTemps from the stack.
  const stack = env.compileTempsStack;
  const restored =
    stack.length > 0 ? stack[stack.length - 1]! : new Map<string, Value>();
  const newStack = Object.freeze(stack.slice(0, -1));
  return Object.freeze({
    ...popFrame(env),
    compileTempsStack: newStack,
    compileTemps: restored,
  });
}

/**
 * Return a NEW Env with a different phase, clearing compileTemps when
 * switching from compile/macro to runtime.
 *
 * Per goal.txt §6.4 and Task 58: compile temps must stay out of runtime state
 * even when the same evaluator core executes both phases.  Switching the phase
 * to RUNTIME discards the compileTemps map so that getValue only sees runtime
 * temps from this point forward.
 *
 * This is used when the same Env must transition from compile to runtime
 * (e.g. in REPL scenarios where the session env is reused across phases).
 * In the normal compile pipeline, a fresh Env is created per phase, so this
 * function is only needed for session-based reuse.
 */
export function envForPhase(env: Env, phase: Phase): Env {
  if (env.phase === phase) return env;
  return Object.freeze({
    ...env,
    phase,
    // Discard compileTemps when entering runtime — they must not leak into
    // runtime state.  This is the core guarantee of Task 58.
    compileTemps:
      phase === PHASE.RUNTIME
        ? Object.freeze(new Map<string, Value>())
        : env.compileTemps,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Break / continue frame guard
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return true when the current Env has a LOOP frame visible in its chain.
 * Used to validate that break/continue appear only inside loop bodies.
 */
export function isInsideLoop(env: Env): boolean {
  return env.frames.some((f) => f.frameType === FRAME_TYPE.LOOP);
}

/**
 * Return the nearest enclosing loop frame, or undefined if not inside a loop.
 */
export function getEnclosingLoop(env: Env): EnvFrame | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const f = env.frames[i]!;
    if (f.frameType === FRAME_TYPE.LOOP) return f;
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Frame introspection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return all frame type labels from root to current (for debugging / diagnostics).
 */
export function frameTypes(env: Env): FrameType[] {
  return env.frames.map((f) => f.frameType);
}

/**
 * Return the depth of the frame stack (≥ 1; the root file frame is always present).
 */
export function frameDepth(env: Env): number {
  return env.frames.length;
}

// ─────────────────────────────────────────────────────────────────────────────
// Binding existence checks (used by linter / validator)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * True when a name is bound as a value (temp / args / attr / var) in any visible frame.
 */
export function isValueBound(env: Env, name: string): boolean {
  return getValue(env, name) !== undefined;
}

/**
 * True when a name is registered as a callable in any visible frame.
 */
export function isCallableBound(env: Env, name: string): boolean {
  return getCallable(env, name) !== undefined;
}

/**
 * True when a name is registered as a value-level callable in any visible frame.
 */
export function isFunctionLikeCallableBound(env: Env, name: string): boolean {
  return getFunctionLikeCallable(env, name) !== undefined;
}

/**
 * True when a name is registered as a script in any visible frame.
 */
export function isScriptBound(env: Env, name: string): boolean {
  return getScript(env, name) !== undefined;
}

/**
 * True when a name is registered as a module or alias in any visible frame.
 */
export function isModuleBound(env: Env, name: string): boolean {
  return getModuleEntry(env, name) !== undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Immutability helpers (for tests)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return true when the Env and all its frames are deeply frozen.
 * Used in tests to verify immutability guarantees.
 */
export function isEnvFrozen(env: Env): boolean {
  if (!Object.isFrozen(env)) return false;
  if (!Object.isFrozen(env.frames)) return false;
  if (!Object.isFrozen(env.compileTemps)) return false;
  if (!Object.isFrozen(env.compileTempsStack)) return false;
  if (!Object.isFrozen(env.runtimePersistableTemps)) return false;
  for (const ct of env.compileTempsStack) {
    if (!Object.isFrozen(ct)) return false;
  }
  for (const frame of env.frames) {
    if (!Object.isFrozen(frame)) return false;
    if (!Object.isFrozen(frame.temps)) return false;
    if (!Object.isFrozen(frame.args)) return false;
    if (!Object.isFrozen(frame.attrs)) return false;
    if (!Object.isFrozen(frame.vars)) return false;
    if (!Object.isFrozen(frame.locals)) return false;
    if (!Object.isFrozen(frame.imports)) return false;
    if (!Object.isFrozen(frame.modules)) return false;
  }
  return true;
}
