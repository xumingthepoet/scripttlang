import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { compileSource, printPipelineArtifact } from "../pipeline/index.js";

describe("Task 202: compile command emits expandedAst, normalizedAst, and IR on demand", () => {
  it("prints the requested artifact through the shared pipeline printers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-compile-"));
    const file = join(dir, "story.xml");
    const source =
      `<module name="Story">` +
      `<require module="stdlib" />` +
      `<script name="main">` +
      `<choice prompt="Pick one:">` +
      `<option text="Left"><goto script="@Story.left" /></option>` +
      `<option text="Right"><goto script="@Story.right" /></option>` +
      `</choice>` +
      `</script>` +
      `<script name="left"><text>left</text><end /></script>` +
      `<script name="right"><text>right</text><end /></script>` +
      `</module>`;
    writeFileSync(file, source);

    const expected = await compileSource(source, file);
    expect(expected.diagnostics).toEqual([]);

    for (const artifact of ["expandedAst", "normalizedAst", "ir"] as const) {
      const result = spawnSync(
        "npm",
        [
          "run",
          "--silent",
          "tool",
          "--",
          "compile",
          file,
          "--artifact",
          artifact,
        ],
        {
          cwd: process.cwd(),
          encoding: "utf8",
        },
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(printPipelineArtifact(expected, artifact));
    }
  }, 20_000);

  it("prints compile diagnostics to stderr and exits non-zero when the artifact is unavailable", () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-compile-"));
    const file = join(dir, "bad.xml");
    writeFileSync(file, `<outer></inner>`);

    const result = spawnSync(
      "npm",
      [
        "run",
        "--silent",
        "tool",
        "--",
        "compile",
        file,
        "--artifact",
        "expandedAst",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `${file}:1:7 [syntax_error] error: mismatched closing tag: expected </outer>, got </inner>`,
    );
  });
});
