import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { compileSource } from "../pipeline/index.js";
import { runArtifactsWithInputs } from "./run.js";

describe("Task 203: run command executes scripts with a thin host adapter", () => {
  it("runs a script, emits text, and consumes queued text inputs", async () => {
    const source =
      `<module name="Story">` +
      `<script name="main">` +
      `<text>Hello</text>` +
      `<input bind="name" prompt="Name?" transform="input.trim()" />` +
      `<if when='name === "Ada"'><text>Ada</text></if>` +
      `<end />` +
      `</script>` +
      `</module>`;

    const artifacts = await compileSource(source);
    expect(artifacts.diagnostics).toEqual([]);
    await expect(
      runArtifactsWithInputs(artifacts, {
        scriptName: "main",
        inputs: ["  Ada  "],
      }),
    ).resolves.toEqual({
      transcript: "Hello\nAda\n",
    });
  });

  it("prints runtime output through the CLI run command and reports missing input prompts", () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-run-"));
    const goodFile = join(dir, "story.xml");
    const suspendFile = join(dir, "suspend.xml");

    writeFileSync(
      goodFile,
      `<module name="Story"><script name="main"><text>Hello</text><input bind="name" prompt="Name?" transform="input.trim()" /><if when='name === "Ada"'><text>Ada</text></if><end /></script></module>`,
    );
    writeFileSync(
      suspendFile,
      `<module name="Story"><script name="main"><input bind="name" prompt="Name?" /></script></module>`,
    );

    const good = spawnSync(
      "npm",
      [
        "run",
        "--silent",
        "tool",
        "--",
        "run",
        goodFile,
        "--script-name",
        "main",
        "--input",
        "  Ada  ",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );
    const suspended = spawnSync(
      "npm",
      [
        "run",
        "--silent",
        "tool",
        "--",
        "run",
        suspendFile,
        "--script-name",
        "main",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );

    expect(good.status).toBe(0);
    expect(good.stderr).toBe("");
    expect(good.stdout).toBe("Hello\nAda\n");

    expect(suspended.status).toBe(1);
    expect(suspended.stdout).toBe("");
    expect(suspended.stderr).toBe("input pending: Name?\n");
  }, 20_000);
});
