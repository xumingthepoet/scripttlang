import { describe, expect, it } from "vitest";
import type { Env } from "../env/types.js";
import { executeScript, makeNoopHandlers } from "../eval/index.js";
import type { EvalHandlers } from "../eval/types.js";
import { compileSource } from "../pipeline/index.js";
import type { VmSaveState } from "./save.js";
import {
  printSerializedIrProgram,
  printSerializedRuntimeSaveState,
  serializeIrProgram,
  serializeRuntimeSaveState,
} from "./serialize.js";

describe("Task 187: stable IR and runtime serialization formats for golden regression tests", () => {
  it("serializes IR deterministically and omits source-file path noise", async () => {
    const source = `
      <module name="Story">
        <var name="score"/>
        <script name="main">
          <text tag="autosave">Hello</text>
          <input bind="answer" prompt="> "/>
          <end/>
        </script>
      </module>
    `;

    const left = await compileSource(source, "/tmp/story-a.xml");
    const right = await compileSource(source, "/tmp/story-b.xml");

    expect(left.diagnostics).toEqual([]);
    expect(right.diagnostics).toEqual([]);
    expect(serializeIrProgram(left.ir)).toEqual(serializeIrProgram(right.ir));

    const printed = printSerializedIrProgram(left.ir);
    expect(printed).toContain('"version": 1');
    expect(printed).not.toContain("/tmp/story-a.xml");
    expect(serializeIrProgram(left.ir)).toMatchObject({
      version: 1,
      scripts: [
        {
          name: "main",
          instructions: [
            { kind: "text", tag: "autosave", text: "Hello" },
            { kind: "input", bind: "answer", prompt: "> ", transform: null },
            { kind: "end" },
          ],
        },
      ],
    });
  });

  it("serializes runtime save payloads into a versioned stable format", async () => {
    const snapshots: VmSaveState[] = [];
    const handlers: EvalHandlers = Object.freeze({
      ...makeNoopHandlers(),
      emitAutosave: (save) => {
        snapshots.push(save);
      },
    });
    const source = `
      <module name="Story">
        <script name="main">
          <text tag="autosave"></text>
          <text>after</text>
        </script>
      </module>
    `;

    const result = await compileSource(source, "/tmp/runtime.xml");
    expect(result.diagnostics).toEqual([]);
    await executeScript(result.compileEnv as Env, "main", handlers);

    expect(snapshots).toHaveLength(1);
    const printed = printSerializedRuntimeSaveState(snapshots[0]!);
    expect(serializeRuntimeSaveState(snapshots[0]!)).toEqual({
      version: 1,
      script_id: "main",
      pc: 1,
      stack: [],
      globals: {},
      temps: {},
      rng_state: null,
    });
    expect(printed).toContain('"version": 1');
    expect(printed).not.toContain("/tmp/runtime.xml");
  });
});
