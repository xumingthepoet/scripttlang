import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { formatSourceXml } from "../src/tooling/format.ts";
import {
  compileSource,
  printPipelineArtifact,
  type PrintablePipelineArtifact,
} from "../src/pipeline/index.ts";
import { formatPipelineDiagnostic } from "../src/tooling/diagnostics.ts";
import { createReplSession, executeReplCommand } from "../src/tooling/repl.ts";
import { runArtifactsWithInputs } from "../src/tooling/run.ts";

function usage(): never {
  throw new Error(
    'usage: npm run tool -- <fmt|lint|compile|run|repl> <path> [--stdout] [--artifact <expandedAst|normalizedAst|ir>] [--script-name <name>] [--input <text> ...]\ncurrently supported commands: "fmt", "lint", "compile", "run", "repl"',
  );
}

const args = process.argv.slice(2);
const [command, ...rest] = args;

if (
  command !== "fmt" &&
  command !== "lint" &&
  command !== "compile" &&
  command !== "run" &&
  command !== "repl"
) {
  usage();
}

let writeToStdout = false;
let artifact: PrintablePipelineArtifact | undefined;
let scriptName = "main";
const inputs: string[] = [];
const positional: string[] = [];

for (let index = 0; index < rest.length; index += 1) {
  const arg = rest[index]!;
  if (arg === "--stdout") {
    writeToStdout = true;
  } else if (arg === "--artifact") {
    artifact = rest[index + 1] as PrintablePipelineArtifact | undefined;
    index += 1;
  } else if (arg === "--script-name") {
    scriptName = rest[index + 1] ?? scriptName;
    index += 1;
  } else if (arg === "--input") {
    const next = rest[index + 1];
    if (next === undefined) usage();
    inputs.push(next);
    index += 1;
  } else {
    positional.push(arg);
  }
}

if (command !== "repl" && positional.length !== 1) {
  usage();
}

if (command === "repl") {
  let session = createReplSession();
  let hadError = false;
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: process.stdin.isTTY,
  });
  for await (const line of rl) {
    const result = await executeReplCommand(session, line, {
      cwd: process.cwd(),
    });
    session = result.session;
    if (result.stdout.length > 0) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr.length > 0) {
      process.stderr.write(result.stderr);
    }
    hadError ||= result.hadError;
    if (result.shouldExit) {
      break;
    }
  }
  if (hadError) {
    process.exitCode = 1;
  }
} else {
  const target = resolve(positional[0]!);
  if (command === "fmt") {
    const source = readFileSync(target, "utf8");
    const formatted = formatSourceXml(source);

    if (writeToStdout) {
      process.stdout.write(formatted);
    } else {
      writeFileSync(target, formatted);
    }
  } else if (command === "lint") {
    const source = readFileSync(target, "utf8");
    const result = await compileSource(source, target);
    for (const diagnostic of result.diagnostics) {
      process.stdout.write(`${formatPipelineDiagnostic(diagnostic, target)}\n`);
    }
    if (
      result.diagnostics.some((diagnostic) => diagnostic.severity === "error")
    ) {
      process.exitCode = 1;
    }
  } else {
    const source = readFileSync(target, "utf8");
    const result = await compileSource(source, target);
    const errors = result.diagnostics.filter(
      (diagnostic) => diagnostic.severity === "error",
    );
    if (errors.length > 0) {
      for (const diagnostic of errors) {
        process.stderr.write(
          `${formatPipelineDiagnostic(diagnostic, target)}\n`,
        );
      }
      process.exitCode = 1;
    } else if (command === "compile") {
      if (
        artifact !== "expandedAst" &&
        artifact !== "normalizedAst" &&
        artifact !== "ir"
      ) {
        usage();
      }
      const output = printPipelineArtifact(result, artifact);
      if (writeToStdout || command === "compile") {
        process.stdout.write(output);
      }
    } else {
      const runResult = await runArtifactsWithInputs(result, {
        scriptName,
        inputs,
      });
      if (runResult.transcript.length > 0) {
        process.stdout.write(runResult.transcript);
      }
      if (runResult.suspendedPrompt !== undefined) {
        process.stderr.write(`input pending: ${runResult.suspendedPrompt}\n`);
        process.exitCode = 1;
      }
    }
  }
}
