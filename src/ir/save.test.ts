import { describe, expect, it } from "vitest";
import { makeQFRef } from "../qast/types.js";
import { vList, vMap, vString } from "../value/types.js";
import { vAst, vFunctionRef, vScriptRef } from "../value/types.js";
import {
  restoreSaveState,
  SaveStateError,
  serializeSaveState,
} from "./save.js";

describe("Task 177 — serialize save state using script_id, pc, stack, globals, temps, and rng_state only", () => {
  it("serializes the stable save payload shape with exact top-level fields", () => {
    const save = serializeSaveState({
      scriptId: "Game.start",
      pc: 7,
      stack: Object.freeze([
        Object.freeze({
          scriptId: "Game.choice",
          pc: 3,
          temps: new Map([
            ["z", "last"],
            ["a", 1],
          ]),
        }),
      ]),
      globals: new Map([
        ["score", 42],
        ["name", "Ada"],
      ]),
      temps: new Map([
        ["choice", "north"],
        ["count", 2],
      ]),
      rngState: Object.freeze({
        seed: 12345,
        step: 9,
      }),
      waiting: { kind: "input" },
      inputContext: { bind: "answer" },
      hostPayload: { trace: true },
    });

    expect(Object.keys(save)).toEqual([
      "script_id",
      "pc",
      "stack",
      "globals",
      "temps",
      "rng_state",
    ]);
    expect(save).toEqual({
      script_id: "Game.start",
      pc: 7,
      stack: [
        {
          script_id: "Game.choice",
          pc: 3,
          temps: {
            a: 1,
            z: "last",
          },
        },
      ],
      globals: {
        name: "Ada",
        score: 42,
      },
      temps: {
        choice: "north",
        count: 2,
      },
      rng_state: {
        seed: 12345,
        step: 9,
      },
    });
  });

  it("serializes nested save-safe lists and maps with deterministic ordering", () => {
    const save = serializeSaveState({
      scriptId: "Game.nested",
      pc: 1,
      stack: [],
      globals: new Map([
        [
          "inventory",
          vList([
            "key",
            vMap([
              ["slot", 1],
              ["item", vString("lantern")],
            ]),
          ]),
        ],
      ]),
      temps: new Map([
        [
          "meta",
          vMap([
            ["flag", true],
            ["count", 2],
          ]),
        ],
      ]),
      rngState: 99,
    });

    expect(save).toEqual({
      script_id: "Game.nested",
      pc: 1,
      stack: [],
      globals: {
        inventory: [
          "key",
          {
            __type: "map",
            entries: [
              { key: "slot", value: 1 },
              { key: "item", value: "lantern" },
            ],
          },
        ],
      },
      temps: {
        meta: {
          __type: "map",
          entries: [
            { key: "flag", value: true },
            { key: "count", value: 2 },
          ],
        },
      },
      rng_state: 99,
    });
  });
});

describe("Task 178 — exclude waiting, input_context, and host payload from save state", () => {
  it("omits transient top-level runtime payloads from the serialized save state", () => {
    const save = serializeSaveState({
      scriptId: "Game.waiting",
      pc: 4,
      stack: [],
      globals: new Map([["score", 9]]),
      temps: new Map([["answer", "yes"]]),
      rngState: { seed: 77 },
      waiting: { kind: "input", bind: "answer" },
      inputContext: { bind: "answer", transform: "text => text.trim()" },
      hostPayload: { debug: true },
    });

    expect(Object.keys(save)).toEqual([
      "script_id",
      "pc",
      "stack",
      "globals",
      "temps",
      "rng_state",
    ]);
    expect(save).not.toHaveProperty("waiting");
    expect(save).not.toHaveProperty("input_context");
    expect(save).not.toHaveProperty("host_payload");
  });
});

describe("Task 185 — reject save attempts when runtime state contains non-persistable values and report the responsible location", () => {
  it("rejects a direct non-persistable binding with the binding path and current runtime location", () => {
    expect(() =>
      serializeSaveState({
        scriptId: "Game.runtime",
        pc: 8,
        stack: [],
        globals: new Map([["callback", vFunctionRef("Game", "score")]]),
        temps: new Map(),
        rngState: 12,
      }),
    ).toThrowError(
      new SaveStateError("globals.callback", "Game.runtime", 8, "function_ref"),
    );
  });

  it("rejects nested non-persistable values and reports the exact nested path", () => {
    const astValue = vAst(
      makeQFRef(2, "Game.helper", {
        start: { line: 1, col: 1, offset: 0 },
        end: { line: 1, col: 1, offset: 0 },
        sourceId: "test",
      }),
    );

    expect(() =>
      serializeSaveState({
        scriptId: "Game.nested-filter",
        pc: 3,
        stack: [
          {
            scriptId: "Game.inner",
            pc: 1,
            temps: new Map([
              ["safe", 1],
              ["badMap", vMap([["node", astValue]])],
            ]),
          },
        ],
        globals: new Map(),
        temps: new Map([["badList", vList([1, vScriptRef("Game", "start")])]]),
        rngState: 0,
      }),
    ).toThrow(
      '[save] cannot persist ast at stack[0].temps.badMap.entries[0].value while saving script "Game.nested-filter" at pc 3',
    );
  });
});

describe("Task 179 — restore the VM from save state and resume at the next instruction with preserved stack, globals, temps, and rng", () => {
  it("restores the serialized VM state as the inverse of save serialization", () => {
    const serialized = serializeSaveState({
      scriptId: "Game.restore",
      pc: 11,
      stack: [
        {
          scriptId: "Game.outer",
          pc: 5,
          temps: new Map([
            ["line", "hello"],
            [
              "items",
              vList([
                1,
                vMap([
                  ["kind", "coin"],
                  ["count", 2],
                ]),
              ]),
            ],
          ]),
        },
      ],
      globals: new Map([
        ["score", 9],
        ["flags", vMap([["visited", true]])],
      ]),
      temps: new Map([["answer", "north"]]),
      rngState: {
        seed: 41,
        step: 3,
      },
    });

    const restored = restoreSaveState(serialized);

    expect(restored.scriptId).toBe("Game.restore");
    expect(restored.pc).toBe(11);
    expect(restored.stack).toHaveLength(1);
    expect(restored.stack[0]?.scriptId).toBe("Game.outer");
    expect(restored.stack[0]?.pc).toBe(5);
    expect(serializeSaveState(restored)).toEqual(serialized);
  });

  it("rejects malformed persisted values instead of rebuilding impossible runtime bindings", () => {
    expect(() =>
      restoreSaveState({
        script_id: "Game.bad",
        pc: 0,
        stack: [],
        globals: {
          bad: { nested: true },
        },
        temps: {},
        rng_state: 0,
      }),
    ).toThrow(
      "[save] expected save-safe scalar/list/map value at globals.bad; plain JSON objects are reserved for rng_state only",
    );
  });
});

describe("Task 184 — capture and restore deterministic RNG state so saved games resume reproducibly", () => {
  it("preserves rng_state exactly across save serialization and restore", () => {
    const serialized = serializeSaveState({
      scriptId: "Game.rng",
      pc: 2,
      stack: [],
      globals: new Map(),
      temps: new Map(),
      rngState: {
        seed: 1234,
        step: 88,
        branch: "story",
      },
    });

    const restored = restoreSaveState(serialized);

    expect(restored.rngState).toEqual({
      seed: 1234,
      step: 88,
      branch: "story",
    });
    expect(serializeSaveState(restored).rng_state).toEqual({
      seed: 1234,
      step: 88,
      branch: "story",
    });
  });
});
