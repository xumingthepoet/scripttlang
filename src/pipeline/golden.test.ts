import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileSource, printPipelineArtifact } from "./index.js";
import { printSerializedQast } from "../qast/serialize.js";
import type { QAst } from "../qast/types.js";

const FIXTURE_ROOT = fileURLToPath(
  new URL("../../fixtures/golden/", import.meta.url),
);

function fixtureNames(): readonly string[] {
  return Object.freeze(
    readdirSync(FIXTURE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right)),
  );
}

function readFixtureFile(fixtureName: string, fileName: string): string {
  return readFileSync(join(FIXTURE_ROOT, fixtureName, fileName), "utf8");
}

describe("Task 199: golden fixtures for parsed, expanded, normalized, and IR artifacts", () => {
  for (const fixtureName of fixtureNames()) {
    it(`matches golden artifacts for ${fixtureName}`, async () => {
      const source = readFixtureFile(fixtureName, "source.xml");
      const result = await compileSource(source);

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
    });
  }
});
