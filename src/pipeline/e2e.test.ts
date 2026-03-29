import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Env } from "../env/index.js";
import { isSignal } from "../eval/index.js";
import type { EvalHandlers } from "../eval/types.js";
import type { VmSaveState } from "../ir/save.js";
import { printSerializedRuntimeSaveState } from "../ir/serialize.js";
import { restoreSaveState, serializeSaveState } from "../ir/save.js";
import { printSerializedQast } from "../qast/serialize.js";
import type { QAst } from "../qast/types.js";
import {
  compileSource,
  executeCompiledScript,
  printPipelineArtifact,
  resumeCompiledScriptInput,
} from "./index.js";
import { runArtifactsWithInputs } from "../tooling/run.js";
import { makeToolingJsHandlers } from "../tooling/js.js";

const FIXTURE_ROOT = fileURLToPath(
  new URL("../../fixtures/e2e/", import.meta.url),
);

function readFixtureFile(fixtureName: string, fileName: string): string {
  return readFileSync(join(FIXTURE_ROOT, fixtureName, fileName), "utf8");
}

async function compileFixture(fixtureName: string) {
  const source = readFixtureFile(fixtureName, "source.xml");
  const result = await compileSource(source, `${fixtureName}.xml`);
  expect(result.diagnostics).toEqual([]);
  expect(printSerializedQast(result.parsedAst as QAst)).toBe(
    readFixtureFile(fixtureName, "parsed.json"),
  );
  expect(printPipelineArtifact(result, "expandedAst")).toBe(
    readFixtureFile(fixtureName, "expanded.json"),
  );
  expect(printPipelineArtifact(result, "normalizedAst")).toBe(
    readFixtureFile(fixtureName, "normalized.json"),
  );
  expect(printPipelineArtifact(result, "ir")).toBe(
    readFixtureFile(fixtureName, "ir.json"),
  );
  return result;
}

function makeSuspendingRuntimeHarness(
  env: Env,
  transcript: string[],
  saves: VmSaveState[],
): EvalHandlers {
  return makeToolingJsHandlers(env, "runtime", {
    emitRuntimeEvent: async (event) => {
      if (event.type === "text") {
        transcript.push(event.text);
      }
      if (event.type === "input") {
        return undefined;
      }
      return undefined;
    },
    emitAutosave: (save) => {
      saves.push(save);
    },
  });
}

describe("Task 208: end-to-end fixtures cover parse, expand, normalize, IR, run, save, and resume flows", () => {
  it("covers a nested save-and-resume narrative fixture across artifact, run, and runtime-save flows", async () => {
    const result = await compileFixture("nested_save_resume");

    await expect(
      runArtifactsWithInputs(result, {
        scriptName: "main",
        inputs: ["  Ada  "],
      }),
    ).resolves.toEqual({
      transcript: readFixtureFile("nested_save_resume", "transcript.txt"),
    });

    const transcript: string[] = [];
    const saves: VmSaveState[] = [];
    const handlers = makeSuspendingRuntimeHarness(
      result.compileEnv as Env,
      transcript,
      saves,
    );

    const suspended = await executeCompiledScript(result, "main", handlers);
    expect(isSignal(suspended.value)).toBe(true);
    if (
      !isSignal(suspended.value) ||
      suspended.value.type !== "input_waiting"
    ) {
      expect.fail("expected nested_save_resume to suspend on input");
    }
    expect(suspended.value.prompt).toBe(
      readFixtureFile("nested_save_resume", "prompt.txt").trimEnd(),
    );
    expect(saves).toHaveLength(1);
    expect(printSerializedRuntimeSaveState(saves[0]!)).toBe(
      readFixtureFile("nested_save_resume", "save.json"),
    );

    const resumed = await resumeCompiledScriptInput(suspended.ctx, "  Ada  ");
    if (isSignal(resumed.value)) {
      expect(resumed.value.type).toBe("end");
    }
    expect(`${transcript.join("\n")}\n`).toBe(
      readFixtureFile("nested_save_resume", "transcript.txt"),
    );
    expect(
      printSerializedRuntimeSaveState(
        serializeSaveState(restoreSaveState(saves[0]!)),
      ),
    ).toBe(readFixtureFile("nested_save_resume", "save.json"));
  });

  it("covers a neighboring checkpoint fixture that saves deterministically before suspending for missing input", async () => {
    const result = await compileFixture("missing_input_checkpoint");

    await expect(
      runArtifactsWithInputs(result, {
        scriptName: "main",
      }),
    ).resolves.toEqual({
      transcript: readFixtureFile("missing_input_checkpoint", "transcript.txt"),
      suspendedPrompt: readFixtureFile(
        "missing_input_checkpoint",
        "prompt.txt",
      ).trimEnd(),
    });

    const transcript: string[] = [];
    const saves: VmSaveState[] = [];
    const handlers = makeSuspendingRuntimeHarness(
      result.compileEnv as Env,
      transcript,
      saves,
    );

    const suspended = await executeCompiledScript(result, "main", handlers);
    expect(isSignal(suspended.value)).toBe(true);
    if (
      !isSignal(suspended.value) ||
      suspended.value.type !== "input_waiting"
    ) {
      expect.fail("expected missing_input_checkpoint to suspend on input");
    }
    expect(suspended.value.prompt).toBe(
      readFixtureFile("missing_input_checkpoint", "prompt.txt").trimEnd(),
    );
    expect(`${transcript.join("\n")}\n`).toBe(
      readFixtureFile("missing_input_checkpoint", "transcript.txt"),
    );
    expect(saves).toHaveLength(1);
    expect(printSerializedRuntimeSaveState(saves[0]!)).toBe(
      readFixtureFile("missing_input_checkpoint", "save.json"),
    );
    expect(
      printSerializedRuntimeSaveState(
        serializeSaveState(restoreSaveState(saves[0]!)),
      ),
    ).toBe(readFixtureFile("missing_input_checkpoint", "save.json"));
  });
});
