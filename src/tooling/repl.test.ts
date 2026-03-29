import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createReplSession, executeReplCommand } from "./repl.js";

describe("Task 204: REPL commands share compile/runtime services through one session model", () => {
  it("loads files, evaluates compile/runtime code, runs scripts, inspects vars, and continues input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-repl-"));
    const file = join(dir, "story.xml");
    writeFileSync(
      file,
      `<module name="Story"><attr name="greeting" value='"Hello"'/><script name="main"><text>Hello</text><input bind="name" prompt="Name?" transform="input.trim()" /><if when='name === "Ada"'><text>Ada</text></if><input bind="done" prompt="Done?" /><end /></script></module>`,
    );

    let session = createReplSession();

    const loaded = await executeReplCommand(session, `:load ${file}`);
    session = loaded.session;
    expect(loaded.stdout).toBe("loaded 1 file(s)\n");
    expect(loaded.stderr).toBe("");

    const compileValue = await executeReplCommand(session, ":compile greeting");
    expect(compileValue.stdout).toBe('=> "Hello"\n');
    expect(compileValue.stderr).toBe("");

    const started = await executeReplCommand(session, ":run main");
    session = started.session;
    expect(started.stdout).toBe("Hello\n");
    expect(started.stderr).toBe("input pending: Name?\n");

    const resumed = await executeReplCommand(session, ":continue Ada");
    session = resumed.session;
    expect(resumed.stdout).toBe("Ada\n");
    expect(resumed.stderr).toBe("input pending: Done?\n");

    const runtimeValue = await executeReplCommand(
      session,
      ':runtime name === "Ada"',
    );
    expect(runtimeValue.stdout).toBe("=> true\n");
    expect(runtimeValue.stderr).toBe("");

    const vars = await executeReplCommand(session, ":vars");
    expect(vars.stderr).toBe("");
    expect(vars.stdout).toContain('"phase":"runtime"');
    expect(vars.stdout).toContain('"greeting":"Hello"');
    expect(vars.stdout).toContain('"name":"Ada"');
  });

  it("reports command errors without mutating the session state", async () => {
    const empty = createReplSession();
    const missingInput = await executeReplCommand(empty, ":continue anything");
    expect(missingInput.stderr).toBe("[repl] no suspended input to continue\n");
    expect(missingInput.hadError).toBe(true);
    expect(missingInput.session).toEqual(empty);
  });

  it("executes scripted stdin through the CLI repl command", () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-repl-cli-"));
    const file = join(dir, "story.xml");
    writeFileSync(
      file,
      `<module name="Story"><attr name="greeting" value='"Hello"'/><script name="main"><text>Hello</text><input bind="name" prompt="Name?" /><text>Done</text><end /></script></module>`,
    );

    const result = spawnSync("npm", ["run", "--silent", "tool", "--", "repl"], {
      cwd: process.cwd(),
      encoding: "utf8",
      input: `:load ${file}\n:compile greeting\n:run main\n:continue Ada\n:quit\n`,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('loaded 1 file(s)\n=> "Hello"\nHello\nDone\n');
    expect(result.stderr).toBe("input pending: Name?\n");
  }, 20_000);
});
