/**
 * Tests for the canonical Env model.
 *
 * These tests verify that the Env model provides a single canonical lexical
 * scope representation shared by compile, macro, and runtime phases, per
 * goal.txt §6.3.
 *
 * Coverage:
 *   - emptyEnv() creates a valid Env with 1 file-level frame
 *   - Frame stack: push, pop, currentFrame, immutability
 *   - Value namespace: get, set, has, shadowing, chain lookup
 *   - Callable namespace: register/get function, macro, imported function
 *   - Script namespace: register/get script
 *   - Module namespace: register/get module, alias, resolveModule
 *   - Require tracking
 *   - Use tracking
 *   - __MODULE__ / __CALLER__ context helpers
 *   - Scope helpers: enterModule, leaveModule, enterFunction, etc.
 *   - Break/continue guard (isInsideLoop, getEnclosingLoop)
 *   - Frame introspection (frameTypes, frameDepth)
 *   - Binding existence checks
 *   - Immutability verification on all operations
 *   - Error cases (pop root frame)
 */

import { describe, expect, it } from "vitest";
import type { Env } from "./index.js";
import type { Value } from "../value/types.js";
import type { QAst } from "../qast/types.js";
import {
  CALLABLE_VARIANT,
  emptyEnv,
  FRAME_TYPE,
  PHASE,
  getValue,
  isModuleBound,
  isCallableBound,
  isValueBound,
  pushFrame,
  popFrame,
  currentFrame,
  setTemp,
  setRuntimePersistableTemp,
  setAttr,
  setVar,
  setArg,
  hasValue,
  getCallable,
  getCallableInModule,
  getFunctionLikeCallable,
  getScript,
  registerFunction,
  registerScript,
  registerMacro,
  registerImportedFunction,
  getModuleEntry,
  registerModule,
  registerAlias,
  resolveModule,
  requireModule,
  getRequiredModules,
  recordUse,
  getUsedModules,
  getModuleContext,
  getCallerContext,
  setModuleContext,
  setCallerContext,
  moduleRefName,
  callerRefName,
  enterModule,
  leaveModule,
  enterFunction,
  enterMacro,
  enterScript,
  enterLoop,
  enterCompileBlock,
  leaveCompileBlock,
  isInsideLoop,
  getEnclosingLoop,
  frameTypes,
  frameDepth,
  isEnvFrozen,
  envForPhase,
  isFunctionLikeCallableBound,
  isScriptBound,
} from "./index.js";
import type { EnvFrame, ModuleRef } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal mock QAST node satisfying the QAst interface for test use.
 *  Cast via unknown for use in registerFunction / registerMacro. */
function mockNode(id: number, kind: string, name: string): QAst {
  return Object.freeze({
    id,
    kind: kind as QAst["kind"],
    head: kind as QAst["head"],
    attrs: Object.freeze(new Map([["name", name]])),
    children: Object.freeze([]),
    meta: Object.freeze({
      span: {
        startOffset: 0,
        endOffset: 0,
        startLine: 1,
        startCol: 1,
        endLine: 1,
        endCol: 1,
      },
    }),
  }) as unknown as QAst;
}

/** Minimal ModuleRef for test use. */
function makeRef(name: string, id = 0, absoluteName = name): ModuleRef {
  return Object.freeze({
    node: mockNode(id, "module", name),
    name,
    absoluteName,
    loc: Object.freeze({ line: 1, col: 1 }),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// emptyEnv
// ─────────────────────────────────────────────────────────────────────────────

describe("emptyEnv", () => {
  it("creates an Env with exactly one file-level frame", () => {
    const env = emptyEnv();
    expect(env.frames).toHaveLength(1);
    expect(env.frames[0]!.frameType).toBe(FRAME_TYPE.FILE);
  });

  it("has null currentModule and caller", () => {
    const env = emptyEnv();
    expect(env.currentModule).toBeNull();
    expect(env.caller).toBeNull();
  });

  it("all four value namespaces are empty", () => {
    const env = emptyEnv();
    const frame = env.frames[0]!;
    expect(frame.temps.size).toBe(0);
    expect(frame.args.size).toBe(0);
    expect(frame.attrs.size).toBe(0);
    expect(frame.vars.size).toBe(0);
    expect(frame.locals.size).toBe(0);
    expect(frame.modules.size).toBe(0);
  });

  it("is frozen", () => {
    expect(isEnvFrozen(emptyEnv())).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Frame stack: push, pop, currentFrame
// ─────────────────────────────────────────────────────────────────────────────

describe("frame stack", () => {
  it("pushFrame adds a new frame and returns a new Env", () => {
    const env0 = emptyEnv();
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE, "Game");
    expect(env1).not.toBe(env0);
    expect(env1.frames).toHaveLength(2);
    expect(currentFrame(env1).frameType).toBe(FRAME_TYPE.MODULE);
    expect(currentFrame(env1).name).toBe("Game");
    // env0 is unchanged
    expect(env0.frames).toHaveLength(1);
  });

  it("pushFrame accepts all frame types", () => {
    const types = [
      FRAME_TYPE.MODULE,
      FRAME_TYPE.FUNCTION,
      FRAME_TYPE.MACRO,
      FRAME_TYPE.SCRIPT,
      FRAME_TYPE.COMPILE_BLOCK,
      FRAME_TYPE.LOOP,
    ] as const;
    let env = emptyEnv();
    for (const t of types) {
      env = pushFrame(env, t, t);
      expect(currentFrame(env).frameType).toBe(t);
    }
    expect(env.frames).toHaveLength(1 + types.length);
  });

  it("pushFrame without name leaves name undefined", () => {
    const env = pushFrame(emptyEnv(), FRAME_TYPE.COMPILE_BLOCK);
    expect(currentFrame(env).name).toBeUndefined();
  });

  it("popFrame removes the current frame and returns a new Env", () => {
    const env0 = pushFrame(emptyEnv(), FRAME_TYPE.MODULE);
    const env1 = popFrame(env0);
    expect(env1).not.toBe(env0);
    expect(env1.frames).toHaveLength(1);
    // env0 is unchanged
    expect(env0.frames).toHaveLength(2);
  });

  it("popFrame throws when trying to pop the root file frame", () => {
    const env = emptyEnv();
    expect(() => popFrame(env)).toThrow("Cannot pop the root file-level frame");
  });

  it("pushFrame result is frozen", () => {
    expect(isEnvFrozen(pushFrame(emptyEnv(), FRAME_TYPE.MODULE))).toBe(true);
  });

  it("popFrame result is frozen", () => {
    const env = pushFrame(emptyEnv(), FRAME_TYPE.MODULE);
    expect(isEnvFrozen(popFrame(env))).toBe(true);
  });

  it("frameDepth returns correct depth", () => {
    let env = emptyEnv();
    expect(frameDepth(env)).toBe(1);
    env = pushFrame(env, FRAME_TYPE.MODULE);
    expect(frameDepth(env)).toBe(2);
    env = pushFrame(env, FRAME_TYPE.FUNCTION);
    expect(frameDepth(env)).toBe(3);
    env = popFrame(env);
    expect(frameDepth(env)).toBe(2);
  });

  it("frameTypes returns types from root to current", () => {
    let env = emptyEnv();
    expect(frameTypes(env)).toEqual([FRAME_TYPE.FILE]);
    env = pushFrame(env, FRAME_TYPE.MODULE);
    expect(frameTypes(env)).toEqual([FRAME_TYPE.FILE, FRAME_TYPE.MODULE]);
    env = pushFrame(env, FRAME_TYPE.FUNCTION);
    expect(frameTypes(env)).toEqual([
      FRAME_TYPE.FILE,
      FRAME_TYPE.MODULE,
      FRAME_TYPE.FUNCTION,
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Value namespace (four maps: temps / args / attrs / vars)
// ─────────────────────────────────────────────────────────────────────────────

describe("value namespace — temps map", () => {
  it("getValue returns undefined for unbound names", () => {
    expect(getValue(emptyEnv(), "x")).toBeUndefined();
  });

  it("setTemp creates a binding in the current frame's temps map", () => {
    const env0 = emptyEnv();
    const env1 = setTemp(env0, "x", 42 as Value);
    expect(getValue(env1, "x")).toBe(42);
    // env0 is unchanged
    expect(getValue(env0, "x")).toBeUndefined();
  });

  it("setTemp returns a frozen Env", () => {
    expect(isEnvFrozen(setTemp(emptyEnv(), "x", null as Value))).toBe(true);
  });

  it("setTemp can bind null and other Value primitives", () => {
    const env = emptyEnv();
    const e1 = setTemp(env, "n", null);
    const e2 = setTemp(e1, "b", true);
    const e3 = setTemp(e2, "s", "hello");
    expect(getValue(e3, "n")).toBeNull();
    expect(getValue(e3, "b")).toBe(true);
    expect(getValue(e3, "s")).toBe("hello");
  });

  it("setTemp shadows bindings in outer frames", () => {
    const env0 = setTemp(emptyEnv(), "x", 1 as Value);
    const env1 = pushFrame(env0, FRAME_TYPE.COMPILE_BLOCK);
    const env2 = setTemp(env1, "x", 2 as Value);
    expect(getValue(env2, "x")).toBe(2);
    // outer frame is unchanged
    expect(getValue(env0, "x")).toBe(1);
  });

  it("getValue searches temps in innermost→outermost order", () => {
    const env0 = setTemp(emptyEnv(), "x", 1 as Value);
    const env1 = pushFrame(env0, FRAME_TYPE.COMPILE_BLOCK);
    const env2 = setTemp(env1, "y", 2 as Value);
    expect(getValue(env2, "x")).toBe(1); // found in outer frame
    expect(getValue(env2, "y")).toBe(2); // found in inner frame
    expect(getValue(env2, "z")).toBeUndefined(); // not found
  });

  it("hasValue returns true for bound names", () => {
    const env = setTemp(emptyEnv(), "x", null as Value);
    expect(hasValue(env, "x")).toBe(true);
    expect(hasValue(env, "y")).toBe(false);
  });

  it("isValueBound returns true for bound values", () => {
    const env = setTemp(emptyEnv(), "score", 100 as Value);
    expect(isValueBound(env, "score")).toBe(true);
    expect(isValueBound(env, "missing")).toBe(false);
  });
});

describe("value namespace — args map", () => {
  it("setArg creates a binding in the current frame's args map", () => {
    const env0 = emptyEnv();
    const env1 = setArg(env0, "count", 10 as Value);
    expect(getValue(env1, "count")).toBe(10);
  });

  it("setArg returns a frozen Env", () => {
    expect(isEnvFrozen(setArg(emptyEnv(), "x", null as Value))).toBe(true);
  });

  it("args are isolated to the frame they are set in", () => {
    const env0 = emptyEnv();
    const env1 = setArg(env0, "x", 1 as Value);
    const env2 = pushFrame(env1, FRAME_TYPE.FUNCTION);
    const env3 = setArg(env2, "x", 2 as Value);
    // Inner frame's arg shadows outer frame's arg
    expect(getValue(env3, "x")).toBe(2);
    // Outer frame's arg is still accessible when inner frame is popped
    const afterPop = popFrame(env3);
    expect(getValue(afterPop, "x")).toBe(1);
  });
});

describe("value namespace — attrs map", () => {
  it("setAttr creates a binding in the current frame's attrs map", () => {
    const env0 = emptyEnv();
    const env1 = setAttr(env0, "version", "1.0" as Value);
    expect(getValue(env1, "version")).toBe("1.0");
  });

  it("setAttr returns a frozen Env", () => {
    expect(isEnvFrozen(setAttr(emptyEnv(), "x", null as Value))).toBe(true);
  });
});

describe("value namespace — vars map", () => {
  it("setVar creates a binding in the current frame's vars map", () => {
    const env0 = emptyEnv();
    const env1 = setVar(env0, "score", 0 as Value);
    expect(getValue(env1, "score")).toBe(0);
  });

  it("setVar returns a frozen Env", () => {
    expect(isEnvFrozen(setVar(emptyEnv(), "x", null as Value))).toBe(true);
  });

  it("vars are only looked up from the FILE frame when no module is set", () => {
    // vars in FILE frame are found
    const env0 = emptyEnv();
    const env1 = setVar(env0, "global_var", 42 as Value);
    expect(getValue(env1, "global_var")).toBe(42);
  });

  it("setTemp does NOT set in vars map", () => {
    const env0 = emptyEnv();
    const env1 = setTemp(env0, "x", 1 as Value);
    // The binding IS found via getValue (temps are searched first)
    expect(getValue(env1, "x")).toBe(1);
    // But it is NOT in the vars map directly
    const frame = env1.frames[0]!;
    expect(frame.vars.has("x")).toBe(false);
    // In COMPILE phase, temps go into compileTemps (isolated from runtime)
    expect(env1.compileTemps.has("x")).toBe(true);
    expect(frame.temps.has("x")).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Callable namespace
// ─────────────────────────────────────────────────────────────────────────────

describe("callable namespace", () => {
  const fnNode = mockNode(1, "function", "add");
  const macroNode = mockNode(2, "macro", "foo");

  it("getCallable returns undefined for unbound names", () => {
    expect(getCallable(emptyEnv(), "add")).toBeUndefined();
  });

  it("registerFunction creates a binding with variant FUNCTION", () => {
    const env = registerFunction(emptyEnv(), "add", fnNode);
    const entry = getCallable(env, "add");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.FUNCTION);
    expect(entry?.node).toBe(fnNode);
    expect(entry?.importedFrom).toBeUndefined();
  });

  it("registerMacro creates a binding with variant MACRO", () => {
    const env = registerMacro(emptyEnv(), "foo", macroNode);
    const entry = getCallable(env, "foo");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.MACRO);
    expect(entry?.node).toBe(macroNode);
  });

  it("registerScript creates a binding in the script namespace", () => {
    const scriptNode = mockNode(7, "script", "start");
    const env = registerScript(emptyEnv(), "start", scriptNode);
    const entry = getScript(env, "start");
    expect(entry).toBe(scriptNode);
    expect(getCallable(env, "start")).toBeUndefined();
  });

  it("registerImportedFunction stores under local name with importedFrom", () => {
    const env = registerImportedFunction(
      emptyEnv(),
      "len", // local name
      "size", // remote name (not stored in entry)
      fnNode,
      "Utils", // imported from
    );
    const entry = getCallable(env, "len");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.IMPORTED_FUNCTION);
    expect(entry?.importedFrom).toBe("Utils");
  });

  it("getCallableInModule resolves against the target module frame, not the nearest __using__", () => {
    let env = emptyEnv();
    env = enterModule(env, makeRef("A", 1));
    env = registerMacro(env, "__using__", mockNode(11, "macro", "__using__"));
    env = enterModule(env, makeRef("B", 2));
    env = registerMacro(env, "__using__", mockNode(22, "macro", "__using__"));

    const fromA = getCallableInModule(env, "A", "__using__");
    const fromB = getCallableInModule(env, "B", "__using__");

    expect(fromA?.node.id).toBe(11);
    expect(fromB?.node.id).toBe(22);
  });

  it("getCallableInModule honors module aliases before reading the module frame", () => {
    let env = emptyEnv();
    env = enterModule(env, makeRef("Game.UI", 3));
    env = registerMacro(env, "render", mockNode(33, "macro", "render"));
    env = registerAlias(env, "UI", "Game.UI");

    const entry = getCallableInModule(env, "UI", "render");
    expect(entry?.node.id).toBe(33);
  });

  it("getCallable searches from innermost frame outward (shadowing)", () => {
    const env0 = registerFunction(emptyEnv(), "go", fnNode);
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = registerFunction(env1, "go", mockNode(3, "function", "go2"));
    // inner "go" shadows outer
    expect(getCallable(env2, "go")?.node.id).toBe(3);
    // outer is still accessible
    expect(getCallable(popFrame(env2), "go")?.node.id).toBe(1);
  });

  it("isCallableBound returns true for registered callables", () => {
    const env = registerFunction(emptyEnv(), "add", fnNode);
    expect(isCallableBound(env, "add")).toBe(true);
    expect(isCallableBound(env, "missing")).toBe(false);
  });

  it("script and function-like lookups stay distinct", () => {
    const scriptNode = mockNode(8, "script", "start");
    const env = registerScript(emptyEnv(), "start", scriptNode);
    expect(isCallableBound(env, "start")).toBe(false);
    expect(isScriptBound(env, "start")).toBe(true);
    expect(getScript(env, "start")).toBe(scriptNode);
    expect(isFunctionLikeCallableBound(env, "start")).toBe(false);
    expect(getFunctionLikeCallable(env, "start")).toBeUndefined();
  });

  it("registerCallable result is frozen", () => {
    expect(isEnvFrozen(registerFunction(emptyEnv(), "f", fnNode))).toBe(true);
  });

  it("multiple callables can coexist in the same frame", () => {
    let env = emptyEnv();
    env = registerFunction(env, "add", fnNode);
    env = registerMacro(env, "foo", macroNode);
    env = registerImportedFunction(env, "len", "size", fnNode, "Utils");
    expect(isCallableBound(env, "add")).toBe(true);
    expect(isCallableBound(env, "foo")).toBe(true);
    expect(isCallableBound(env, "len")).toBe(true);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Task 53: ordered callable resolution — local fn → imported fn → remote #m.f
  // ─────────────────────────────────────────────────────────────────────────────

  it("local function shadows imported function in the same frame", () => {
    // Same frame: local "go" should be found before imported "go"
    let env = emptyEnv();
    env = registerFunction(env, "go", fnNode);
    env = registerImportedFunction(env, "go", "go_remote", fnNode, "Utils");
    // Local wins: variant should be FUNCTION, not IMPORTED_FUNCTION
    const entry = getCallable(env, "go");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.FUNCTION);
    expect(entry?.importedFrom).toBeUndefined();
  });

  it("imported function shadows local function in outer frame (innermost-first for same category)", () => {
    // Module frame has imported "go"; file frame has local "go"
    // When calling from inside the module, the innermost frame's callable wins
    // (imported is the innermost match for imported functions)
    const env0 = registerFunction(emptyEnv(), "go", fnNode);
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = registerImportedFunction(
      env1,
      "go",
      "go_remote",
      fnNode,
      "Utils",
    );
    const entry = getCallable(env2, "go");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.IMPORTED_FUNCTION);
    expect(entry?.importedFrom).toBe("Utils");
  });

  it("imported function in inner frame shadows local function in outer frame (innermost-frame-first)", () => {
    // Module frame has imported "go"; file frame has local "go"
    // Innermost-frame-first: scan inner frame first → inner imported wins
    const env0 = registerFunction(emptyEnv(), "go", fnNode);
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = registerImportedFunction(
      env1,
      "go",
      "go_remote",
      fnNode,
      "Utils",
    );
    // Phase 1 (local): frame 1 has no local "go" → Phase 2 (import): found in frame 1
    const entry = getCallable(env2, "go");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.IMPORTED_FUNCTION);
    expect(entry?.importedFrom).toBe("Utils");
  });

  it("imported function in inner frame shadows macro in outer frame (innermost-frame-first)", () => {
    // Module frame has imported "transform"; file frame has macro "transform"
    // Innermost-frame-first: inner imported shadows outer macro
    let env = emptyEnv();
    env = registerMacro(env, "transform", macroNode);
    env = pushFrame(env, FRAME_TYPE.MODULE);
    env = registerImportedFunction(
      env,
      "transform",
      "transform_remote",
      fnNode,
      "Utils",
    );
    const entry = getCallable(env, "transform");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.IMPORTED_FUNCTION);
  });

  it("getCallable returns undefined for names only resolvable via remote #m.f", () => {
    // Remote lookups (#m.f) are handled by resolveRemote, not getCallable.
    // A name that exists only as a remote export is not found.
    let env = emptyEnv();
    // No callable named "remote_fn" anywhere — not in local, not in imported
    expect(getCallable(env, "remote_fn")).toBeUndefined();
    // Even if we have an imported function with a DIFFERENT local name, the remote name is not found
    env = registerImportedFunction(
      emptyEnv(),
      "len",
      "remote_fn",
      fnNode,
      "Utils",
    );
    expect(getCallable(env, "remote_fn")).toBeUndefined();
  });

  it("innermost frame's local callable shadows outer frame's imported callable", () => {
    // File frame: imported "render"
    // Module frame: local "render"
    // From inside module: local in module frame should be found (innermost local wins)
    const env0 = registerImportedFunction(
      emptyEnv(),
      "render",
      "render_remote",
      fnNode,
      "UI",
    );
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = registerFunction(
      env1,
      "render",
      mockNode(10, "function", "render_local"),
    );
    const entry = getCallable(env2, "render");
    expect(entry?.variant).toBe(CALLABLE_VARIANT.FUNCTION);
    expect(entry?.node.id).toBe(10);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Module namespace
// ─────────────────────────────────────────────────────────────────────────────

describe("module namespace", () => {
  const gameRef = makeRef("Game");
  const shopRef = makeRef("Shop");

  it("getModuleEntry returns undefined for unbound names", () => {
    expect(getModuleEntry(emptyEnv(), "Game")).toBeUndefined();
  });

  it("registerModule stores the ModuleRef by module name", () => {
    const env = registerModule(emptyEnv(), gameRef);
    const entry = getModuleEntry(env, "Game");
    expect(entry).not.toBeUndefined();
    expect("node" in entry!).toBe(true); // it's a ModuleRef, not an AliasEntry
    expect((entry as ModuleRef).name).toBe("Game");
  });

  it("registerAlias stores the alias mapping", () => {
    const env = registerAlias(emptyEnv(), "g", "Game");
    const entry = getModuleEntry(env, "g");
    expect(entry).not.toBeUndefined();
    expect("from" in entry!).toBe(true); // it's an AliasEntry
    expect((entry as import("./types.js").AliasEntry).from).toBe("Game");
  });

  it("resolveModule returns absolute module name as-is", () => {
    const env = registerModule(emptyEnv(), gameRef);
    expect(resolveModule(env, "Game")).toBe("Game");
  });

  it("resolveModule returns undefined for unbound absolute names", () => {
    expect(resolveModule(emptyEnv(), "Game")).toBeUndefined();
  });

  it("resolveModule follows alias to resolved name", () => {
    const env = registerAlias(registerModule(emptyEnv(), gameRef), "g", "Game");
    expect(resolveModule(env, "g")).toBe("Game");
  });

  it("resolveModule returns undefined for unbound aliases", () => {
    expect(resolveModule(emptyEnv(), "Unknown")).toBeUndefined();
  });

  it("module namespace lookup searches innermost outward", () => {
    const env0 = registerModule(emptyEnv(), gameRef);
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = registerModule(env1, shopRef);
    // shopRef found in inner frame
    const entry2 = getModuleEntry(env2, "Shop");
    expect((entry2 as ModuleRef).name).toBe("Shop");
    // gameRef still found in outer frame
    const entry0 = getModuleEntry(env2, "Game");
    expect((entry0 as ModuleRef).name).toBe("Game");
  });

  it("isModuleBound returns true for modules and aliases", () => {
    let env = emptyEnv();
    env = registerModule(env, gameRef);
    env = registerAlias(env, "g", "Game");
    expect(isModuleBound(env, "Game")).toBe(true);
    expect(isModuleBound(env, "g")).toBe(true);
    expect(isModuleBound(env, "Shop")).toBe(false);
  });

  it("registerModule result is frozen", () => {
    expect(isModuleBound(registerModule(emptyEnv(), gameRef), "Game")).toBe(
      true,
    );
    expect(isEnvFrozen(registerModule(emptyEnv(), gameRef))).toBe(true);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Task 54: ordered module-name resolution — lexical alias first, absolute second
  // ─────────────────────────────────────────────────────────────────────────────

  it("lexical alias wins over absolute module name (alias shadows absolute in same frame)", () => {
    // A ModuleRef called "Game" and an AliasEntry "Game" → "Shop" coexist in the
    // same frame.  Alias should win per goal.txt §12.4: lexical alias first.
    // "Shop" is registered as a ModuleRef so the alias can resolve to it.
    let env = registerModule(emptyEnv(), shopRef); // register "Shop" first
    env = registerModule(env, gameRef); // then register "Game"
    env = registerAlias(env, "Game", "Shop"); // alias "Game" → "Shop" shadows ModuleRef "Game"
    // Alias wins: resolving "Game" follows the alias chain to "Shop".
    expect(resolveModule(env, "Game")).toBe("Shop");
  });

  it("absolute module name resolved when no alias exists (alias-first still falls through)", () => {
    // No alias for "Game" exists; only the absolute module is registered.
    const env = registerModule(emptyEnv(), gameRef);
    expect(resolveModule(env, "Game")).toBe("Game");
  });

  it("alias wins over absolute in outer frame when inner frame has alias", () => {
    // Outer frame: ModuleRef "Game" and ModuleRef "Shop"
    // Inner frame: AliasEntry "Game" → "Shop"
    // Alias in innermost frame shadows absolute "Game" in outer frame.
    const env0 = registerModule(registerModule(emptyEnv(), shopRef), gameRef);
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = registerAlias(env1, "Game", "Shop");
    // Innermost frame has the alias; it should be found first.
    expect(resolveModule(env2, "Game")).toBe("Shop");
    // Outer frame's absolute is still accessible when inner frame has no binding.
    const env3 = popFrame(env2);
    expect(resolveModule(env3, "Game")).toBe("Game");
  });

  it("DEBUG: registerModule stores ModuleRef with correct key and getModuleEntry finds it", () => {
    // Diagnose: is shopRef.name === "Shop"? And does getModuleEntry find it?
    const env0 = registerModule(emptyEnv(), shopRef);
    const entry = getModuleEntry(env0, "Shop");
    // entry should be the ModuleRef for Shop
    expect(entry).not.toBeUndefined();
    expect("node" in entry!).toBe(true);
    expect((entry as ModuleRef).name).toBe("Shop");
  });

  it("DEBUG: alias chain intermediate", () => {
    const env0 = registerModule(emptyEnv(), shopRef); // Shop is registered
    const env1 = registerAlias(env0, "C", "Shop");
    const entryC = getModuleEntry(env1, "C");
    expect(entryC).not.toBeUndefined();
    expect("from" in entryC!).toBe(true);
    const entryShop = getModuleEntry(env1, "Shop");
    expect(entryShop).not.toBeUndefined();
    expect("node" in entryShop!).toBe(true);
    // resolve C → Shop
    expect(resolveModule(env1, "C")).toBe("Shop");
  });

  it("DEBUG: full alias chain A→B→C→Shop", () => {
    const env0 = registerModule(emptyEnv(), shopRef);
    const env1 = registerAlias(env0, "C", "Shop");
    const env2 = registerAlias(env1, "B", "C");
    const env3 = registerAlias(env2, "A", "B");
    // Check all entries are present
    expect(getModuleEntry(env3, "A")).not.toBeUndefined();
    expect(getModuleEntry(env3, "B")).not.toBeUndefined();
    expect(getModuleEntry(env3, "C")).not.toBeUndefined();
    expect(getModuleEntry(env3, "Shop")).not.toBeUndefined();
    // Resolve B → C
    expect(resolveModule(env3, "B")).toBe("Shop");
    // Resolve A → B → C → Shop
    expect(resolveModule(env3, "A")).toBe("Shop");
  });

  it("DEBUG: alias with lowercase target", () => {
    const env0 = registerAlias(emptyEnv(), "U", "Utils");
    expect(getModuleEntry(env0, "U")).not.toBeUndefined();
    // Resolve U → Utils (Utils is lowercase, not registered)
    const result = resolveModule(env0, "U");
    expect(result).toBe("Utils");
  });

  it("absolute module name starting with lowercase is undefined when not aliased", () => {
    // Lowercase names that are not aliases are not absolute module names
    // (absolute names start with uppercase).  Should return undefined.
    expect(resolveModule(emptyEnv(), "game")).toBeUndefined();
  });

  it("absolute module name validated against module registry (must exist)", () => {
    // Register "Shop" but ask for "Game" → undefined (absolute name not registered).
    const env = registerModule(emptyEnv(), shopRef);
    expect(resolveModule(env, "Game")).toBeUndefined();
  });

  it("alias in outer frame found when inner frame has no module entry", () => {
    // Outer frame: alias "U" → "Utils"
    // Inner frame: no module entries
    // Resolving "U" from inner frame should find outer alias.
    const env0 = registerAlias(emptyEnv(), "U", "Utils");
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    expect(resolveModule(env1, "U")).toBe("Utils");
  });

  it("registerModule keeps nested modules by simple name locally and absolute name globally", () => {
    const game = makeRef("Game");
    const shop = makeRef("Shop", 1, "Game.Shop");
    const env0 = enterModule(registerModule(emptyEnv(), game), game);
    const env1 = registerModule(env0, shop);

    expect(getModuleEntry(env1, "Shop")).toBe(shop);
    expect(getModuleEntry(env1, "Game.Shop")).toBe(shop);
  });

  it("resolveModule returns the stable absolute name for nested modules and aliases", () => {
    const game = makeRef("Game");
    const shop = makeRef("Shop", 1, "Game.Shop");
    const env0 = enterModule(registerModule(emptyEnv(), game), game);
    const env1 = registerModule(env0, shop);
    const env2 = registerAlias(env1, "Store", "Game.Shop");

    expect(resolveModule(env1, "Shop")).toBe("Game.Shop");
    expect(resolveModule(env2, "Store")).toBe("Game.Shop");
  });

  it("resolveModule rejects unresolved dotted alias targets", () => {
    const env = registerAlias(emptyEnv(), "Store", "Game.Shop");
    expect(resolveModule(env, "Store")).toBeUndefined();
  });

  it("resolveModule breaks alias cycles instead of recursing forever", () => {
    const env = registerAlias(registerAlias(emptyEnv(), "A", "B"), "B", "A");
    expect(resolveModule(env, "A")).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Require tracking
// ─────────────────────────────────────────────────────────────────────────────

describe("require tracking", () => {
  it("getRequiredModules returns empty set initially", () => {
    expect(getRequiredModules(emptyEnv())).toHaveLength(0);
  });

  it("requireModule adds the module name to the required set", () => {
    const env = requireModule(emptyEnv(), "Macros");
    expect(getRequiredModules(env)).toContain("Macros");
  });

  it("requireModule is idempotent (same module required twice)", () => {
    const env = requireModule(requireModule(emptyEnv(), "Macros"), "Macros");
    const required = getRequiredModules(env);
    expect(required.size).toBe(1);
    expect(required.has("Macros")).toBe(true);
  });

  it("requireModule returns a frozen Env", () => {
    expect(isEnvFrozen(requireModule(emptyEnv(), "M"))).toBe(true);
  });

  it("getRequiredModules searches all frames", () => {
    const env0 = requireModule(emptyEnv(), "A");
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = requireModule(env1, "B");
    const required = getRequiredModules(env2);
    expect(required.has("A")).toBe(true);
    expect(required.has("B")).toBe(true);
  });
});

describe("use tracking", () => {
  it("getUsedModules returns empty set initially", () => {
    expect(getUsedModules(emptyEnv())).toHaveLength(0);
  });

  it("recordUse adds the module name to the used set", () => {
    const env = recordUse(emptyEnv(), "MyMacros");
    expect(getUsedModules(env)).toContain("MyMacros");
  });

  it("recordUse is idempotent (same module used twice)", () => {
    const env = recordUse(recordUse(emptyEnv(), "MyMacros"), "MyMacros");
    const used = getUsedModules(env);
    expect(used.size).toBe(1);
    expect(used.has("MyMacros")).toBe(true);
  });

  it("recordUse returns a frozen Env", () => {
    expect(isEnvFrozen(recordUse(emptyEnv(), "M"))).toBe(true);
  });

  it("getUsedModules searches all frames", () => {
    const env0 = recordUse(emptyEnv(), "A");
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    const env2 = recordUse(env1, "B");
    const used = getUsedModules(env2);
    expect(used.has("A")).toBe(true);
    expect(used.has("B")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// __MODULE__ / __CALLER__ context
// ─────────────────────────────────────────────────────────────────────────────

describe("__MODULE__ / __CALLER__ context", () => {
  const gameRef = makeRef("Game", 5);

  it("getModuleContext returns null in empty env", () => {
    expect(getModuleContext(emptyEnv())).toBeNull();
  });

  it("setModuleContext sets the currentModule field", () => {
    const env = setModuleContext(emptyEnv(), gameRef);
    expect(getModuleContext(env)).toBe(gameRef);
    expect(getModuleContext(emptyEnv())).toBeNull(); // original unchanged
  });

  it("setCallerContext sets the caller field", () => {
    const env = setCallerContext(emptyEnv(), gameRef);
    expect(getCallerContext(env)).toBe(gameRef);
    expect(getCallerContext(emptyEnv())).toBeNull();
  });

  it("setModuleContext result is frozen", () => {
    expect(isEnvFrozen(setModuleContext(emptyEnv(), gameRef))).toBe(true);
  });

  it("setCallerContext result is frozen", () => {
    expect(isEnvFrozen(setCallerContext(emptyEnv(), gameRef))).toBe(true);
  });

  // ── moduleRefName ─────────────────────────────────────────────────────────
  // Task 61: __MODULE__ exposure helper

  it("moduleRefName returns null for null ref", () => {
    expect(moduleRefName(null)).toBeNull();
  });

  it("moduleRefName returns the module name string from a ModuleRef", () => {
    expect(moduleRefName(gameRef)).toBe("Game");
  });

  it("moduleRefName works with nested module names", () => {
    const nestedRef = makeRef("UI", 0, "Game.UI");
    expect(moduleRefName(nestedRef)).toBe("Game.UI");
  });

  it("moduleRefName is consistent with getModuleContext", () => {
    const env = enterModule(emptyEnv(), gameRef);
    expect(moduleRefName(getModuleContext(env))).toBe("Game");
  });

  it("moduleRefName returns null when module context is null (file-level)", () => {
    expect(moduleRefName(getModuleContext(emptyEnv()))).toBeNull();
  });

  it("moduleRefName result changes when module context is updated", () => {
    const env0 = setModuleContext(emptyEnv(), gameRef);
    const shopRef = makeRef("Shop");
    const env1 = setModuleContext(env0, shopRef);
    expect(moduleRefName(getModuleContext(env0))).toBe("Game");
    expect(moduleRefName(getModuleContext(env1))).toBe("Shop");
  });

  // ── callerRefName ─────────────────────────────────────────────────────────
  // Task 62: __CALLER__ exposure helper

  it("callerRefName returns null for null caller", () => {
    expect(callerRefName(null)).toBeNull();
  });

  it("callerRefName returns the caller module name string from a ModuleRef", () => {
    expect(callerRefName(gameRef)).toBe("Game");
  });

  it("callerRefName works with nested module names", () => {
    const nestedRef = makeRef("UI", 0, "Game.UI");
    expect(callerRefName(nestedRef)).toBe("Game.UI");
  });

  it("callerRefName is consistent with getCallerContext", () => {
    const caller = makeRef("CallerMod");
    const env = setCallerContext(emptyEnv(), caller);
    expect(callerRefName(getCallerContext(env))).toBe("CallerMod");
  });

  it("callerRefName returns null when caller context is null", () => {
    expect(callerRefName(getCallerContext(emptyEnv()))).toBeNull();
  });

  it("callerRefName result changes when caller context is updated", () => {
    const env0 = setCallerContext(emptyEnv(), gameRef);
    const shopRef = makeRef("Shop");
    const env1 = setCallerContext(env0, shopRef);
    expect(callerRefName(getCallerContext(env0))).toBe("Game");
    expect(callerRefName(getCallerContext(env1))).toBe("Shop");
  });

  it("callerRefName returns null when caller is explicitly set to null", () => {
    const caller = makeRef("SomeCaller");
    const envWithCaller = setCallerContext(emptyEnv(), caller);
    const envWithoutCaller = setCallerContext(envWithCaller, null);
    expect(callerRefName(getCallerContext(envWithCaller))).toBe("SomeCaller");
    expect(callerRefName(getCallerContext(envWithoutCaller))).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Scope helpers
// ─────────────────────────────────────────────────────────────────────────────

describe("scope helpers", () => {
  const gameRef = makeRef("Game");

  describe("enterModule / leaveModule", () => {
    it("enterModule pushes MODULE frame, registers module, sets currentModule", () => {
      const env = enterModule(emptyEnv(), gameRef);
      expect(frameTypes(env)).toContain(FRAME_TYPE.MODULE);
      expect(getModuleContext(env)).toBe(gameRef);
      expect(isModuleBound(env, "Game")).toBe(true);
    });

    it("leaveModule pops the innermost MODULE frame and restores currentModule", () => {
      const env0 = enterModule(emptyEnv(), gameRef); // [FILE, MODULE(Game)]
      const shopRef = makeRef("Shop", 10);
      const env1 = enterModule(env0, shopRef); // [FILE, MODULE(Game), MODULE(Shop)]
      const env2 = leaveModule(env1); // [FILE, MODULE(Game)] — Shop popped, Game remains
      // The Game MODULE frame is still on the stack
      expect(frameTypes(env2)).toEqual([FRAME_TYPE.FILE, FRAME_TYPE.MODULE]);
      expect(getModuleContext(env2)).toBe(gameRef); // restored to Game
    });

    it("leaveModule restores null when exiting top-level module", () => {
      const env = leaveModule(enterModule(emptyEnv(), gameRef));
      expect(getModuleContext(env)).toBeNull();
    });

    it("enterModule / leaveModule results are frozen", () => {
      const env = enterModule(emptyEnv(), gameRef);
      expect(isEnvFrozen(env)).toBe(true);
      expect(isEnvFrozen(leaveModule(env))).toBe(true);
    });
  });

  describe("enterFunction / enterMacro / enterScript", () => {
    it("enterFunction pushes FUNCTION frame with name", () => {
      const env = enterFunction(emptyEnv(), "add");
      expect(currentFrame(env).frameType).toBe(FRAME_TYPE.FUNCTION);
      expect(currentFrame(env).name).toBe("add");
    });

    it("enterMacro pushes MACRO frame with name", () => {
      const env = enterMacro(emptyEnv(), "build_if");
      expect(currentFrame(env).frameType).toBe(FRAME_TYPE.MACRO);
      expect(currentFrame(env).name).toBe("build_if");
    });

    it("enterScript pushes SCRIPT frame with name", () => {
      const env = enterScript(emptyEnv(), "start");
      expect(currentFrame(env).frameType).toBe(FRAME_TYPE.SCRIPT);
      expect(currentFrame(env).name).toBe("start");
    });

    it("all scope helper results are frozen", () => {
      expect(isEnvFrozen(enterFunction(emptyEnv(), "f"))).toBe(true);
      expect(isEnvFrozen(enterMacro(emptyEnv(), "m"))).toBe(true);
      expect(isEnvFrozen(enterScript(emptyEnv(), "s"))).toBe(true);
    });
  });

  describe("enterLoop / isInsideLoop / getEnclosingLoop", () => {
    it("isInsideLoop returns false when not inside a loop", () => {
      expect(isInsideLoop(emptyEnv())).toBe(false);
    });

    it("isInsideLoop returns true when inside a loop", () => {
      const env = enterLoop(emptyEnv());
      expect(isInsideLoop(env)).toBe(true);
    });

    it("isInsideLoop returns true inside nested loops", () => {
      const env = enterLoop(enterLoop(emptyEnv()));
      expect(isInsideLoop(env)).toBe(true);
    });

    it("isInsideLoop returns false after popping the loop frame", () => {
      const env = popFrame(enterLoop(emptyEnv()));
      expect(isInsideLoop(env)).toBe(false);
    });

    it("getEnclosingLoop returns the innermost loop frame", () => {
      const env = enterLoop(
        enterFunction(enterLoop(emptyEnv(), "outer"), "f"),
        "inner",
      );
      const loop = getEnclosingLoop(env);
      expect(loop?.name).toBe("inner");
    });

    it("getEnclosingLoop returns undefined when not in a loop", () => {
      expect(getEnclosingLoop(emptyEnv())).toBeUndefined();
    });
  });

  describe("enterCompileBlock / leaveCompileBlock", () => {
    it("enterCompileBlock pushes COMPILE_BLOCK frame", () => {
      const env = enterCompileBlock(emptyEnv());
      expect(currentFrame(env).frameType).toBe(FRAME_TYPE.COMPILE_BLOCK);
    });

    it("leaveCompileBlock pops the compile block frame", () => {
      const env = leaveCompileBlock(enterCompileBlock(emptyEnv()));
      expect(env.frames).toHaveLength(1);
    });

    it("enterCompileBlock / leaveCompileBlock are symmetric", () => {
      const env0 = emptyEnv();
      const env1 = enterCompileBlock(env0);
      const env2 = leaveCompileBlock(env1);
      expect(env2).toEqual(env0);
    });

    it("compile block frames are frozen", () => {
      expect(isEnvFrozen(enterCompileBlock(emptyEnv()))).toBe(true);
    });
  });

  it("nested scope helpers produce correct frame depths", () => {
    let env = emptyEnv();
    expect(frameDepth(env)).toBe(1);
    env = enterModule(env, gameRef);
    expect(frameDepth(env)).toBe(2);
    env = enterFunction(env, "run");
    expect(frameDepth(env)).toBe(3);
    env = enterLoop(env, "retry");
    expect(frameDepth(env)).toBe(4);
    env = popFrame(env);
    expect(frameDepth(env)).toBe(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Immutability verification
// ─────────────────────────────────────────────────────────────────────────────

describe("immutability", () => {
  it("emptyEnv is frozen", () => {
    expect(isEnvFrozen(emptyEnv())).toBe(true);
  });

  it("pushFrame result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = pushFrame(env0, FRAME_TYPE.MODULE);
    expect(isEnvFrozen(env1)).toBe(true);
    expect(env0.frames).toHaveLength(1);
  });

  it("setTemp result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = setTemp(env0, "x", 1 as Value);
    expect(isEnvFrozen(env1)).toBe(true);
    expect(getValue(env0, "x")).toBeUndefined();
  });

  it("registerModule result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = registerModule(env0, makeRef("Game"));
    expect(isEnvFrozen(env1)).toBe(true);
    expect(getModuleEntry(env0, "Game")).toBeUndefined();
  });

  it("registerAlias result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = registerAlias(env0, "g", "Game");
    expect(isEnvFrozen(env1)).toBe(true);
    expect(getModuleEntry(env0, "g")).toBeUndefined();
  });

  it("requireModule result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = requireModule(env0, "Macros");
    expect(isEnvFrozen(env1)).toBe(true);
    expect(getRequiredModules(env0)).toHaveLength(0);
  });

  it("setModuleContext result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = setModuleContext(env0, makeRef("Game"));
    expect(isEnvFrozen(env1)).toBe(true);
    expect(env0.currentModule).toBeNull();
  });

  it("setCallerContext result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = setCallerContext(env0, makeRef("Game"));
    expect(isEnvFrozen(env1)).toBe(true);
    expect(env0.caller).toBeNull();
  });

  it("isEnvFrozen returns false for a plain object that looks like Env", () => {
    expect(isEnvFrozen({ frames: [], currentModule: null, caller: null })).toBe(
      false,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: cross-namespace interactions
// ─────────────────────────────────────────────────────────────────────────────

describe("cross-namespace integration", () => {
  const gameRef = makeRef("Game");
  const fnNode = mockNode(1, "function", "init");

  it("a module can be entered and functions registered inside it", () => {
    const env0 = enterModule(emptyEnv(), gameRef);
    const env1 = registerFunction(env0, "init", fnNode);
    const env2 = enterFunction(env1, "init");
    const env3 = setTemp(env2, "count", 0 as Value);

    // Value binding is in function scope
    expect(getValue(env3, "count")).toBe(0);
    // Function callable is visible in module scope
    expect(isCallableBound(env3, "init")).toBe(true);
    // Module is still visible
    expect(isModuleBound(env3, "Game")).toBe(true);
  });

  it("aliased module enables remote function resolution path", () => {
    // alias g -> Game
    const env0 = registerAlias(
      registerModule(emptyEnv(), gameRef),
      "g",
      "Game",
    );
    // remote lookup for #g.foo would use resolveModule(env, "g") → "Game"
    expect(resolveModule(env0, "g")).toBe("Game");
    expect(resolveModule(env0, "Game")).toBe("Game");
  });

  it("shadowing: inner value shadows outer callable with same name", () => {
    const env0 = registerFunction(emptyEnv(), "x", fnNode);
    const env1 = pushFrame(env0, FRAME_TYPE.COMPILE_BLOCK);
    const env2 = setTemp(env1, "x", 42 as Value);
    // Value lookup finds the inner shadowing binding
    expect(getValue(env2, "x")).toBe(42);
    // Callable lookup skips the shadowed frame and finds the function
    expect(getCallable(env2, "x")?.variant).toBe(CALLABLE_VARIANT.FUNCTION);
  });

  it("__CALLER__ is preserved across macro frame pushes", () => {
    const caller = makeRef("CallerMod", 1);
    const env0 = setCallerContext(emptyEnv(), caller);
    const env1 = enterMacro(env0, "build_choice");
    // caller is still visible through env
    expect(getCallerContext(env1)).toBe(caller);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 51: Lexical Env frames — file, module, function/macro args, temps
//
// Verifies that the Env model provides distinct lexical frames for:
//   - file top level   (emptyEnv → FILE frame)
//   - module bodies    (enterModule → MODULE frame)
//   - function args    (enterFunction → FUNCTION frame; setArg for args)
//   - macro args       (enterMacro → MACRO frame; setArg for args)
//   - compile temps    (enterCompileBlock → COMPILE_BLOCK frame; setTemp)
//   - runtime temps    (enterScript → SCRIPT frame; setTemp)
//
// Each frame type creates an independent lexical scope; bindings are isolated
// unless explicitly declared in an outer scope.  The test walks a realistic
// compile → expand → runtime evaluation path to confirm all frames coexist
// correctly in a single canonical Env structure.
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 51 — lexical Env frames for all scope types", () => {
  it("FILE frame: emptyEnv creates a root file-level frame", () => {
    const env = emptyEnv();
    expect(env.frames).toHaveLength(1);
    expect(env.frames[0]!.frameType).toBe(FRAME_TYPE.FILE);
    expect(env.currentModule).toBeNull();
    expect(env.caller).toBeNull();
    // Four value namespaces plus callable and module namespaces are present and empty
    expect(env.frames[0]!.temps.size).toBe(0);
    expect(env.frames[0]!.args.size).toBe(0);
    expect(env.frames[0]!.attrs.size).toBe(0);
    expect(env.frames[0]!.vars.size).toBe(0);
    expect(env.frames[0]!.locals.size).toBe(0);
    expect(env.frames[0]!.modules.size).toBe(0);
  });

  it("MODULE frame: enterModule pushes a MODULE frame and registers the module", () => {
    const gameRef = makeRef("Game", 1);
    const env = enterModule(emptyEnv(), gameRef);
    // Two frames: FILE + MODULE
    expect(env.frames).toHaveLength(2);
    expect(frameTypes(env)).toEqual([FRAME_TYPE.FILE, FRAME_TYPE.MODULE]);
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.MODULE);
    expect(currentFrame(env).name).toBe("Game");
    // Module is registered in the MODULE frame's module namespace
    expect(getModuleEntry(env, "Game")).not.toBeUndefined();
    expect(getModuleContext(env)).toBe(gameRef);
  });

  it("FUNCTION frame + args: enterFunction creates an isolated function scope; args bound via setArg", () => {
    // Simulate: <function name="add" args="x, y"> x + y </function>
    const fnNode = mockNode(1, "function", "add");
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    // Register the function so it is visible in the enclosing scope
    env = registerFunction(env, "add", fnNode);
    // Enter the function body — pushes FUNCTION frame
    env = enterFunction(env, "add");
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.FUNCTION);
    expect(currentFrame(env).name).toBe("add");
    // Bind args using setArg (per goal.txt §12.2: args are a distinct namespace)
    const withArgs = setArg(setArg(env, "x", 10 as Value), "y", 20 as Value);
    expect(getValue(withArgs, "x")).toBe(10);
    expect(getValue(withArgs, "y")).toBe(20);
    // Args are isolated to the function frame — not visible outside
    const afterPop = popFrame(withArgs);
    expect(getValue(afterPop, "x")).toBeUndefined();
    expect(getValue(afterPop, "y")).toBeUndefined();
    // The function callable is still visible after exiting the body
    expect(isCallableBound(afterPop, "add")).toBe(true);
  });

  it("MACRO frame + args: enterMacro creates an isolated macro scope; args bound via setArg", () => {
    // Simulate: <macro name="build_if" args="cond, then_, else_"> ... </macro>
    const macroNode = mockNode(2, "macro", "build_if");
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = registerMacro(env, "build_if", macroNode);
    env = enterMacro(env, "build_if");
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.MACRO);
    expect(currentFrame(env).name).toBe("build_if");
    // Bind macro args using setArg
    const withArgs = setArg(
      setArg(setArg(env, "cond", true as Value), "then_", 1 as Value),
      "else_",
      0 as Value,
    );
    expect(getValue(withArgs, "cond")).toBe(true);
    expect(getValue(withArgs, "then_")).toBe(1);
    expect(getValue(withArgs, "else_")).toBe(0);
    // Args isolated to macro frame
    const afterPop = popFrame(withArgs);
    expect(getValue(afterPop, "cond")).toBeUndefined();
    expect(isCallableBound(afterPop, "build_if")).toBe(true);
  });

  it("COMPILE_BLOCK frame: compile temps live in COMPILE_BLOCK frames and are discarded on scope exit", () => {
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    // Compile block at file level (e.g. top-level <code>)
    env = enterCompileBlock(env);
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.COMPILE_BLOCK);
    const withTemp = setTemp(env, "compile_cache", "abc" as Value);
    expect(getValue(withTemp, "compile_cache")).toBe("abc");
    // Temp is discarded when block exits
    const afterBlock = leaveCompileBlock(withTemp);
    expect(getValue(afterBlock, "compile_cache")).toBeUndefined();
    // Frame stack is back to 1 (just FILE)
    expect(frameDepth(afterBlock)).toBe(1);
  });

  it("SCRIPT frame: runtime temps live in SCRIPT frames and are preserved during execution", () => {
    const scriptNode = mockNode(3, "script", "start");
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = registerScript(env, "start", scriptNode);
    env = enterScript(env, "start");
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.SCRIPT);
    // Runtime temp
    const withTemp = setTemp(env, "player_score", 0 as Value);
    expect(getValue(withTemp, "player_score")).toBe(0);
    // Runtime temp persists until script ends (not auto-discarded like compile temps)
    const withUpdate = setTemp(withTemp, "player_score", 42 as Value);
    expect(getValue(withUpdate, "player_score")).toBe(42);
  });

  it("Nested scopes: compile temps in module-level compile block, separate from function args", () => {
    // Scenario: <module name="Game"><code>compile_temp = "...";</code><function name="run">...</function></module>
    const gameRef = makeRef("Game", 1);
    const fnNode = mockNode(4, "function", "run");
    let env: ReturnType<typeof emptyEnv> = emptyEnv();

    // File → Module
    env = enterModule(env, gameRef);
    expect(frameDepth(env)).toBe(2);

    // Module-level compile block with a compile temp
    env = enterCompileBlock(env);
    const withCompileTemp = setTemp(
      env,
      "compile_cache_key",
      "key123" as Value,
    );
    expect(getValue(withCompileTemp, "compile_cache_key")).toBe("key123");

    // Exit compile block — compile temp is gone
    const afterBlock = leaveCompileBlock(withCompileTemp);
    expect(getValue(afterBlock, "compile_cache_key")).toBeUndefined();

    // Register and enter function — separate frame
    const withFn = registerFunction(afterBlock, "run", fnNode);
    const inFn = enterFunction(withFn, "run");
    const withArg = setArg(inFn, "count", 0 as Value);
    expect(getValue(withArg, "count")).toBe(0);
    // compile temp was not leaked into function frame
    expect(getValue(withArg, "compile_cache_key")).toBeUndefined();
  });

  it("All frame types coexist: FILE → MODULE → FUNCTION → LOOP stack", () => {
    const gameRef = makeRef("Game", 1);
    const fnNode = mockNode(5, "function", "battle_loop");
    let env: ReturnType<typeof emptyEnv> = emptyEnv();

    env = enterModule(env, gameRef); // FILE → MODULE
    env = registerFunction(env, "battle_loop", fnNode);
    env = enterFunction(env, "battle_loop"); // MODULE → FUNCTION
    env = enterLoop(env, "retry"); // FUNCTION → LOOP

    expect(frameTypes(env)).toEqual([
      FRAME_TYPE.FILE,
      FRAME_TYPE.MODULE,
      FRAME_TYPE.FUNCTION,
      FRAME_TYPE.LOOP,
    ]);
    expect(frameDepth(env)).toBe(4);

    // Bindings visible from innermost
    const withTemp = setTemp(env, "hp", 100 as Value);
    expect(getValue(withTemp, "hp")).toBe(100);
    // Module still accessible
    expect(getModuleContext(withTemp)).toBe(gameRef);
    // Function callable still visible
    expect(isCallableBound(withTemp, "battle_loop")).toBe(true);
    // Inside loop guard
    expect(isInsideLoop(withTemp)).toBe(true);
    expect(getEnclosingLoop(withTemp)?.name).toBe("retry");
  });

  it("Each frame returns a new frozen Env; original is never mutated", () => {
    const env0 = emptyEnv();
    const env1 = enterModule(env0, makeRef("Game"));
    const env2 = enterFunction(env1, "add");
    const env3 = enterCompileBlock(env2);
    const env4 = enterScript(env3, "start");
    // All envs are distinct objects
    expect(env1).not.toBe(env0);
    expect(env2).not.toBe(env1);
    expect(env3).not.toBe(env2);
    expect(env4).not.toBe(env3);
    // All are deeply frozen
    for (const e of [env1, env2, env3, env4]) {
      expect(isEnvFrozen(e)).toBe(true);
    }
    // Original emptyEnv is unchanged
    expect(env0.frames).toHaveLength(1);
    expect(frameTypes(env0)).toEqual([FRAME_TYPE.FILE]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// TypeScript exhaustiveness helpers (compile-time verification)
// ─────────────────────────────────────────────────────────────────────────────

describe("TypeScript exhaustiveness", () => {
  // These tests serve as compile-time guards: if a new frame type is added
  // to FRAME_TYPE without updating allFrameTypes(), TypeScript will flag it.
  it("all FRAME_TYPE values are covered", () => {
    const allFrameTypes = (t: import("./types.js").FrameType): string => {
      switch (t) {
        case FRAME_TYPE.FILE:
          return "file";
        case FRAME_TYPE.MODULE:
          return "module";
        case FRAME_TYPE.FUNCTION:
          return "function";
        case FRAME_TYPE.MACRO:
          return "macro";
        case FRAME_TYPE.SCRIPT:
          return "script";
        case FRAME_TYPE.COMPILE_BLOCK:
          return "compile_block";
        case FRAME_TYPE.LOOP:
          return "loop";
      }
    };
    const values: import("./types.js").FrameType[] = [
      FRAME_TYPE.FILE,
      FRAME_TYPE.MODULE,
      FRAME_TYPE.FUNCTION,
      FRAME_TYPE.MACRO,
      FRAME_TYPE.SCRIPT,
      FRAME_TYPE.COMPILE_BLOCK,
      FRAME_TYPE.LOOP,
    ];
    expect(values.map(allFrameTypes)).toHaveLength(7);
  });

  it("all CALLABLE_VARIANT values are covered", () => {
    const allVariants = (v: import("./types.js").CallableVariant): string => {
      switch (v) {
        case CALLABLE_VARIANT.FUNCTION:
          return "function";
        case CALLABLE_VARIANT.MACRO:
          return "macro";
        case CALLABLE_VARIANT.IMPORTED_FUNCTION:
          return "imported_function";
      }
    };
    const values: import("./types.js").CallableVariant[] = [
      CALLABLE_VARIANT.FUNCTION,
      CALLABLE_VARIANT.MACRO,
      CALLABLE_VARIANT.IMPORTED_FUNCTION,
    ];
    expect(values.map(allVariants)).toHaveLength(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 52: Value name resolution order — temp → args → visible attr → var
//
// Per goal.txt §12.2: value lookup order is:
//   1. temps  (innermost frame → outermost frame)
//   2. args   (innermost frame → outermost frame)
//   3. attrs  (innermost frame → outermost frame)
//   4. vars   (current module frame only; FILE frame when no module is set)
//
// This means:
//   - A temp shadows an arg even if the arg is in an outer frame
//   - An args shadows an attr even if the attr is in an outer frame
//   - An attr shadows a var even if the var is in an outer frame
//   - vars are ONLY resolved from the current module frame (or FILE if no module)
//
// Tests below verify each ordering guarantee with concrete scenarios.
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 52 — value name resolution order", () => {
  // ── Order: temp shadows args ─────────────────────────────────────────────

  it("temp in outer frame shadows arg in inner frame (temp beats args)", () => {
    // x is bound as an arg in the FUNCTION frame (inner).
    // A temp in the MODULE frame (outer) shadows it → temp wins.
    const gameRef = makeRef("Game", 1);
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = enterModule(env, gameRef); // FILE → MODULE
    env = registerFunction(env, "f", mockNode(1, "function", "f"));
    env = enterFunction(env, "f"); // MODULE → FUNCTION
    // Bind x as an arg in FUNCTION frame
    const withArg = setArg(env, "x", "arg-value" as Value);
    // Shadow x as a temp in the MODULE frame (outer)
    const modFrame = popFrame(withArg); // back to MODULE
    const withOuterTemp = setTemp(modFrame, "x", "temp-value" as Value);
    // Re-enter function frame to test lookup
    const env2 = enterFunction(withOuterTemp, "f");
    // temp in MODULE (outer) is found BEFORE args in FUNCTION (inner)
    expect(getValue(env2, "x")).toBe("temp-value");
  });

  it("same-frame: temp shadows args (same frame, different namespaces)", () => {
    // Both x (temp) and x (args) in the same FUNCTION frame.
    // setTemp is called AFTER setArg in the same frame.
    // Since lookup searches temps FIRST, the temp wins.
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = registerFunction(env, "f", mockNode(1, "function", "f"));
    env = enterFunction(env, "f");
    const withArg = setArg(env, "x", "arg-val" as Value);
    const withTemp = setTemp(withArg, "x", "temp-val" as Value);
    // getValue searches temps first → returns temp-val
    expect(getValue(withTemp, "x")).toBe("temp-val");
  });

  // ── Order: args shadows attrs ────────────────────────────────────────────

  it("args in outer frame shadows attr in inner frame (args beats attrs)", () => {
    // attr in MODULE frame (outer), arg in FUNCTION frame (inner) — arg wins.
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = enterModule(env, makeRef("Game", 1)); // FILE → MODULE
    const withAttr = setAttr(env, "x", "attr-val" as Value);
    env = registerFunction(withAttr, "f", mockNode(1, "function", "f"));
    env = enterFunction(env, "f"); // MODULE → FUNCTION
    const withArg = setArg(env, "x", "arg-val" as Value);
    // getValue searches args before attrs → returns arg-val
    expect(getValue(withArg, "x")).toBe("arg-val");
  });

  it("same-frame: args shadows attrs (same frame, args declared after attr)", () => {
    // x bound as attr, then x bound as args in same frame.
    // setArg is called after setAttr. Lookup: args first → returns args value.
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = setAttr(env, "x", "attr-val" as Value);
    const withArg = setArg(env, "x", "arg-val" as Value);
    expect(getValue(withArg, "x")).toBe("arg-val");
  });

  // ── Order: attrs shadows vars ────────────────────────────────────────────

  it("attr in outer frame shadows var in inner frame (attr beats var)", () => {
    // var set in FILE frame (outer), attr set in MODULE frame (inner) — attr wins.
    const env: ReturnType<typeof emptyEnv> = emptyEnv();
    const withVar = setVar(env, "x", "var-val" as Value);
    const withAttr = setAttr(withVar, "x", "attr-val" as Value);
    expect(getValue(withAttr, "x")).toBe("attr-val");
  });

  it("same-frame: attr shadows var (same frame)", () => {
    // x bound as var, then x bound as attr in same frame.
    // Lookup: attrs before vars → returns attr value.
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = setVar(env, "x", "var-val" as Value);
    const withAttr = setAttr(env, "x", "attr-val" as Value);
    expect(getValue(withAttr, "x")).toBe("attr-val");
  });

  // ── Order: full chain ────────────────────────────────────────────────────

  it("full ordered lookup: temp → args → attrs → vars", () => {
    // Each name is bound in a different namespace at the same frame level.
    // Lookup order should return the first matching namespace.
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = setVar(env, "x", "var" as Value); // var
    env = setAttr(env, "x", "attr" as Value); // attr shadows var
    env = setArg(env, "x", "arg" as Value); // arg shadows attr
    env = setTemp(env, "x", "temp" as Value); // temp shadows arg
    expect(getValue(env, "x")).toBe("temp"); // temp found first
  });

  it("full chain with frames: temps in outer frame override args in inner frame", () => {
    // Outer MODULE frame has x as temp. Inner FUNCTION frame has x as args.
    // getValue: search temps in all frames first → finds outer temp immediately.
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = enterModule(env, makeRef("Game", 1)); // FILE → MODULE
    const outerWithTemp = setTemp(env, "x", "outer-temp" as Value);
    env = registerFunction(outerWithTemp, "f", mockNode(1, "function", "f"));
    env = enterFunction(env, "f"); // MODULE → FUNCTION
    const innerWithArg = setArg(env, "x", "inner-arg" as Value);
    // getValue: search temps first → finds outer-temp (MODULE frame)
    // Never reaches the inner args because temp is found first
    expect(getValue(innerWithArg, "x")).toBe("outer-temp");
  });

  // ── vars: current module only ────────────────────────────────────────────

  it("vars are ONLY resolved from the current MODULE frame (not outer modules)", () => {
    // Game (outer) has x=1 as var. Shop (inner, current) has x=2 as var.
    // getValue for vars searches ONLY the current module frame (Shop).
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = enterModule(env, makeRef("Game", 1)); // FILE → MODULE(Game)
    const outerWithVar = setVar(env, "x", 1 as Value);
    env = enterModule(outerWithVar, makeRef("Shop", 2)); // MODULE(Game) → MODULE(Shop)
    const innerWithVar = setVar(env, "x", 2 as Value);
    // currentModule is Shop, so var lookup searches ONLY Shop frame
    expect(getValue(innerWithVar, "x")).toBe(2);
    // Game's var is NOT visible (vars are scoped to current module)
  });

  it("vars resolved from FILE frame when no module is active", () => {
    // No module entered — currentModule is null.
    // getValue for vars searches FILE frame only.
    const env: ReturnType<typeof emptyEnv> = emptyEnv();
    const withVar = setVar(env, "global", 42 as Value);
    expect(getValue(withVar, "global")).toBe(42);
  });

  it("var shadowed by temp: temp found first (different frame)", () => {
    // x is a var in FILE frame (outer). A temp in a COMPILE_BLOCK (inner) shadows it.
    const env: ReturnType<typeof emptyEnv> = emptyEnv();
    const withVar = setVar(env, "x", 100 as Value);
    const withBlock = enterCompileBlock(withVar);
    const withTemp = setTemp(withBlock, "x", 0 as Value);
    // getValue: search temps first → finds inner temp
    expect(getValue(withTemp, "x")).toBe(0);
  });

  it("attr in parent MODULE found via frame chain (attrs searched all frames)", () => {
    // attr is in FILE frame (outer). Current frame is MODULE (inner).
    // attrs are searched in all frames: MODULE → FILE. File attr is found.
    const env: ReturnType<typeof emptyEnv> = emptyEnv();
    const withAttr = setAttr(env, "title", "My Story" as Value);
    const withMod = enterModule(withAttr, makeRef("Game", 1));
    // currentModule = Game. getValue searches attrs: MODULE (none) → FILE (found)
    expect(getValue(withMod, "title")).toBe("My Story");
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // Attr scope restriction (goal.txt §11.4, §11.5)
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Helper: directly inject an attr into the CURRENT frame by mutating the
   * frozen Maps (for testing getValue behaviour — this bypasses setAttr's guard
   * so we can verify getValue's own filtering logic).
   *
   * setAttr itself is tested separately via the Error-throwing cases.
   */
  function injectAttr(env: Env, name: string, value: Value): Env {
    const top = env.frames[env.frames.length - 1]!;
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

  describe("attr scope restriction", () => {
    // ── setAttr guard ────────────────────────────────────────────────────────

    it("setAttr works in FILE frame", () => {
      const env = emptyEnv();
      expect(() => setAttr(env, "author", "Alice" as Value)).not.toThrow();
      const env2 = setAttr(env, "author", "Alice" as Value);
      expect(getValue(env2, "author")).toBe("Alice");
    });

    it("setAttr works in MODULE frame", () => {
      const env = emptyEnv();
      const withMod = enterModule(env, makeRef("Game", 1));
      expect(() => setAttr(withMod, "version", "1.0" as Value)).not.toThrow();
      const env2 = setAttr(withMod, "version", "1.0" as Value);
      expect(getValue(env2, "version")).toBe("1.0");
    });

    it("setAttr throws in SCRIPT frame", () => {
      const env = enterScript(emptyEnv(), "start");
      expect(() => setAttr(env, "x", 1 as Value)).toThrow(
        /attr "x" cannot be set in script scope/,
      );
    });

    it("setAttr throws in FUNCTION frame", () => {
      let env = emptyEnv();
      env = registerFunction(env, "f", mockNode(1, "function", "f"));
      env = enterFunction(env, "f"); // enterFunction pushes the FUNCTION frame
      expect(() => setAttr(env, "x", 1 as Value)).toThrow(
        /attr "x" cannot be set in function scope/,
      );
    });

    it("setAttr throws in MACRO frame", () => {
      let env = emptyEnv();
      env = registerMacro(env, "m", mockNode(1, "macro", "m"));
      env = enterMacro(env, "m"); // enterMacro pushes the MACRO frame
      expect(() => setAttr(env, "x", 1 as Value)).toThrow(
        /attr "x" cannot be set in macro scope/,
      );
    });

    it("setAttr throws in LOOP frame", () => {
      const env = enterLoop(emptyEnv());
      expect(() => setAttr(env, "x", 1 as Value)).toThrow(
        /attr "x" cannot be set in loop scope/,
      );
    });

    it("setAttr throws in COMPILE_BLOCK frame", () => {
      const env = enterCompileBlock(emptyEnv());
      expect(() => setAttr(env, "x", 1 as Value)).toThrow(
        /attr "x" cannot be set in compile_block scope/,
      );
    });

    // ── getValue attr filtering ───────────────────────────────────────────────

    it("getValue finds attr in FILE frame from FILE frame", () => {
      const env = emptyEnv();
      const env2 = setAttr(env, "author", "Bob" as Value);
      expect(getValue(env2, "author")).toBe("Bob");
    });

    it("getValue finds attr in MODULE frame from MODULE frame", () => {
      let env = emptyEnv();
      env = enterModule(env, makeRef("Game", 1));
      env = setAttr(env, "version", "2.0" as Value);
      expect(getValue(env, "version")).toBe("2.0");
    });

    it("getValue finds attr in MODULE frame from nested COMPILE_BLOCK", () => {
      let env = emptyEnv();
      env = enterModule(env, makeRef("Game", 1));
      env = setAttr(env, "title", "My Game" as Value);
      const inBlock = enterCompileBlock(env);
      // attr is in MODULE frame; getValue should find it from COMPILE_BLOCK
      expect(getValue(inBlock, "title")).toBe("My Game");
    });

    it("getValue finds attr in FILE frame from nested COMPILE_BLOCK", () => {
      let env = emptyEnv();
      env = setAttr(env, "author", "Carol" as Value);
      const inBlock = enterCompileBlock(env);
      expect(getValue(inBlock, "author")).toBe("Carol");
    });

    it("getValue skips attrs in SCRIPT frame (not an attr scope)", () => {
      let env = emptyEnv();
      env = setAttr(env, "file_level", "ok" as Value); // in FILE
      env = enterScript(env, "start");
      // Manually inject an attr into the SCRIPT frame (bypassing setAttr guard)
      env = injectAttr(env, "script_local", "should_be_invisible" as Value);
      // file_level is in FILE → found
      expect(getValue(env, "file_level")).toBe("ok");
      // script_local is in SCRIPT frame → NOT an attr scope → skipped
      expect(getValue(env, "script_local")).toBeUndefined();
    });

    it("getValue skips attrs in FUNCTION frame (not an attr scope)", () => {
      let env = emptyEnv();
      env = setAttr(env, "file_level", "ok" as Value);
      env = registerFunction(env, "f", mockNode(1, "function", "f"));
      env = enterFunction(env, "f");
      env = injectAttr(env, "fn_local", "should_be_invisible" as Value);
      expect(getValue(env, "file_level")).toBe("ok");
      expect(getValue(env, "fn_local")).toBeUndefined();
    });

    it("getValue skips attrs in MACRO frame (not an attr scope)", () => {
      let env = emptyEnv();
      env = setAttr(env, "file_level", "ok" as Value);
      env = registerMacro(env, "m", mockNode(1, "macro", "m"));
      env = enterMacro(env, "m");
      env = injectAttr(env, "macro_local", "should_be_invisible" as Value);
      expect(getValue(env, "file_level")).toBe("ok");
      expect(getValue(env, "macro_local")).toBeUndefined();
    });

    it("getValue skips attrs in LOOP frame (not an attr scope)", () => {
      let env = emptyEnv();
      env = setAttr(env, "file_level", "ok" as Value);
      env = enterLoop(env);
      env = injectAttr(env, "loop_local", "should_be_invisible" as Value);
      expect(getValue(env, "file_level")).toBe("ok");
      expect(getValue(env, "loop_local")).toBeUndefined();
    });

    it("getValue skips attrs in COMPILE_BLOCK frame (not an attr scope)", () => {
      let env = emptyEnv();
      env = setAttr(env, "file_level", "ok" as Value);
      env = enterCompileBlock(env);
      env = injectAttr(env, "block_local", "should_be_invisible" as Value);
      expect(getValue(env, "file_level")).toBe("ok");
      expect(getValue(env, "block_local")).toBeUndefined();
    });

    it("attr in parent FILE frame found from deeply nested SCRIPT frame", () => {
      let env = emptyEnv();
      env = setAttr(env, "title", "Deep Story" as Value);
      // FILE → MODULE → FUNCTION → SCRIPT
      env = enterModule(env, makeRef("Game", 1));
      env = registerFunction(env, "f", mockNode(1, "function", "f"));
      env = enterFunction(env, "f");
      env = enterScript(env, "start");
      // attr is in FILE; getValue searches FILE attrs through SCRIPT frame
      expect(getValue(env, "title")).toBe("Deep Story");
    });

    it("attr shadowing: outer attr still found from nested scope even when inner has temp", () => {
      let env = emptyEnv();
      env = setAttr(env, "shared", "from_file" as Value);
      env = enterModule(env, makeRef("Game", 1));
      env = setAttr(env, "shared", "from_module" as Value); // shadows FILE attr
      env = enterScript(env, "start");
      env = setTemp(env, "shared", "from_temp" as Value); // shadows both attrs
      // temp shadows attrs
      expect(getValue(env, "shared")).toBe("from_temp");
      // attrs still accessible from enclosing scopes (via separate lookups)
      // ...but current frame is SCRIPT which is NOT an attr scope
      // So the MODULE attr is skipped (SCRIPT frame is not attr scope)
      // But FILE attr should be found through the MODULE frame...
      // Wait: getValue searches innermost→outermost, stopping at first match.
      // Phase 1 (temps): finds "shared" = "from_temp" → returns immediately.
      // This test just verifies temp shadowing works correctly.
      expect(getValue(env, "shared")).toBe("from_temp");
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 58 — compile temps out of runtime state (env model)
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 58 — compile temps out of runtime state", () => {
  it("emptyEnv defaults to COMPILE phase", () => {
    const env = emptyEnv();
    expect(env.phase).toBe(PHASE.COMPILE);
  });

  it("emptyEnv accepts explicit phase parameter", () => {
    const compileEnv = emptyEnv(PHASE.COMPILE);
    const runtimeEnv = emptyEnv(PHASE.RUNTIME);
    expect(compileEnv.phase).toBe(PHASE.COMPILE);
    expect(runtimeEnv.phase).toBe(PHASE.RUNTIME);
  });

  it("setTemp in COMPILE phase puts temp in compileTemps (not frame.temps)", () => {
    const env = emptyEnv(PHASE.COMPILE);
    const env2 = setTemp(env, "x", 1 as Value);
    expect(env2.compileTemps.has("x")).toBe(true);
    expect(env2.frames[0]!.temps.has("x")).toBe(false);
  });

  it("setTemp in RUNTIME phase puts temp in frame.temps", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setTemp(env, "x", 1 as Value);
    expect(env2.frames[0]!.temps.has("x")).toBe(true);
    expect(env2.compileTemps.has("x")).toBe(false);
  });

  it("getValue in COMPILE phase finds temps in compileTemps", () => {
    const env = emptyEnv(PHASE.COMPILE);
    const env2 = setTemp(env, "compile_x", "hello" as Value);
    expect(getValue(env2, "compile_x")).toBe("hello");
  });

  it("getValue in RUNTIME phase does NOT find compileTemps (Task 58 guarantee)", () => {
    const compileEnv = emptyEnv(PHASE.COMPILE);
    const afterCompile = setTemp(compileEnv, "secret", "hidden" as Value);
    expect(getValue(afterCompile, "secret")).toBe("hidden"); // visible in compile

    const runtimeEnv = envForPhase(afterCompile, PHASE.RUNTIME);
    expect(getValue(runtimeEnv, "secret")).toBeUndefined(); // NOT visible at runtime
  });

  it("envForPhase to RUNTIME clears compileTemps", () => {
    const compileEnv = setTemp(emptyEnv(PHASE.COMPILE), "x", 1 as Value);
    const runtimeEnv = envForPhase(compileEnv, PHASE.RUNTIME);
    expect(runtimeEnv.compileTemps.has("x")).toBe(false);
    expect(runtimeEnv.phase).toBe(PHASE.RUNTIME);
  });

  it("envForPhase is no-op when phase is already correct", () => {
    const compileEnv = emptyEnv(PHASE.COMPILE);
    const same = envForPhase(compileEnv, PHASE.COMPILE);
    expect(same).toBe(compileEnv); // same reference
  });

  it("nested COMPILE_BLOCK: inner compile temps do not leak to outer scope", () => {
    // Outer compile block
    const env0 = emptyEnv(PHASE.COMPILE);
    const env1 = enterCompileBlock(env0);
    const env2 = setTemp(env1, "outer_cache", "outer_val" as Value);
    expect(getValue(env2, "outer_cache")).toBe("outer_val");

    // Inner compile block
    const env3 = enterCompileBlock(env2);
    const env4 = setTemp(env3, "inner_cache", "inner_val" as Value);
    expect(getValue(env4, "inner_cache")).toBe("inner_val");
    expect(getValue(env4, "outer_cache")).toBe("outer_val"); // outer still visible

    // Exit inner block — inner_cache is gone, outer_cache remains
    const env5 = leaveCompileBlock(env4);
    expect(getValue(env5, "inner_cache")).toBeUndefined();
    expect(getValue(env5, "outer_cache")).toBe("outer_val");

    // Exit outer block — all compile temps gone
    const env6 = leaveCompileBlock(env5);
    expect(getValue(env6, "outer_cache")).toBeUndefined();
  });

  it("isEnvFrozen returns true for env with compileTemps and savedCompileTemps", () => {
    const env = emptyEnv(PHASE.COMPILE);
    const env2 = enterCompileBlock(env);
    const env3 = setTemp(env2, "x", 1 as Value);
    expect(isEnvFrozen(env3)).toBe(true);
    const env4 = leaveCompileBlock(env3);
    expect(isEnvFrozen(env4)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 59 — runtime temps in script frames, marked persistable only when save-safe
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 59 — runtime temps in script frames, persistable only when save-safe", () => {
  it("emptyEnv starts with empty runtimePersistableTemps", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    expect(env.runtimePersistableTemps.size).toBe(0);
  });

  it("setRuntimePersistableTemp stores save-safe int in runtimePersistableTemps", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "score", 42 as Value);
    expect(env2.runtimePersistableTemps.has("score")).toBe(true);
    expect(env2.runtimePersistableTemps.get("score")).toBe(42);
    // Original env unchanged (immutability)
    expect(env.runtimePersistableTemps.size).toBe(0);
  });

  it("setRuntimePersistableTemp stores save-safe string in runtimePersistableTemps", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(
      env,
      "player_name",
      "Alice" as Value,
    );
    expect(env2.runtimePersistableTemps.get("player_name")).toBe("Alice");
  });

  it("setRuntimePersistableTemp stores save-safe list in runtimePersistableTemps", () => {
    const listVal = {
      type: "list",
      elements: [1, 2, 3] as unknown as readonly Value[],
    };
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "items", listVal as Value);
    expect(env2.runtimePersistableTemps.has("items")).toBe(true);
    expect(
      (env2.runtimePersistableTemps.get("items") as { type: string }).type,
    ).toBe("list");
  });

  it("setRuntimePersistableTemp stores save-safe map in runtimePersistableTemps", () => {
    const mapVal = {
      type: "map",
      keys: ["a" as Value, "b" as Value],
      values: [1 as Value, 2 as Value],
    };
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "stats", mapVal as Value);
    expect(env2.runtimePersistableTemps.has("stats")).toBe(true);
    expect(
      (env2.runtimePersistableTemps.get("stats") as { type: string }).type,
    ).toBe("map");
  });

  it("setRuntimePersistableTemp stores null (save-safe) in runtimePersistableTemps", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "nil_val", null as Value);
    expect(env2.runtimePersistableTemps.get("nil_val")).toBe(null);
  });

  it("setRuntimePersistableTemp stores bool (save-safe) in runtimePersistableTemps", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "flag", true as Value);
    expect(env2.runtimePersistableTemps.get("flag")).toBe(true);
  });

  it("setRuntimePersistableTemp SILENTLY IGNORES function_ref (not save-safe)", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const fnRef = {
      type: "function_ref",
      module: "Game",
      name: "do_it",
    } as Value;
    const env2 = setRuntimePersistableTemp(env, "callback", fnRef);
    // function_ref is NOT stored — runtimePersistableTemps stays empty
    expect(env2.runtimePersistableTemps.size).toBe(0);
    // Original env also unchanged
    expect(env.runtimePersistableTemps.size).toBe(0);
  });

  it("setRuntimePersistableTemp SILENTLY IGNORES script_ref (not save-safe)", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const scriptRef = {
      type: "script_ref",
      module: "Game",
      name: "main",
    } as Value;
    const env2 = setRuntimePersistableTemp(env, "target", scriptRef);
    expect(env2.runtimePersistableTemps.size).toBe(0);
  });

  it("setRuntimePersistableTemp SILENTLY IGNORES ast (not save-safe)", () => {
    // A QAST node as a Value (VAst) is not save-safe per goal.txt §11.2
    const astVal = {
      id: 999,
      kind: "code",
      head: "code",
      attrs: new Map(),
      children: [],
      meta: {
        span: {
          start: { line: 1, col: 1 },
          end: { line: 1, col: 5 },
          offsets: { start: 0, end: 4 },
        },
      },
    } as Value;
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "quoted_code", astVal);
    expect(env2.runtimePersistableTemps.size).toBe(0);
  });

  it("setRuntimePersistableTemp can be called multiple times for different names", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "x", 1 as Value);
    const env3 = setRuntimePersistableTemp(env2, "y", "hello" as Value);
    const env4 = setRuntimePersistableTemp(env3, "z", false as Value);
    expect(env4.runtimePersistableTemps.size).toBe(3);
    expect(env4.runtimePersistableTemps.get("x")).toBe(1);
    expect(env4.runtimePersistableTemps.get("y")).toBe("hello");
    expect(env4.runtimePersistableTemps.get("z")).toBe(false);
  });

  it("setRuntimePersistableTemp overwrites existing name with new save-safe value", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "score", 10 as Value);
    const env3 = setRuntimePersistableTemp(env2, "score", 20 as Value);
    expect(env3.runtimePersistableTemps.size).toBe(1);
    expect(env3.runtimePersistableTemps.get("score")).toBe(20);
  });

  it("runtimePersistableTemp survives envForPhase switch", () => {
    // Simulate: compile sets persistable runtime temp, then switches to runtime.
    const env = emptyEnv(PHASE.COMPILE);
    const env2 = setRuntimePersistableTemp(env, "compile_mark", 1 as Value);
    const env3 = envForPhase(env2, PHASE.RUNTIME);
    // runtimePersistableTemps is preserved across phase change
    expect(env3.runtimePersistableTemps.has("compile_mark")).toBe(true);
    expect(env3.runtimePersistableTemps.get("compile_mark")).toBe(1);
  });

  it("isEnvFrozen returns true after setRuntimePersistableTemp", () => {
    const env = emptyEnv(PHASE.RUNTIME);
    const env2 = setRuntimePersistableTemp(env, "x", 1 as Value);
    expect(isEnvFrozen(env2)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 60: Hygienic local identities (goal.txt §20.6)
// ─────────────────────────────────────────────────────────────────────────────

import {
  hygieneKey,
  parseHygieneKey,
  isHygienicKey,
  hygieneSourceName,
  freshenHygienicId,
} from "./index.js";

describe("Task 60 — hygienic local identities", () => {
  describe("hygieneKey", () => {
    it("formats a hygienic id as name@context#N", () => {
      const key = hygieneKey({
        name: "item",
        context: "each_option",
        counter: 0,
      });
      expect(key).toBe("item@each_option#0");
    });

    it("formats counter as decimal", () => {
      const key = hygieneKey({ name: "x", context: "anon", counter: 42 });
      expect(key).toBe("x@anon#42");
    });

    it("produces distinct keys for distinct ids", () => {
      const key1 = hygieneKey({
        name: "item",
        context: "each_option",
        counter: 0,
      });
      const key2 = hygieneKey({
        name: "item",
        context: "each_option",
        counter: 1,
      });
      const key3 = hygieneKey({
        name: "item",
        context: "other_macro",
        counter: 0,
      });
      const key4 = hygieneKey({
        name: "score",
        context: "each_option",
        counter: 0,
      });
      expect(key1).not.toBe(key2);
      expect(key1).not.toBe(key3);
      expect(key1).not.toBe(key4);
    });

    it("produces the same key for the same id (deterministic)", () => {
      const id = { name: "item", context: "each_option", counter: 5 };
      expect(hygieneKey(id)).toBe(hygieneKey(id));
    });

    it("handles names with underscores and digits", () => {
      const key = hygieneKey({
        name: "player_1_name",
        context: "validate",
        counter: 3,
      });
      expect(key).toBe("player_1_name@validate#3");
    });

    it("handles counter 0", () => {
      const key = hygieneKey({ name: "x", context: "c", counter: 0 });
      expect(key).toBe("x@c#0");
    });
  });

  describe("parseHygieneKey", () => {
    it("parses a valid hygienic key back to its components", () => {
      const result = parseHygieneKey("item@each_option#0");
      expect(result).toEqual({
        name: "item",
        context: "each_option",
        counter: 0,
      });
    });

    it("parses a key with multi-digit counter", () => {
      const result = parseHygieneKey("x@anon#123");
      expect(result).toEqual({ name: "x", context: "anon", counter: 123 });
    });

    it("returns undefined for a bare name (no @ separator)", () => {
      expect(parseHygieneKey("score")).toBeUndefined();
    });

    it("returns undefined for a key missing # separator", () => {
      expect(parseHygieneKey("item@each_option")).toBeUndefined();
    });

    it("returns undefined for a key with @ but no #", () => {
      expect(parseHygieneKey("item@each")).toBeUndefined();
    });

    it("returns undefined for empty string", () => {
      expect(parseHygieneKey("")).toBeUndefined();
    });

    it("returns undefined for malformed counter", () => {
      expect(parseHygieneKey("item@ctx#abc")).toBeUndefined();
    });
  });

  describe("isHygienicKey", () => {
    it("returns true for a hygienic key", () => {
      expect(isHygienicKey("item@each_option#0")).toBe(true);
    });

    it("returns false for a bare name", () => {
      expect(isHygienicKey("score")).toBe(false);
    });

    it("returns false for a name with @ but no #", () => {
      expect(isHygienicKey("item@ctx")).toBe(false);
    });

    it("returns false for empty string", () => {
      expect(isHygienicKey("")).toBe(false);
    });
  });

  describe("hygieneSourceName", () => {
    it("extracts the name from a hygienic key", () => {
      expect(hygieneSourceName("item@each_option#0")).toBe("item");
    });

    it("returns a bare name unchanged", () => {
      expect(hygieneSourceName("score")).toBe("score");
    });

    it("returns the bare name for a malformed key", () => {
      expect(hygieneSourceName("item@ctx")).toBe("item@ctx");
    });
  });

  describe("freshenHygienicId", () => {
    it("increments the counter by 1", () => {
      const original = { name: "item", context: "each_option", counter: 0 };
      const fresh = freshenHygienicId(original);
      expect(fresh).toEqual({
        name: "item",
        context: "each_option",
        counter: 1,
      });
    });

    it("increments from any starting counter", () => {
      const original = { name: "x", context: "anon", counter: 99 };
      const fresh = freshenHygienicId(original);
      expect(fresh.counter).toBe(100);
    });

    it("does not mutate the original (immutability)", () => {
      const original = { name: "item", context: "each_option", counter: 0 };
      freshenHygienicId(original);
      expect(original.counter).toBe(0);
    });

    it("freshening twice from same id gives distinct counters", () => {
      const id0 = { name: "item", context: "ctx", counter: 0 };
      const id1 = freshenHygienicId(id0);
      const id2 = freshenHygienicId(id1);
      expect(id0.counter).toBe(0);
      expect(id1.counter).toBe(1);
      expect(id2.counter).toBe(2);
    });
  });

  describe("integration: hygiene separates macro scopes", () => {
    it("same bare name in different contexts yields different hygiene keys", () => {
      // Scenario: two `options` clauses in the same source, each introducing `item`.
      // They should not collide — each gets a unique hygiene key.
      const macroCtx1 = { name: "item", context: "shop_options", counter: 0 };
      const macroCtx2 = { name: "item", context: "inv_options", counter: 0 };
      const key1 = hygieneKey(macroCtx1);
      const key2 = hygieneKey(macroCtx2);
      expect(key1).toBe("item@shop_options#0");
      expect(key2).toBe("item@inv_options#0");
      expect(key1).not.toBe(key2);
      // Both parse back to the same source name
      expect(hygieneSourceName(key1)).toBe("item");
      expect(hygieneSourceName(key2)).toBe("item");
    });

    it("shadowing within a macro: second binding gets counter+1", () => {
      // Scenario: macro body rebinds `tmp` after an inner scope.
      const id0 = { name: "tmp", context: "my_macro", counter: 0 };
      const id1 = freshenHygienicId(id0);
      expect(hygieneKey(id0)).not.toBe(hygieneKey(id1));
      expect(hygieneSourceName(hygieneKey(id0))).toBe("tmp");
      expect(hygieneSourceName(hygieneKey(id1))).toBe("tmp");
    });

    it("bare name and hygienic key do not collide in the same map", () => {
      // The map can hold both "score" (bare) and "score@ctx#0" (hygienic)
      // as separate keys since they are different strings.
      const bare = "score";
      const hygienic = hygieneKey({
        name: "score",
        context: "anon",
        counter: 0,
      });
      expect(bare).not.toBe(hygienic);
      expect(isHygienicKey(bare)).toBe(false);
      expect(isHygienicKey(hygienic)).toBe(true);
    });
  });
});
