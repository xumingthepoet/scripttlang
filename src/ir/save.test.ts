import { describe, expect, it } from "vitest";
import { vList, vMap, vString } from "../value/types.js";
import { serializeSaveState } from "./save.js";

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
