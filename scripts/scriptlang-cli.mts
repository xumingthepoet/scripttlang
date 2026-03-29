import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatSourceXml } from "../src/tooling/format.ts";
import {
  compileSource,
  printPipelineArtifact,
  type PrintablePipelineArtifact,
} from "../src/pipeline/index.ts";
import { formatPipelineDiagnostic } from "../src/tooling/diagnostics.ts";

function usage(): never {
  throw new Error(
    'usage: npm run tool -- <fmt|lint|compile> <path> [--stdout] [--artifact <expandedAst|normalizedAst|ir>]\ncurrently supported commands: "fmt", "lint", "compile"',
  );
}

const args = process.argv.slice(2);
const [command, ...rest] = args;

if (command !== "fmt" && command !== "lint" && command !== "compile") {
  usage();
}

let writeToStdout = false;
let artifact: PrintablePipelineArtifact | undefined;
const positional: string[] = [];

for (let index = 0; index < rest.length; index += 1) {
  const arg = rest[index]!;
  if (arg === "--stdout") {
    writeToStdout = true;
  } else if (arg === "--artifact") {
    artifact = rest[index + 1] as PrintablePipelineArtifact | undefined;
    index += 1;
  } else {
    positional.push(arg);
  }
}

if (positional.length !== 1) {
  usage();
}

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
  if (
    artifact !== "expandedAst" &&
    artifact !== "normalizedAst" &&
    artifact !== "ir"
  ) {
    usage();
  }
  const source = readFileSync(target, "utf8");
  const result = await compileSource(source, target);
  const errors = result.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error",
  );
  if (errors.length > 0) {
    for (const diagnostic of errors) {
      process.stderr.write(`${formatPipelineDiagnostic(diagnostic, target)}\n`);
    }
    process.exitCode = 1;
  } else {
    const output = printPipelineArtifact(result, artifact);
    if (writeToStdout || command === "compile") {
      process.stdout.write(output);
    }
  }
}
