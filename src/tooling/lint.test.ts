import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("Task 201: lint command prints diagnostics with source locations and classes", () => {
  it("prints warning-class diagnostics and exits successfully when there are no errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-lint-"));
    const file = join(dir, "warnings.xml");
    writeFileSync(
      file,
      `<module name="Story"><script name="main"><group><text text="hi"/></group><code text="x &lt;= y &amp;&amp; ready"/></script></module>`,
    );

    const result = spawnSync(
      "npm",
      ["run", "--silent", "tool", "--", "lint", file],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      new RegExp(
        `${escapeRegex(file)}:1:\\d+ \\[style_hint\\] warning: \\[lint\\] <code> text is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
      ),
    );
    expect(result.stdout).toMatch(
      new RegExp(
        `${escapeRegex(file)}:1:\\d+ \\[lint_warning\\] warning: \\[lint\\] handwritten <group> with a single child is usually redundant; inline the child sequence directly`,
      ),
    );
  });

  it("prints style hints for non-canonical explicit vars and funcs declaration lists", () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-lint-"));
    const file = join(dir, "declarations.xml");
    writeFileSync(
      file,
      `<module name="Story"><script name="main"><code vars=" score , total " funcs=" present , render ">score LTE total</code></script></module>`,
    );

    const result = spawnSync(
      "npm",
      ["run", "--silent", "tool", "--", "lint", file],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      new RegExp(
        `${escapeRegex(file)}:1:\\d+ \\[style_hint\\] warning: \\[lint\\] <code> vars should use canonical explicit-name formatting \\(comma-separated names without extra spaces\\)`,
      ),
    );
    expect(result.stdout).toMatch(
      new RegExp(
        `${escapeRegex(file)}:1:\\d+ \\[style_hint\\] warning: \\[lint\\] <code> funcs should use canonical explicit-name formatting \\(comma-separated names without extra spaces\\)`,
      ),
    );
  });

  it("prints syntax and compile errors with non-zero exit codes", () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-lint-"));
    const badXml = join(dir, "bad.xml");
    const badImport = join(dir, "bad-import.xml");

    writeFileSync(badXml, `<outer></inner>`);
    writeFileSync(
      badImport,
      `<module name="Utils"><function name="present"><code>"ok"</code></function></module><module name="Consumer"><import function="missing" from="Utils"/><script name="main"><text>ok</text></script></module>`,
    );

    const syntax = spawnSync(
      "npm",
      ["run", "--silent", "tool", "--", "lint", badXml],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );
    const compile = spawnSync(
      "npm",
      ["run", "--silent", "tool", "--", "lint", badImport],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );

    expect(syntax.status).toBe(1);
    expect(syntax.stdout).toMatch(
      new RegExp(
        `${escapeRegex(badXml)}:1:\\d+ \\[syntax_error\\] error: mismatched closing tag: expected </outer>, got </inner>`,
      ),
    );

    expect(compile.status).toBe(1);
    expect(compile.stdout).toMatch(
      new RegExp(
        `${escapeRegex(badImport)}:1:\\d+ \\[compile_error\\] error: \\[import\\] failed to resolve function "missing" from module "Utils": function not found`,
      ),
    );
  }, 20_000);
});
