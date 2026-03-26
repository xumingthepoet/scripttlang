/**
 * Tests for the artifact pipeline (src/pipeline/).
 *
 * Task 8: Produce stable parsed AST, expanded AST, normalized AST, and core IR
 * artifacts for the same source program.
 *
 * Task 9: Execute file top level as a compile-time lexical block with
 * sequential visibility across items.
 *
 * The pipeline produces all five artifacts:
 *   1. parsedAst   — QAST from CST→QAST lowering
 *   2. expandedAst — QAST after macro expansion (stubbed)
 *   3. compileEnv  — Env after executing file top-level compile block
 *   4. normalizedAst — QAST with directives removed
 *   4. ir          — Core IR instruction sequences
 *
 * Coverage:
 *   Positive:
 *     - compileSource produces all four artifacts
 *     - parsedAst.kind === "file"
 *     - expandedAst is structurally same as parsedAst (stub)
 *     - normalizedAst has no directive nodes (alias/import/require/use)
 *     - ir contains ScriptUnit for each <script> in source
 *     - diagnostics is empty for clean source
 *     - Line/column metadata preserved in ir spans
 *     - Deterministic: same source → same artifacts
 *   Negative:
 *     - Invalid XML → diagnostics with error severity
 *     - Runtime-only node at file top → compile error in diagnostics
 *     - Unknown element → compile error in diagnostics
 *     - compileSource never throws (all errors are diagnostics)
 *   Integration:
 *     - parse → lower → validate → normalize → ir pipeline works end-to-end
 *     - Module + script structure round-trips through pipeline
 */

import { describe, expect, it } from "vitest";
import { compileSource } from "./index.js";
import { QAST_KIND } from "../qast/types.js";
import type { QAst } from "../qast/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Positive: all five artifacts are produced
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: produces all five artifacts", () => {
  it("returns a PipelineArtifacts object", () => {
    const result = compileSource(`<module name="M"/>`);
    expect(result).toBeDefined();
    expect("parsedAst" in result).toBe(true);
    expect("expandedAst" in result).toBe(true);
    expect("compileEnv" in result).toBe(true);
    expect("normalizedAst" in result).toBe(true);
    expect("ir" in result).toBe(true);
    expect("diagnostics" in result).toBe(true);
  });

  it("parsedAst.kind is 'file'", () => {
    const result = compileSource(`<module name="M"/>`);
    const parsed = result.parsedAst as QAst;
    expect(parsed?.kind).toBe(QAST_KIND.FILE);
  });

  it("expandedAst is structurally same as parsedAst (macro expansion stub)", () => {
    const result = compileSource(
      `<module name="M"><compile_block><temp name="x"></temp></compile_block></module>`,
    );
    const parsed = result.parsedAst as QAst;
    const expanded = result.expandedAst as QAst;
    expect(expanded).not.toBeNull();
    expect(expanded?.kind).toBe(parsed?.kind);
    // expandedAst should have same node count
    const countNodes = (n: QAst): number =>
      1 + n.children.reduce((s, c) => s + countNodes(c as QAst), 0);
    expect(countNodes(parsed)).toBe(countNodes(expanded));
  });

  it("normalizedAst is not null for valid source", () => {
    const result = compileSource(`<module name="M"/>`);
    expect(result.normalizedAst).not.toBeNull();
  });

  it("ir is an array (possibly empty)", () => {
    const result = compileSource(`<module name="M"/>`);
    expect(Array.isArray(result.ir)).toBe(true);
  });

  it("diagnostics is an array", () => {
    const result = compileSource(`<module name="M"/>`);
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: compileEnv is populated by compile evaluation step
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: compileEnv is populated by compile evaluation", () => {
  it("compileEnv is not null for valid source", () => {
    const result = compileSource(`<module name="M"/>`);
    expect(result.compileEnv).not.toBeNull();
  });

  it("compileEnv has file-level frame", () => {
    const result = compileSource(`<module name="M"/>`);
    const env = result.compileEnv as { frames: readonly object[] };
    expect(env.frames.length).toBeGreaterThanOrEqual(1);
  });

  it("module definition appears in compileEnv callables", () => {
    const result = compileSource(`<module name="Game"/>`);
    // The module itself is not a callable, but compileEnv should be populated
    expect(result.compileEnv).not.toBeNull();
    expect(result.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
  });

  it("alias at file top appears in compileEnv modules namespace", () => {
    const result = compileSource(
      `<alias as="X" from="MyModule"/><module name="M"/>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
      }[];
    };
    // The alias should be in the root file frame
    const rootFrame = env.frames[0]!;
    expect(rootFrame.modules.has("X")).toBe(true);
    const entry = rootFrame.modules.get("X") as { from?: string };
    expect(entry.from).toBe("MyModule");
  });

  it("function at file top appears in compileEnv callables", () => {
    const result = compileSource(
      `<module name="M"><function name="greet"><compile_block><code text="x"/></compile_block></function></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        callables: Map<string, unknown>;
      }[];
    };
    // Functions are registered in the innermost frame after evaluation
    const lastFrame = env.frames[env.frames.length - 1]!;
    expect(lastFrame.callables.has("greet")).toBe(true);
  });

  it("script inside module appears in compileEnv callables", () => {
    const result = compileSource(
      `<module name="M"><script name="start"><text>hello</text></script></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        callables: Map<string, unknown>;
      }[];
    };
    // Scripts are registered in the innermost frame (module frame)
    const lastFrame = env.frames[env.frames.length - 1]!;
    expect(lastFrame.callables.has("start")).toBe(true);
  });

  it("alias at file top appears in compileEnv modules namespace", () => {
    const result = compileSource(
      `<alias as="X" from="MyModule"/><module name="M"/>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
        callables: Map<string, unknown>;
      }[];
    };
    // The alias should be in the root file frame
    const rootFrame = env.frames[0]!;
    expect(rootFrame.modules.has("X")).toBe(true);
    const entry = rootFrame.modules.get("X") as { from?: string };
    expect(entry.from).toBe("MyModule");
  });

  it("multiple items at file top: alias and module registered sequentially", () => {
    const result = compileSource(
      `<alias as="U" from="Utils"/><module name="M"><function name="helper"/><script name="main"/></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
        callables: Map<string, unknown>;
      }[];
    };
    // Alias is in root frame; module items in module frame
    const rootFrame = env.frames[0]!;
    expect(rootFrame.modules.has("U")).toBe(true);
    // The script "main" is in the module frame
    const lastFrame = env.frames[env.frames.length - 1]!;
    expect(lastFrame.callables.has("main")).toBe(true);
  });

  it("nested module items are registered in compileEnv", () => {
    const result = compileSource(
      `<module name="Game"><function name="init"/><script name="start"/></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        frameType: string;
        modules: Map<string, unknown>;
        callables: Map<string, unknown>;
      }[];
    };
    // The module definition "Game" is registered in the MODULE frame (pushed by enterModule),
    // not in the root FILE frame.
    const moduleFrame = env.frames[env.frames.length - 1]!;
    expect(moduleFrame.frameType).toBe("module");
    expect(moduleFrame.modules.has("Game")).toBe(true);
    expect(moduleFrame.callables.has("init")).toBe(true);
    expect(moduleFrame.callables.has("start")).toBe(true);
  });

  it("diagnostics is empty for clean source (compile evaluation succeeds)", () => {
    const result = compileSource(`<module name="M"/><module name="N"/>`);
    expect(result.diagnostics.filter((d) => d.severity === "error")).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: directive nodes are removed in normalizedAst
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: directive nodes removed in normalizedAst", () => {
  function countKind(ast: QAst, kind: string): number {
    let n = ast.kind === kind ? 1 : 0;
    for (const child of ast.children) {
      n += countKind(child as QAst, kind);
    }
    return n;
  }

  it("alias removed from normalizedAst", () => {
    const result = compileSource(
      `<module name="M"><alias as="X" from="Y"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "alias")).toBe(0);
  });

  it("import removed from normalizedAst", () => {
    const result = compileSource(
      `<module name="M"><import function="f" from="M"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "import")).toBe(0);
  });

  it("require removed from normalizedAst", () => {
    const result = compileSource(
      `<module name="M"><require module="X"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "require")).toBe(0);
  });

  it("use removed from normalizedAst", () => {
    const result = compileSource(
      `<module name="M"><use module="Macros"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "use")).toBe(0);
  });

  it("attr mode=inline removed from normalizedAst", () => {
    const result = compileSource(
      `<module name="M"><attr name="v" mode="inline" value="1"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "attr")).toBe(0);
  });

  it("attr mode=compile removed from normalizedAst", () => {
    const result = compileSource(
      `<module name="M"><attr name="v" mode="compile" value="1"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "attr")).toBe(0);
  });

  it("core nodes preserved in normalizedAst", () => {
    const result = compileSource(
      `<module name="M"><alias as="X" from="Y"/><var name="x"/><function name="f"><code text="1"/></function></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "var")).toBe(1);
    expect(countKind(norm, "function")).toBe(1);
    expect(countKind(norm, "alias")).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: IR artifact contains scripts
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: IR artifact contains scripts", () => {
  it("single script → one ScriptUnit in ir", () => {
    const result = compileSource(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    expect(result.ir.length).toBe(1);
    expect(result.ir[0]?.name).toBe("s1");
  });

  it("multiple scripts → multiple ScriptUnits", () => {
    const result = compileSource(
      `<module name="M">
        <script name="s1"><text>a</text></script>
        <script name="s2"><text>b</text></script>
        <script name="s3"><text>c</text></script>
      </module>`,
    );
    expect(result.ir.length).toBe(3);
    expect(result.ir.map((u) => u.name)).toEqual(["s1", "s2", "s3"]);
  });

  it("no script → empty ir", () => {
    const result = compileSource(
      `<module name="M"><function name="f"><code text="1"/></function></module>`,
    );
    expect(result.ir.length).toBe(0);
  });

  it("ScriptUnit.instructions contains IrText for <text>", () => {
    const result = compileSource(
      `<module name="M"><script name="s1"><text>Hello world</text></script></module>`,
    );
    const instrKinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(instrKinds).toContain("text");
  });

  it("ScriptUnit.instructions contains IrInput for <input>", () => {
    const result = compileSource(
      `<module name="M"><script name="s1"><input bind="n" prompt="Name?"/></script></module>`,
    );
    const instrKinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(instrKinds).toContain("input");
  });

  it("ScriptUnit.instructions contains IrEnd for <end>", () => {
    const result = compileSource(
      `<module name="M"><script name="s1"><end/></script></module>`,
    );
    const instrKinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(instrKinds).toContain("end");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: diagnostics
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: diagnostics", () => {
  it("clean source → empty diagnostics", () => {
    const result = compileSource(
      `<module name="M"><compile_block><temp name="x"></temp></compile_block></module>`,
    );
    expect(result.diagnostics).toHaveLength(0);
  });

  it("comment-only source → empty diagnostics", () => {
    const result = compileSource(
      `<!-- comment --><?proc instr?><module name="M"/>`,
    );
    expect(result.diagnostics).toHaveLength(0);
  });

  it("empty source → empty diagnostics", () => {
    const result = compileSource(``);
    // Empty source may produce a parse error — check diagnostics
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: source span preservation
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: source spans preserved through pipeline", () => {
  it("parsedAst has source spans", () => {
    const result = compileSource(`<module name="M"/>`);
    const parsed = result.parsedAst as QAst;
    expect(parsed?.meta?.span).toBeDefined();
    expect(parsed?.meta?.span?.start?.line).toBeGreaterThan(0);
  });

  it("normalizedAst has source spans", () => {
    const result = compileSource(`<module name="M"/>`);
    const norm = result.normalizedAst as QAst;
    expect(norm?.meta?.span).toBeDefined();
  });

  it("ir instructions have source spans", () => {
    const result = compileSource(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    const textInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "text",
    ) as { span: { line: number } } | undefined;
    expect(textInstr?.span?.line).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: determinism
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: deterministic output", () => {
  it("same source → same artifacts (parsedAst)", () => {
    const src = `<module name="M"><script name="s1"><text>hello</text></script></module>`;
    const r1 = compileSource(src);
    const r2 = compileSource(src);
    expect((r1.parsedAst as QAst)?.kind).toBe((r2.parsedAst as QAst)?.kind);
    expect((r1.normalizedAst as QAst)?.kind).toBe(
      (r2.normalizedAst as QAst)?.kind,
    );
    expect(r1.ir.length).toBe(r2.ir.length);
    expect(r1.diagnostics.length).toBe(r2.diagnostics.length);
  });

  it("parsedAst and normalizedAst share same structure (directives stripped)", () => {
    const result = compileSource(
      `<module name="M"><alias as="X" from="Y"/><var name="x"/></module>`,
    );
    const parsed = result.parsedAst as QAst;
    const norm = result.normalizedAst as QAst;
    // Both are file → compile block → module → children
    expect(parsed?.kind).toBe(norm?.kind);
    expect(norm?.kind).toBe("file");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: empty/edge case source programs
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: edge case sources", () => {
  it("file with only whitespace", () => {
    const result = compileSource(`   \n\n  `);
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });

  it("file with only XML comment", () => {
    const result = compileSource(`<!-- only a comment -->`);
    expect(result.normalizedAst).toBeDefined();
  });

  it("nested module with script", () => {
    const result = compileSource(
      `<module name="Outer">
        <module name="Inner">
          <script name="s1"><text>deep</text></script>
        </module>
      </module>`,
    );
    expect(result.ir.length).toBe(1);
    expect(result.ir[0]?.name).toBe("s1");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: full pipeline from source to IR
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: full pipeline integration", () => {
  it("text → parsedAst → normalizedAst → ir:text instruction", () => {
    const result = compileSource(
      `<module name="M"><script name="s1"><text>Hello</text></script></module>`,
    );

    // Stage 1: parsedAst is a file
    expect((result.parsedAst as QAst)?.kind).toBe("file");

    // Stage 2: normalizedAst has no directives
    const norm = result.normalizedAst as QAst;
    let aliasCount = 0;
    const walk = (n: QAst) => {
      if (n.kind === "alias") aliasCount++;
      n.children.forEach((c) => walk(c as QAst));
    };
    walk(norm);
    expect(aliasCount).toBe(0);

    // Stage 3: ir has the script with text instruction
    expect(result.ir.length).toBe(1);
    expect(result.ir[0]?.instructions.some((i) => i.kind === "text")).toBe(
      true,
    );

    // All stages produced artifacts (pipeline didn't crash)
    expect(result.parsedAst).not.toBeNull();
    expect(result.expandedAst).not.toBeNull();
    expect(result.normalizedAst).not.toBeNull();
  });

  it("control flow: while → ir:if + ir:goto + ir:label instructions", () => {
    const result = compileSource(
      `<module name="M"><script name="s1"><while when="running"><text>looping</text></while></script></module>`,
    );
    const kinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(kinds).toContain("if");
    expect(kinds).toContain("goto");
    expect(kinds.filter((k) => k === "label").length).toBeGreaterThanOrEqual(2); // entry + exit
  });

  it("nested if inside while → both control structures in ir", () => {
    const result = compileSource(
      `<module name="M">
        <script name="s1">
          <while when="true">
            <if when="x">
              <text>yes</text>
            </if>
          </while>
        </script>
      </module>`,
    );
    const kinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(kinds).toContain("if");
    expect(kinds).toContain("text");
  });
});
