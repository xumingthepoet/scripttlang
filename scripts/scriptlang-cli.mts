import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatSourceXml } from "../src/tooling/format.ts";
import { compileSource } from "../src/pipeline/index.ts";
import { formatPipelineDiagnostic } from "../src/tooling/diagnostics.ts";

function usage(): never {
  throw new Error(
    'usage: npm run tool -- <fmt|lint> <path> [--stdout]\ncurrently supported commands: "fmt", "lint"',
  );
}

const args = process.argv.slice(2);
const [command, ...rest] = args;

if (command !== "fmt" && command !== "lint") {
  usage();
}

let writeToStdout = false;
const positional: string[] = [];

for (const arg of rest) {
  if (arg === "--stdout") {
    writeToStdout = true;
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
} else {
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
}
