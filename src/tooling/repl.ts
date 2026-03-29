import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { envForPhase, getValue, type Env, emptyEnv } from "../env/index.js";
import {
  evaluate,
  isSignal,
  makeCompileCtx,
  makeRuntimeCtx,
} from "../eval/index.js";
import type { EvalCtx } from "../eval/types.js";
import {
  compileSourcesForReplLoad,
  executeCompiledScript,
  printPipelineArtifact,
  resumeCompiledScriptInput,
  type PrintablePipelineArtifact,
} from "../pipeline/index.js";
import { printSerializedQast, serializeValue } from "../qast/serialize.js";
import {
  QAST_KIND,
  type AttrValue,
  type QAst,
  type QCode,
} from "../qast/types.js";
import type { PipelineArtifacts, PipelineSourceInput } from "../ir/types.js";
import { formatPipelineDiagnostic } from "./diagnostics.js";
import { makeToolingJsHandlers } from "./js.js";
import type { Value } from "../value/types.js";

export interface ReplSession {
  readonly loadedSources: readonly PipelineSourceInput[];
  readonly artifacts: PipelineArtifacts | null;
  readonly runtimeCtx?: EvalCtx;
}

export interface ReplCommandResult {
  readonly session: ReplSession;
  readonly stdout: string;
  readonly stderr: string;
  readonly shouldExit: boolean;
  readonly hadError: boolean;
}

export interface ReplCommandOptions {
  readonly cwd?: string;
}

let replNodeId = 1_000_000;

export function createReplSession(): ReplSession {
  return Object.freeze({
    loadedSources: Object.freeze([]),
    artifacts: null,
  });
}

function makeSyntheticCodeNode(text: string): QCode {
  const attrs = Object.freeze(
    new Map([["text", text] as const]),
  ) as ReadonlyMap<string, AttrValue> & {
    get(k: "text"): string | undefined;
  };
  return Object.freeze({
    id: replNodeId++,
    kind: QAST_KIND.CODE,
    head: QAST_KIND.CODE,
    attrs,
    children: Object.freeze([]) as readonly QAst[],
    meta: Object.freeze({
      span: {
        start: { line: 1, col: 1 },
        end: { line: 1, col: Math.max(1, text.length) },
        offsets: { start: 0, end: text.length },
      },
      origin: { _tag: "compiler" as const, reason: "repl" },
    }),
  }) as unknown as QCode;
}

function mergeLoadedSources(
  existing: readonly PipelineSourceInput[],
  additions: readonly PipelineSourceInput[],
): readonly PipelineSourceInput[] {
  const merged = new Map(existing.map((entry) => [entry.sourceFile, entry]));
  for (const entry of additions) {
    merged.set(entry.sourceFile, entry);
  }
  return Object.freeze(
    [...merged.values()].sort((left, right) =>
      left.sourceFile.localeCompare(right.sourceFile),
    ),
  );
}

function currentCompileEnv(session: ReplSession): Env {
  if (
    session.artifacts?.compileEnv &&
    typeof session.artifacts.compileEnv === "object"
  ) {
    return session.artifacts.compileEnv as Env;
  }
  return emptyEnv();
}

function currentRuntimeEnv(session: ReplSession): Env {
  if (session.runtimeCtx !== undefined) {
    return session.runtimeCtx.env;
  }
  return envForPhase(currentCompileEnv(session), "runtime");
}

function currentVarsEnv(session: ReplSession): Env {
  return session.runtimeCtx?.env ?? currentCompileEnv(session);
}

function collectVisibleValueNames(env: Env): readonly string[] {
  const names = new Set<string>();
  if (env.phase !== "runtime") {
    for (const name of env.compileTemps.keys()) {
      names.add(name);
    }
  }
  for (let index = env.frames.length - 1; index >= 0; index -= 1) {
    const frame = env.frames[index]!;
    for (const bucket of [frame.temps, frame.args, frame.attrs, frame.vars]) {
      for (const name of bucket.keys()) {
        names.add(name);
      }
    }
  }
  return Object.freeze(
    [...names].sort((left, right) => left.localeCompare(right)),
  );
}

function inspectVisibleVars(session: ReplSession): string {
  const env = currentVarsEnv(session);
  const bindings = Object.fromEntries(
    collectVisibleValueNames(env).map((name) => [
      name,
      serializeValue(getValue(env, name) ?? null),
    ]),
  );
  return `${JSON.stringify({ phase: env.phase, bindings })}\n`;
}

function formatEvalResult(value: Value): string {
  return `=> ${JSON.stringify(serializeValue(value))}\n`;
}

function splitCommand(input: string): {
  readonly name: string;
  readonly rest: string;
} {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { name: "", rest: "" };
  }
  if (!trimmed.startsWith(":")) {
    return { name: "compile", rest: input.trim() };
  }
  const withoutColon = trimmed.slice(1).trim();
  if (withoutColon.length === 0) {
    return { name: "", rest: "" };
  }
  const spaceIndex = withoutColon.search(/\s/);
  if (spaceIndex === -1) {
    return { name: withoutColon, rest: "" };
  }
  return {
    name: withoutColon.slice(0, spaceIndex),
    rest: withoutColon.slice(spaceIndex + 1).trim(),
  };
}

function withRuntimeTranscriptHandlers(
  ctx: EvalCtx,
  transcript: string[],
): EvalCtx {
  const handlers = makeToolingJsHandlers(ctx.env, "runtime", {
    emitRuntimeEvent: async (event) => {
      if (event.type === "text") {
        transcript.push(event.text);
        return undefined;
      }
      return undefined;
    },
  });
  return Object.freeze({
    ...ctx,
    handlers,
  });
}

function transcriptToStdout(lines: readonly string[]): string {
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function inspectReplArtifact(
  session: ReplSession,
  artifact: "parsedAst" | "expandedAst" | "normalizedAst" | "ir",
): ReplCommandResult {
  if (session.artifacts === null) {
    return {
      session,
      stdout: "",
      stderr: "[repl] no files loaded; use :load before inspection\n",
      shouldExit: false,
      hadError: true,
    };
  }

  const stdout =
    artifact === "parsedAst"
      ? printSerializedQast(session.artifacts.parsedAst as QAst)
      : printPipelineArtifact(
          session.artifacts,
          artifact as PrintablePipelineArtifact,
        );
  return {
    session,
    stdout,
    stderr: "",
    shouldExit: false,
    hadError: false,
  };
}

async function evalReplCode(
  session: ReplSession,
  phase: "compile" | "runtime",
  code: string,
): Promise<ReplCommandResult> {
  const env =
    phase === "compile"
      ? currentCompileEnv(session)
      : currentRuntimeEnv(session);
  const handlers = makeToolingJsHandlers(env, phase);
  const ctx =
    phase === "compile"
      ? makeCompileCtx(env, handlers)
      : makeRuntimeCtx(env, handlers);
  const result = await evaluate(makeSyntheticCodeNode(code), ctx);
  if (isSignal(result.value)) {
    throw new Error(
      `[repl] :${phase} code produced unexpected control signal "${result.value.type}"`,
    );
  }
  return {
    session,
    stdout: formatEvalResult(result.value),
    stderr: "",
    shouldExit: false,
    hadError: false,
  };
}

async function loadReplFiles(
  session: ReplSession,
  files: readonly string[],
  cwd: string,
): Promise<ReplCommandResult> {
  if (files.length === 0) {
    return {
      session,
      stdout: "",
      stderr: "[repl] :load requires at least one file path\n",
      shouldExit: false,
      hadError: true,
    };
  }

  const additions = files.map((file) => {
    const sourceFile = resolve(cwd, file);
    return {
      sourceFile,
      source: readFileSync(sourceFile, "utf8"),
    } as const;
  });
  const sources = mergeLoadedSources(session.loadedSources, additions);
  const artifacts = await compileSourcesForReplLoad(sources);
  const stderr = artifacts.diagnostics
    .map((diagnostic) => formatPipelineDiagnostic(diagnostic))
    .join("\n");
  if (
    artifacts.diagnostics.some((diagnostic) => diagnostic.severity === "error")
  ) {
    return {
      session,
      stdout: "",
      stderr: stderr.length > 0 ? `${stderr}\n` : "",
      shouldExit: false,
      hadError: true,
    };
  }
  return {
    session: Object.freeze({
      loadedSources: sources,
      artifacts,
    }),
    stdout: `loaded ${sources.length} file(s)\n`,
    stderr: stderr.length > 0 ? `${stderr}\n` : "",
    shouldExit: false,
    hadError: false,
  };
}

async function runReplScript(
  session: ReplSession,
  scriptName: string,
): Promise<ReplCommandResult> {
  if (session.runtimeCtx?._pendingInput !== undefined) {
    return {
      session,
      stdout: "",
      stderr:
        "[repl] cannot run a new script while input is pending; use :continue first\n",
      shouldExit: false,
      hadError: true,
    };
  }
  if (session.artifacts === null) {
    return {
      session,
      stdout: "",
      stderr: "[repl] no files loaded; use :load before :run\n",
      shouldExit: false,
      hadError: true,
    };
  }
  const env = currentCompileEnv(session);
  const transcript: string[] = [];
  const handlers = makeToolingJsHandlers(env, "runtime", {
    emitRuntimeEvent: async (event) => {
      if (event.type === "text") {
        transcript.push(event.text);
      }
      return undefined;
    },
  });
  const result = await executeCompiledScript(
    session.artifacts,
    scriptName,
    handlers,
  );
  return {
    session: Object.freeze({
      ...session,
      runtimeCtx: result.ctx,
    }),
    stdout: transcriptToStdout(transcript),
    stderr:
      isSignal(result.value) && result.value.type === "input_waiting"
        ? `input pending: ${result.value.prompt}\n`
        : "",
    shouldExit: false,
    hadError: false,
  };
}

async function continueReplInput(
  session: ReplSession,
  input: string,
): Promise<ReplCommandResult> {
  if (session.runtimeCtx?._pendingInput === undefined) {
    return {
      session,
      stdout: "",
      stderr: "[repl] no suspended input to continue\n",
      shouldExit: false,
      hadError: true,
    };
  }
  const transcript: string[] = [];
  const ctx = withRuntimeTranscriptHandlers(session.runtimeCtx, transcript);
  const result = await resumeCompiledScriptInput(ctx, input);
  return {
    session: Object.freeze({
      ...session,
      runtimeCtx: result.ctx,
    }),
    stdout: transcriptToStdout(transcript),
    stderr:
      isSignal(result.value) && result.value.type === "input_waiting"
        ? `input pending: ${result.value.prompt}\n`
        : "",
    shouldExit: false,
    hadError: false,
  };
}

export async function executeReplCommand(
  session: ReplSession,
  input: string,
  options: ReplCommandOptions = {},
): Promise<ReplCommandResult> {
  const { name, rest } = splitCommand(input);
  const cwd = options.cwd ?? process.cwd();

  try {
    switch (name) {
      case "":
        return {
          session,
          stdout: "",
          stderr: "",
          shouldExit: false,
          hadError: false,
        };
      case "quit":
      case "exit":
        return {
          session,
          stdout: "",
          stderr: "",
          shouldExit: true,
          hadError: false,
        };
      case "load":
        return await loadReplFiles(
          session,
          rest.length === 0 ? [] : rest.split(/\s+/),
          cwd,
        );
      case "compile":
        return await evalReplCode(session, "compile", rest);
      case "runtime":
        return await evalReplCode(session, "runtime", rest);
      case "run":
        return await runReplScript(session, rest || "main");
      case "vars":
        return {
          session,
          stdout: inspectVisibleVars(session),
          stderr: "",
          shouldExit: false,
          hadError: false,
        };
      case "ast":
        return inspectReplArtifact(session, "parsedAst");
      case "expanded":
        return inspectReplArtifact(session, "expandedAst");
      case "normalized":
        return inspectReplArtifact(session, "normalizedAst");
      case "ir":
        return inspectReplArtifact(session, "ir");
      case "continue":
        return await continueReplInput(session, rest);
      default:
        return {
          session,
          stdout: "",
          stderr: `[repl] unknown command ":${name}"\n`,
          shouldExit: false,
          hadError: true,
        };
    }
  } catch (err) {
    return {
      session,
      stdout: "",
      stderr: `${err instanceof Error ? err.message : String(err)}\n`,
      shouldExit: false,
      hadError: true,
    };
  }
}
