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
 *   - Module namespace: register/get module, alias, resolveModule
 *   - Require tracking
 *   - __MODULE__ / __CALLER__ context helpers
 *   - Scope helpers: enterModule, leaveModule, enterFunction, etc.
 *   - Break/continue guard (isInsideLoop, getEnclosingLoop)
 *   - Frame introspection (frameTypes, frameDepth)
 *   - Binding existence checks
 *   - Immutability verification on all operations
 *   - Error cases (pop root frame)
 */

import { describe, expect, it } from "vitest";
import {
  CALLABLE_VARIANT,
  emptyEnv,
  FRAME_TYPE,
  getValue,
  isModuleBound,
  isCallableBound,
  isValueBound,
  pushFrame,
  popFrame,
  currentFrame,
  setValue,
  hasValue,
  getCallable,
  registerFunction,
  registerMacro,
  registerImportedFunction,
  getModuleEntry,
  registerModule,
  registerAlias,
  resolveModule,
  requireModule,
  getRequiredModules,
  getModuleContext,
  getCallerContext,
  setModuleContext,
  setCallerContext,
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
} from "./index.js";
import type { ModuleRef } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal mock QAST node satisfying the QAst interface for test use. */
function mockNode(
  id: number,
  kind: string,
  name: string,
): {
  id: number;
  kind: string;
  head: string;
  attrs: ReadonlyMap<string, unknown>;
  children: readonly unknown[];
  meta: unknown;
} {
  return Object.freeze({
    id,
    kind,
    head: kind,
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
  });
}

/** Minimal ModuleRef for test use. */
function makeRef(name: string, id = 0): ModuleRef {
  return Object.freeze({
    node: mockNode(id, "module", name),
    name,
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

  it("all three namespaces are empty", () => {
    const env = emptyEnv();
    const frame = env.frames[0]!;
    expect(frame.values).toHaveLength(0);
    expect(frame.callables).toHaveLength(0);
    expect(frame.modules).toHaveLength(0);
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
// Value namespace
// ─────────────────────────────────────────────────────────────────────────────

describe("value namespace", () => {
  it("getValue returns undefined for unbound names", () => {
    expect(getValue(emptyEnv(), "x")).toBeUndefined();
  });

  it("setValue creates a binding in the current frame", () => {
    const env0 = emptyEnv();
    const env1 = setValue(
      env0,
      "x",
      42 as unknown as import("./types.js").Value,
    );
    expect(getValue(env1, "x")).toBe(42);
    // env0 is unchanged
    expect(getValue(env0, "x")).toBeUndefined();
  });

  it("setValue shadows bindings in outer frames", () => {
    const env0 = setValue(emptyEnv(), "x", 1 as import("./types.js").Value);
    const env1 = pushFrame(env0, FRAME_TYPE.COMPILE_BLOCK);
    const env2 = setValue(env1, "x", 2 as import("./types.js").Value);
    expect(getValue(env2, "x")).toBe(2);
    // outer frame is unchanged
    expect(getValue(env0, "x")).toBe(1);
  });

  it("getValue searches from innermost frame outward", () => {
    const env0 = setValue(emptyEnv(), "x", 1 as import("./types.js").Value);
    const env1 = pushFrame(env0, FRAME_TYPE.COMPILE_BLOCK);
    const env2 = setValue(env1, "y", 2 as import("./types.js").Value);
    expect(getValue(env2, "x")).toBe(1); // found in outer frame
    expect(getValue(env2, "y")).toBe(2); // found in inner frame
    expect(getValue(env2, "z")).toBeUndefined(); // not found
  });

  it("hasValue returns true for bound names", () => {
    const env = setValue(emptyEnv(), "x", null as import("./types.js").Value);
    expect(hasValue(env, "x")).toBe(true);
    expect(hasValue(env, "y")).toBe(false);
  });

  it("setValue returns a frozen Env", () => {
    expect(
      isEnvFrozen(
        setValue(emptyEnv(), "x", null as import("./types.js").Value),
      ),
    ).toBe(true);
  });

  it("isValueBound returns true for bound values", () => {
    const env = setValue(
      emptyEnv(),
      "score",
      100 as import("./types.js").Value,
    );
    expect(isValueBound(env, "score")).toBe(true);
    expect(isValueBound(env, "missing")).toBe(false);
  });

  it("setValue can bind null and other Value primitives", () => {
    const env = emptyEnv();
    const e1 = setValue(env, "n", null);
    const e2 = setValue(e1, "b", true);
    const e3 = setValue(e2, "s", "hello");
    expect(getValue(e3, "n")).toBeNull();
    expect(getValue(e3, "b")).toBe(true);
    expect(getValue(e3, "s")).toBe("hello");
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

  it("setValue result is frozen and does not mutate original", () => {
    const env0 = emptyEnv();
    const env1 = setValue(env0, "x", 1 as import("./types.js").Value);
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
    const env3 = setValue(env2, "count", 0 as import("./types.js").Value);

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
    const env2 = setValue(env1, "x", 42 as import("./types.js").Value);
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
//   - function args    (enterFunction → FUNCTION frame; setValue for args)
//   - macro args       (enterMacro → MACRO frame; setValue for args)
//   - compile temps    (enterCompileBlock → COMPILE_BLOCK frame; setValue)
//   - runtime temps    (enterScript → SCRIPT frame; setValue)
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
    // Three namespaces are present and empty
    expect(env.frames[0]!.values.size).toBe(0);
    expect(env.frames[0]!.callables.size).toBe(0);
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

  it("FUNCTION frame + args: enterFunction creates an isolated function scope; args bound via setValue", () => {
    // Simulate: <function name="add" args="x, y"> x + y </function>
    const fnNode = mockNode(1, "function", "add");
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    // Register the function so it is visible in the enclosing scope
    env = registerFunction(env, "add", fnNode);
    // Enter the function body — pushes FUNCTION frame
    env = enterFunction(env, "add");
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.FUNCTION);
    expect(currentFrame(env).name).toBe("add");
    // Bind args (per §8.3: function body is a CodeChunk; args are declared via setValue)
    const withArgs = setValue(
      setValue(env, "x", 10 as import("./types.js").Value),
      "y",
      20 as import("./types.js").Value,
    );
    expect(getValue(withArgs, "x")).toBe(10);
    expect(getValue(withArgs, "y")).toBe(20);
    // Args are isolated to the function frame — not visible outside
    const afterPop = popFrame(withArgs);
    expect(getValue(afterPop, "x")).toBeUndefined();
    expect(getValue(afterPop, "y")).toBeUndefined();
    // The function callable is still visible after exiting the body
    expect(isCallableBound(afterPop, "add")).toBe(true);
  });

  it("MACRO frame + args: enterMacro creates an isolated macro scope; args bound via setValue", () => {
    // Simulate: <macro name="build_if" args="cond, then_, else_"> ... </macro>
    const macroNode = mockNode(2, "macro", "build_if");
    let env: ReturnType<typeof emptyEnv> = emptyEnv();
    env = registerMacro(env, "build_if", macroNode);
    env = enterMacro(env, "build_if");
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.MACRO);
    expect(currentFrame(env).name).toBe("build_if");
    // Bind macro args
    const withArgs = setValue(
      setValue(
        setValue(env, "cond", true as import("./types.js").Value),
        "then_",
        1 as import("./types.js").Value,
      ),
      "else_",
      0 as import("./types.js").Value,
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
    const withTemp = setValue(
      env,
      "compile_cache",
      "abc" as import("./types.js").Value,
    );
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
    env = registerFunction(env, "start", scriptNode); // script registered as callable
    env = enterScript(env, "start");
    expect(currentFrame(env).frameType).toBe(FRAME_TYPE.SCRIPT);
    // Runtime temp
    const withTemp = setValue(
      env,
      "player_score",
      0 as import("./types.js").Value,
    );
    expect(getValue(withTemp, "player_score")).toBe(0);
    // Runtime temp persists until script ends (not auto-discarded like compile temps)
    const withUpdate = setValue(
      withTemp,
      "player_score",
      42 as import("./types.js").Value,
    );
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
    const withCompileTemp = setValue(
      env,
      "compile_cache_key",
      "key123" as import("./types.js").Value,
    );
    expect(getValue(withCompileTemp, "compile_cache_key")).toBe("key123");

    // Exit compile block — compile temp is gone
    const afterBlock = leaveCompileBlock(withCompileTemp);
    expect(getValue(afterBlock, "compile_cache_key")).toBeUndefined();

    // Register and enter function — separate frame
    const withFn = registerFunction(afterBlock, "run", fnNode);
    const inFn = enterFunction(withFn, "run");
    const withArg = setValue(inFn, "count", 0 as import("./types.js").Value);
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
    const withTemp = setValue(env, "hp", 100 as import("./types.js").Value);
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
    const allFrameTypes = (t: FRAME_TYPE): string => {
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
    const values: FRAME_TYPE[] = [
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
