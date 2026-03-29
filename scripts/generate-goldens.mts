import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileSource, printPipelineArtifact } from "../src/pipeline/index.ts";
import { printSerializedQast } from "../src/qast/serialize.ts";
import type { QAst } from "../src/qast/types.ts";

const root = join(process.cwd(), "fixtures/golden");

const names = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort((left, right) => left.localeCompare(right));

for (const name of names) {
  const dir = join(root, name);
  const source = readFileSync(join(dir, "source.xml"), "utf8");
  const result = await compileSource(source);
  if (result.diagnostics.length > 0) {
    throw new Error(`${name}: ${JSON.stringify(result.diagnostics, null, 2)}`);
  }
  try {
    writeFileSync(
      join(dir, "parsed.json"),
      printSerializedQast(result.parsedAst as QAst),
    );
  } catch (error) {
    throw new Error(`${name}: parsed.json: ${String(error)}`, {
      cause: error,
    });
  }
  try {
    writeFileSync(
      join(dir, "expanded.json"),
      printPipelineArtifact(result, "expandedAst"),
    );
  } catch (error) {
    throw new Error(`${name}: expanded.json: ${String(error)}`, {
      cause: error,
    });
  }
  try {
    writeFileSync(
      join(dir, "normalized.json"),
      printPipelineArtifact(result, "normalizedAst"),
    );
  } catch (error) {
    throw new Error(`${name}: normalized.json: ${String(error)}`, {
      cause: error,
    });
  }
  try {
    writeFileSync(join(dir, "ir.json"), printPipelineArtifact(result, "ir"));
  } catch (error) {
    throw new Error(`${name}: ir.json: ${String(error)}`, {
      cause: error,
    });
  }
}
