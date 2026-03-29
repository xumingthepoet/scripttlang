import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatSourceXml } from "../src/tooling/format.ts";

function usage(): never {
  throw new Error(
    'usage: npm run tool -- fmt <path> [--stdout]\ncurrently supported commands: "fmt"',
  );
}

const args = process.argv.slice(2);
const [command, ...rest] = args;

if (command !== "fmt") {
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
const source = readFileSync(target, "utf8");
const formatted = formatSourceXml(source);

if (writeToStdout) {
  process.stdout.write(formatted);
} else {
  writeFileSync(target, formatted);
}
