import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { formatSourceXml } from "./format.js";
import { compileSource, printPipelineArtifact } from "../pipeline/index.js";

function stripSourceLocations(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripSourceLocations);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "span" || key === "sourceFile") {
        continue;
      }
      out[key] = stripSourceLocations(entry);
    }
    return out;
  }
  return value;
}

describe("Task 200: formatter command rewrites source XML into one canonical style", () => {
  it("formats source into one stable canonical layout without changing semantics", async () => {
    const original =
      '<module name="Story"><function name="f">"hi"</function><script name="main"><code funcs="f" vars="x">x = f();</code><text tag="narr">Hello</text><end/></script></module>';

    const expected =
      `<module name="Story">\n` +
      `  <function name="f">"hi"</function>\n` +
      `  <script name="main">\n` +
      `    <code funcs="f" vars="x">x = f();</code>\n` +
      `    <text tag="narr">Hello</text>\n` +
      `    <end />\n` +
      `  </script>\n` +
      `</module>\n`;

    expect(formatSourceXml(original)).toBe(expected);

    const before = await compileSource(original);
    const after = await compileSource(expected);
    expect(before.diagnostics).toEqual([]);
    expect(after.diagnostics).toEqual([]);
    expect(
      stripSourceLocations(
        JSON.parse(printPipelineArtifact(before, "expandedAst")),
      ),
    ).toEqual(
      stripSourceLocations(
        JSON.parse(printPipelineArtifact(after, "expandedAst")),
      ),
    );
    expect(
      stripSourceLocations(
        JSON.parse(printPipelineArtifact(before, "normalizedAst")),
      ),
    ).toEqual(
      stripSourceLocations(
        JSON.parse(printPipelineArtifact(after, "normalizedAst")),
      ),
    );
    expect(
      stripSourceLocations(JSON.parse(printPipelineArtifact(before, "ir"))),
    ).toEqual(
      stripSourceLocations(JSON.parse(printPipelineArtifact(after, "ir"))),
    );
  });

  it("rewrites a file in place and is idempotent through the formatter command", () => {
    const dir = mkdtempSync(join(tmpdir(), "scriptlang-fmt-"));
    const file = join(dir, "story.xml");
    const original =
      '<module name="Story"><script name="main"><text>Hi</text><goto script="@Story.done"/></script><script name="done"><end/></script></module>';

    writeFileSync(file, original);

    execFileSync("npm", ["run", "--silent", "tool", "--", "fmt", file], {
      cwd: process.cwd(),
      stdio: "pipe",
    });

    const once = readFileSync(file, "utf8");
    execFileSync("npm", ["run", "--silent", "tool", "--", "fmt", file], {
      cwd: process.cwd(),
      stdio: "pipe",
    });
    const twice = readFileSync(file, "utf8");

    expect(once).toBe(
      `<module name="Story">\n` +
        `  <script name="main">\n` +
        `    <text>Hi</text>\n` +
        `    <goto script="@Story.done" />\n` +
        `  </script>\n` +
        `  <script name="done">\n` +
        `    <end />\n` +
        `  </script>\n` +
        `</module>\n`,
    );
    expect(twice).toBe(once);
  }, 20_000);
});

describe("Task 206: formatter output stays stable and predictable", () => {
  it("converges equivalent source trivia and attribute orders to one canonical output", async () => {
    const variantA =
      '<module name="Story"><script name="main"><code vars="score" funcs="double">score = double(1);</code><text tag="narr">Hello</text><goto script="@Story.done"/></script><script name="done"><end/></script></module>';
    const variantB =
      `<module name="Story">\n` +
      `  <script name="main">\n` +
      `    <code funcs="double" vars="score">score = double(1);</code>\n` +
      `    <text tag="narr">Hello</text>\n` +
      `    <goto script="@Story.done"></goto>\n` +
      `  </script>\n` +
      `  <script name="done"><end /></script>\n` +
      `</module>`;

    const expected =
      `<module name="Story">\n` +
      `  <script name="main">\n` +
      `    <code funcs="double" vars="score">score = double(1);</code>\n` +
      `    <text tag="narr">Hello</text>\n` +
      `    <goto script="@Story.done" />\n` +
      `  </script>\n` +
      `  <script name="done">\n` +
      `    <end />\n` +
      `  </script>\n` +
      `</module>\n`;

    const formattedA = formatSourceXml(variantA);
    const formattedB = formatSourceXml(variantB);

    expect(formattedA).toBe(expected);
    expect(formattedB).toBe(expected);
    expect(formatSourceXml(formattedA)).toBe(expected);
    expect(formatSourceXml(formattedB)).toBe(expected);

    const compiledA = await compileSource(formattedA);
    const compiledB = await compileSource(formattedB);
    expect(compiledA.diagnostics).toEqual([]);
    expect(compiledB.diagnostics).toEqual([]);
    expect(
      stripSourceLocations(JSON.parse(printPipelineArtifact(compiledA, "ir"))),
    ).toEqual(
      stripSourceLocations(JSON.parse(printPipelineArtifact(compiledB, "ir"))),
    );
  });
});

describe("Task 207: formatter keeps XML-friendly code surfaces and explicit declaration lists aligned", () => {
  it("canonicalizes code-bearing surfaces to XML-friendly aliases and trims declaration lists", () => {
    const original =
      '<module name="Story"><function name="check">flag &amp;&amp; value &lt; limit</function><script name="main"><if when="count &lt;= total &amp;&amp; ready"><code vars=" count , total " funcs=" double ">count = double(total &lt; limit &amp;&amp; ready);</code></if></script></module>';

    const expected =
      `<module name="Story">\n` +
      `  <function name="check">flag AND value LT limit</function>\n` +
      `  <script name="main">\n` +
      `    <if when="count LTE total AND ready">\n` +
      `      <code funcs="double" vars="count,total">count = double(total LT limit AND ready);</code>\n` +
      `    </if>\n` +
      `  </script>\n` +
      `</module>\n`;

    expect(formatSourceXml(original)).toBe(expected);
  });
});
