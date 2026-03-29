import type { Env } from "../env/index.js";
import { isSignal } from "../eval/index.js";
import type { PipelineArtifacts } from "../ir/types.js";
import {
  executeCompiledScript,
  resumeCompiledScriptInput,
} from "../pipeline/index.js";
import { makeToolingJsHandlers } from "./js.js";

export interface RunArtifactsOptions {
  readonly scriptName: string;
  readonly inputs?: readonly string[];
}

export interface RunArtifactsResult {
  readonly transcript: string;
  readonly suspendedPrompt?: string;
}

export async function runArtifactsWithInputs(
  artifacts: PipelineArtifacts,
  options: RunArtifactsOptions,
): Promise<RunArtifactsResult> {
  if (
    artifacts.compileEnv === null ||
    typeof artifacts.compileEnv !== "object"
  ) {
    throw new Error(
      "[run] cannot execute compiled artifacts without compileEnv",
    );
  }

  const queuedInputs = [...(options.inputs ?? [])];
  const transcript: string[] = [];
  const handlers = makeToolingJsHandlers(
    artifacts.compileEnv as Env,
    "runtime",
    {
      emitRuntimeEvent: async (event) => {
        if (event.type === "text") {
          transcript.push(event.text);
          return undefined;
        }
        if (event.type === "input") {
          return queuedInputs.shift();
        }
        return undefined;
      },
    },
  );

  let result = await executeCompiledScript(
    artifacts,
    options.scriptName,
    handlers,
  );
  while (
    isSignal(result.value) &&
    result.value.type === "input_waiting" &&
    queuedInputs.length > 0
  ) {
    result = await resumeCompiledScriptInput(result.ctx, queuedInputs.shift()!);
  }

  return {
    transcript: transcript.length > 0 ? `${transcript.join("\n")}\n` : "",
    ...(isSignal(result.value) && result.value.type === "input_waiting"
      ? { suspendedPrompt: result.value.prompt }
      : {}),
  };
}
