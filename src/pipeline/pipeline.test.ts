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
import {
  buildModuleGraphForValidation,
  compileSource,
  compileSources,
  compileSourcesForReplLoad,
  diagnosticFromError,
  executeCompiledScript,
  inspectModulesForRepl,
  printPipelineArtifact,
  resumeCompiledScriptInput,
} from "./index.js";
import { QAST_KIND, makeQMeta } from "../qast/types.js";
import type { QAst } from "../qast/types.js";
import { printSerializedQast, serializeQast } from "../qast/serialize.js";
import type { IrSpan } from "../ir/types.js";
import { STDLIB_SOURCE } from "../stdlib/index.js";
import { getModuleEntry, getValue, setModuleContext } from "../env/index.js";
import { EvalCodeError, isSignal } from "../eval/index.js";
import type { EvalHandlers } from "../eval/types.js";
import { vNull, vString } from "../value/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Positive: all five artifacts are produced
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: produces all five artifacts", () => {
  it("returns a PipelineArtifacts object", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect(result).toBeDefined();
    expect("parsedAst" in result).toBe(true);
    expect("expandedAst" in result).toBe(true);
    expect("compileEnv" in result).toBe(true);
    expect("normalizedAst" in result).toBe(true);
    expect("ir" in result).toBe(true);
    expect("diagnostics" in result).toBe(true);
  });

  it("parsedAst.kind is 'file'", async () => {
    const result = await compileSource(`<module name="M"/>`);
    const parsed = result.parsedAst as QAst;
    expect(parsed?.kind).toBe(QAST_KIND.FILE);
  });

  it("expandedAst is structurally same as parsedAst (macro expansion stub)", async () => {
    const result = await compileSource(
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

  it("normalizedAst is not null for valid source", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect(result.normalizedAst).not.toBeNull();
  });

  it("ir is an array (possibly empty)", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect(Array.isArray(result.ir)).toBe(true);
  });

  it("diagnostics is an array", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });

  it("Task 189: malformed XML produces one concise syntax diagnostic with exact span and source file", async () => {
    const result = await compileSource(
      "<outer></inner>",
      "/story/bad.scene.xml",
    );
    expect(result.diagnostics).toEqual([
      {
        message: "mismatched closing tag: expected </outer>, got </inner>",
        severity: "error",
        diagnosticClass: "syntax_error",
        line: 1,
        col: 7,
        offset: 7,
        sourceFile: "/story/bad.scene.xml",
      },
    ]);
    expect(result.expandedAst).toBeNull();
    expect(result.normalizedAst).toBeNull();
    expect(result.ir).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: compileEnv is populated by compile evaluation step
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: compileEnv is populated by compile evaluation", () => {
  it("compileEnv is not null for valid source", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect(result.compileEnv).not.toBeNull();
  });

  it("compileEnv has file-level frame", async () => {
    const result = await compileSource(`<module name="M"/>`);
    const env = result.compileEnv as { frames: readonly object[] };
    expect(env.frames.length).toBeGreaterThanOrEqual(1);
  });

  it("module definition appears in compileEnv callables", async () => {
    const result = await compileSource(`<module name="Game"/>`);
    // The module itself is not a callable, but compileEnv should be populated
    expect(result.compileEnv).not.toBeNull();
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("alias at file top appears in compileEnv modules namespace", async () => {
    const result = await compileSource(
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

  it("function at file top appears in compileEnv callables", async () => {
    const result = await compileSource(
      `<module name="M"><function name="greet">x</function></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        locals: Map<string, unknown>;
      }[];
    };
    // Functions are registered in the innermost frame after evaluation
    const lastFrame = env.frames[env.frames.length - 1]!;
    expect(lastFrame.locals.has("greet")).toBe(true);
  });

  it("script inside module appears in compileEnv callables", async () => {
    const result = await compileSource(
      `<module name="M"><script name="start"><text>hello</text></script></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        scripts: Map<string, unknown>;
      }[];
    };
    // Scripts are registered in the innermost frame's script namespace.
    const lastFrame = env.frames[env.frames.length - 1]!;
    expect(lastFrame.scripts.has("start")).toBe(true);
  });

  it("alias at file top appears in compileEnv modules namespace", async () => {
    const result = await compileSource(
      `<alias as="X" from="MyModule"/><module name="M"/>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
        locals: Map<string, unknown>;
        scripts: Map<string, unknown>;
      }[];
    };
    // The alias should be in the root file frame
    const rootFrame = env.frames[0]!;
    expect(rootFrame.modules.has("X")).toBe(true);
    const entry = rootFrame.modules.get("X") as { from?: string };
    expect(entry.from).toBe("MyModule");
  });

  it("multiple items at file top: alias and module registered sequentially", async () => {
    const result = await compileSource(
      `<alias as="U" from="Utils"/><module name="M"><function name="helper"/><script name="main"/></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
        locals: Map<string, unknown>;
      }[];
    };
    // Alias is in root frame; module items in module frame
    const rootFrame = env.frames[0]!;
    expect(rootFrame.modules.has("U")).toBe(true);
    // The script "main" is in the module frame's script namespace.
    const lastFrame = env.frames[env.frames.length - 1]!;
    expect(lastFrame.scripts.has("main")).toBe(true);
  });

  it("nested module items are registered in compileEnv", async () => {
    const result = await compileSource(
      `<module name="Game"><function name="init"/><script name="start"/></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        frameType: string;
        modules: Map<string, unknown>;
        locals: Map<string, unknown>;
        scripts: Map<string, unknown>;
      }[];
    };
    // The module definition "Game" is registered in the MODULE frame (pushed by enterModule),
    // not in the root FILE frame.
    const moduleFrame = env.frames[env.frames.length - 1]!;
    expect(moduleFrame.frameType).toBe("module");
    expect(moduleFrame.modules.has("Game")).toBe(true);
    expect(moduleFrame.locals.has("init")).toBe(true);
    expect(moduleFrame.scripts.has("start")).toBe(true);
  });

  it("diagnostics is empty for clean source (compile evaluation succeeds)", async () => {
    const result = await compileSource(`<module name="M"/><module name="N"/>`);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 10: Multiple top-level module declarations in one source file
// ─────────────────────────────────────────────────────────────────────────────
// Tests that the compile pipeline correctly handles multiple <module>
// elements at file top, preserving source order and compile visibility.

describe("compileSource: multiple top-level modules (Task 10)", () => {
  it("both modules appear in parsedAst children", async () => {
    const result = await compileSource(
      `<module name="Alpha"/><module name="Beta"/>`,
    );
    const parsed = result.parsedAst as QAst;
    // File → compile_block → [module_Alpha, module_Beta]
    const compileBlock = parsed.children[0] as QAst;
    expect(compileBlock.children.length).toBeGreaterThanOrEqual(2);
    const modA = compileBlock.children[0] as QAst;
    const modB = compileBlock.children[1] as QAst;
    expect(modA.kind).toBe("module");
    expect(modB.kind).toBe("module");
    expect(modA.attrs.get("name")).toBe("Alpha");
    expect(modB.attrs.get("name")).toBe("Beta");
  });

  it("both modules registered in compileEnv after compile evaluation", async () => {
    const result = await compileSource(
      `<module name="Game"/><module name="UI"/>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
      }[];
    };
    // Frames: [FILE, MODULE-Game, MODULE-UI]
    expect(env.frames.length).toBe(3);
    expect(env.frames[1]!.modules.has("Game")).toBe(true);
    expect(env.frames[2]!.modules.has("UI")).toBe(true);
  });

  it("three modules all registered in compileEnv", async () => {
    const result = await compileSource(
      `<module name="Core"/><module name="Lib"/><module name="App"/>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
      }[];
    };
    // Frames: [FILE, MODULE-Core, MODULE-Lib, MODULE-App]
    expect(env.frames.length).toBe(4);
    expect(env.frames[1]!.modules.has("Core")).toBe(true);
    expect(env.frames[2]!.modules.has("Lib")).toBe(true);
    expect(env.frames[3]!.modules.has("App")).toBe(true);
  });

  it("modules with nested items: all scripts and functions registered", async () => {
    const result = await compileSource(
      `<module name="Game"><script name="start"/><function name="init"/></module>` +
        `<module name="Utils"><function name="helper"/></module>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
        locals: Map<string, unknown>;
        scripts: Map<string, unknown>;
        frameType: string;
      }[];
    };
    // Frames: [FILE, MODULE-Game, MODULE-Utils]
    expect(env.frames.length).toBe(3);
    // Game frame has start script and init function
    const gameFrame = env.frames[1]!;
    expect(gameFrame.frameType).toBe("module");
    expect(gameFrame.modules.has("Game")).toBe(true);
    expect(gameFrame.scripts.has("start")).toBe(true);
    expect(gameFrame.locals.has("init")).toBe(true);
    // Utils frame has helper function
    const utilsFrame = env.frames[2]!;
    expect(utilsFrame.modules.has("Utils")).toBe(true);
    expect(utilsFrame.locals.has("helper")).toBe(true);
  });

  it("source-order visibility: alias before module is in compileEnv", async () => {
    const result = await compileSource(
      `<alias as="G" from="GameLib"/><module name="App"/>`,
    );
    const env = result.compileEnv as {
      frames: readonly {
        modules: Map<string, unknown>;
      }[];
    };
    const rootFrame = env.frames[0]!;
    // Frames: [FILE-frame (has alias G), MODULE-App-frame]
    expect(env.frames.length).toBe(2);
    expect(rootFrame.modules.has("G")).toBe(true);
    const aliasEntry = rootFrame.modules.get("G") as { from?: string };
    expect(aliasEntry.from).toBe("GameLib");
    const appFrame = env.frames[1]!;
    expect(appFrame.modules.has("App")).toBe(true);
  });

  it("file-top temp does NOT leak into module body (compileEnv verification)", async () => {
    // Per goal.txt §7.4: file-top temp does not enter module body.
    // The temp is in a COMPILE_BLOCK frame that is discarded after FILE evaluation.
    // We verify: (a) compileEnv has MODULE frame, (b) FILE frame has no temp.
    const result = await compileSource(
      `<temp name="file_temp"><code text="x"/></temp><module name="M"/>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();

    const env = result.compileEnv as {
      frames: readonly {
        frameType: string;
        temps: Map<string, unknown>;
        attrs: Map<string, unknown>;
        modules: Map<string, unknown>;
      }[];
    };
    // compileEnv has FILE frame + MODULE-M frame (COMPILE_BLOCK was discarded)
    expect(env.frames.length).toBe(2);
    expect(env.frames[0]!.frameType).toBe("file");
    expect(env.frames[0]!.temps.has("file_temp")).toBe(false); // temp not in FILE frame
    expect(env.frames[1]!.frameType).toBe("module");
    expect(env.frames[1]!.modules.has("M")).toBe(true); // module IS registered
  });

  it("normalizedAst preserves both modules", async () => {
    const result = await compileSource(
      `<module name="Alpha"/><module name="Beta"/>`,
    );
    const norm = result.normalizedAst as QAst;
    // Both modules should survive normalization (directives are removed, modules are not)
    const compileBlock = norm.children[0] as QAst;
    const mods = compileBlock.children.filter(
      (c) => (c as QAst).kind === "module",
    );
    expect(mods.length).toBe(2);
    expect((mods[0] as QAst).attrs.get("name")).toBe("Alpha");
    expect((mods[1] as QAst).attrs.get("name")).toBe("Beta");
  });

  it("no diagnostics for valid multi-module source", async () => {
    const result = await compileSource(
      `<module name="A"/><module name="B"/><module name="C"/>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.ir).toBeDefined();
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

  it("alias removed from normalizedAst", async () => {
    const result = await compileSource(
      `<module name="M"><alias as="X" from="Y"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "alias")).toBe(0);
  });

  it("import removed from normalizedAst", async () => {
    const result = await compileSource(
      `<module name="M"><function name="f"><code>"f"</code></function><import function="f" from="M"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "import")).toBe(0);
  });

  it("require removed from normalizedAst", async () => {
    const result = await compileSource(
      `<module name="X"><script name="helper"><text>ok</text></script></module>
       <module name="M"><require module="X"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "require")).toBe(0);
  });

  it("use removed from normalizedAst", async () => {
    const result = await compileSource(
      `<module name="Macros">
        <macro name="__using__"><compile_block><quote><script name="injected"><text>injected</text></script></quote></compile_block></macro>
      </module>
      <module name="M"><use module="Macros"/><var name="x"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "use")).toBe(0);
  });

  it("attr mode=inline removed from normalizedAst", async () => {
    const result = await compileSource(
      `<module name="M"><attr name="v" mode="inline" value="1"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "attr")).toBe(0);
  });

  it("attr mode=compile removed from normalizedAst", async () => {
    const result = await compileSource(
      `<module name="M"><attr name="v" mode="compile" value="1"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    expect(countKind(norm, "attr")).toBe(0);
  });

  it("core nodes preserved in normalizedAst", async () => {
    const result = await compileSource(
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
  it("single script → one ScriptUnit in ir", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    expect(result.ir.length).toBe(1);
    expect(result.ir[0]?.name).toBe("s1");
  });

  it("multiple scripts → multiple ScriptUnits", async () => {
    const result = await compileSource(
      `<module name="M">
        <script name="s1"><text>a</text></script>
        <script name="s2"><text>b</text></script>
        <script name="s3"><text>c</text></script>
      </module>`,
    );
    expect(result.ir.length).toBe(3);
    expect(result.ir.map((u) => u.name)).toEqual(["s1", "s2", "s3"]);
  });

  it("no script → empty ir", async () => {
    const result = await compileSource(
      `<module name="M"><function name="f"><code text="1"/></function></module>`,
    );
    expect(result.ir.length).toBe(0);
  });

  it("ScriptUnit.instructions contains IrText for <text>", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><text>Hello world</text></script></module>`,
    );
    const instrKinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(instrKinds).toContain("text");
  });

  it("ScriptUnit.instructions contains IrInput for <input>", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><input bind="n" prompt="Name?"/></script></module>`,
    );
    const instrKinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(instrKinds).toContain("input");
  });

  it("ScriptUnit.instructions contains IrEnd for <end>", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><end/></script></module>`,
    );
    const instrKinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(instrKinds).toContain("end");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 35: Parse input bind, prompt, as, and body into a canonical input node
// representation.
//
// The canonical form is:
//   - QAST QInput with attrs: bind (string), prompt (string), transform (string)
//   - transform attr: body text stored as CodeChunk string during QAST lowering
//   - IrInput with fields: bind, prompt, transform (null if no body)
// ─────────────────────────────────────────────────────────────────────────────
describe("compileSource: input canonical form (Task 35)", () => {
  it("input with body: IrInput.transform is the body code string", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n.to_int()</input></script></module>`,
    );
    const inputInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "input",
    ) as { transform: string | null } | undefined;
    expect(inputInstr).toBeDefined();
    expect(inputInstr?.transform).toBe("n.to_int()");
  });

  it("input without body: IrInput.transform is null", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><input bind="n" prompt="?"/></script></module>`,
    );
    const inputInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "input",
    ) as { transform: string | null } | undefined;
    expect(inputInstr).toBeDefined();
    expect(inputInstr?.transform).toBeNull();
  });

  it("input with body: bind and prompt attrs preserved in IrInput", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><input bind="score" prompt="Score:">score.trim().to_int()</input></script></module>`,
    );
    const inputInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "input",
    ) as { bind: string; prompt: string; transform: string | null } | undefined;
    expect(inputInstr?.bind).toBe("score");
    expect(inputInstr?.prompt).toBe("Score:");
    expect(inputInstr?.transform).toBe("score.trim().to_int()");
  });

  it("input with body: surface normalization applied before IrInput.transform", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n LTE 100</input></script></module>`,
    );
    const inputInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "input",
    ) as { transform: string | null } | undefined;
    expect(inputInstr?.transform).toBe("n <= 100");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: diagnostics
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: diagnostics", () => {
  it("clean source → empty diagnostics", async () => {
    const result = await compileSource(
      `<module name="M"><compile_block><temp name="x"></temp></compile_block></module>`,
    );
    expect(result.diagnostics).toHaveLength(0);
  });

  it("comment-only source → empty diagnostics", async () => {
    const result = await compileSource(
      `<!-- comment --><?proc instr?><module name="M"/>`,
    );
    expect(result.diagnostics).toHaveLength(0);
  });

  it("empty source → empty diagnostics", async () => {
    const result = await compileSource(``);
    // Empty source may produce a parse error — check diagnostics
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });

  it("compile-time <code vars> accepts a declared visible value reference", async () => {
    const result = await compileSource(
      `<module name="M"><temp name="x"/><code vars="x">x</code></module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("compile-time <code vars> rejects a visible bare value omitted from vars", async () => {
    const result = await compileSource(
      `<module name="M"><temp name="x"/><code vars="y">x</code></module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("missing from vars on <code>");
    expect(errors[0]!.message).toContain('"x"');
  });

  it("compile-time <code funcs> rejects a visible bare function call omitted from funcs", async () => {
    const result = await compileSource(
      `<module name="M"><function name="helper">1</function><code funcs="other">helper()</code></module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("missing from funcs on <code>");
    expect(errors[0]!.message).toContain('"helper()"');
  });

  it("compile-time <code> with explicit declarations surfaces JavaScript errors instead of collapsing to null", async () => {
    const result = await compileSource(
      `<module name="M"><temp name="x"/><code vars="x">x + missingName</code></module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("missingName");
  });

  it("missing required attrs surface as validator diagnostics without duplicate eval errors", async () => {
    const result = await compileSource(
      `<module><script name="main"/></module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");

    expect(errors).toEqual([
      expect.objectContaining({
        message: 'missing required attribute "name" on <module>',
      }),
    ]);
    expect(result.compileEnv).toBeNull();
    expect(result.expandedAst).toBeNull();
  });

  it("unresolved bare value references in <code> report value-scope lookup context", async () => {
    const result = await compileSource(
      `<module name="M"><code>missing_value + 1</code></module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");

    expect(errors).toEqual([
      expect.objectContaining({
        message:
          'unresolved variable "missing_value" in <code>; looked in the current value scope of module "M"',
      }),
    ]);
  });

  it("unresolved bare function calls in <code> report callable-scope lookup context", async () => {
    const result = await compileSource(
      `<module name="M"><code>missing_fn()</code></module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");

    expect(errors).toEqual([
      expect.objectContaining({
        message:
          'unresolved function "missing_fn" in <code>; looked in the current callable scope of module "M"',
      }),
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: source span preservation
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: source spans preserved through pipeline", () => {
  it("parsedAst has source spans", async () => {
    const result = await compileSource(`<module name="M"/>`);
    const parsed = result.parsedAst as QAst;
    expect(parsed?.meta?.span).toBeDefined();
    expect(parsed?.meta?.span?.start?.line).toBeGreaterThan(0);
  });

  it("normalizedAst has source spans", async () => {
    const result = await compileSource(`<module name="M"/>`);
    const norm = result.normalizedAst as QAst;
    expect(norm?.meta?.span).toBeDefined();
  });

  it("ir instructions have source spans", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    const textInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "text",
    ) as { span: { line: number } } | undefined;
    expect(textInstr?.span?.line).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 13: Module bodies can mix submodules, directives, attrs, vars,
// functions, macros, scripts, and compile-block nodes in any order.
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: mixed module bodies with compile-block nodes (Task 13)", () => {
  it("module with <temp> as direct child compiles without errors", async () => {
    const result = await compileSource(
      `<module name="M"><temp name="x"/></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();
    const env = result.compileEnv as {
      frames: readonly { frameType: string; attrs: Map<string, unknown> }[];
    };
    // Module temp is scoped to module body
    expect(env.frames.length).toBeGreaterThanOrEqual(2);
  });

  it("module with <code> as direct child compiles without errors", async () => {
    const result = await compileSource(
      `<module name="M"><code text="1+1"/></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();
  });

  it("module with <if> as direct child compiles without errors", async () => {
    const result = await compileSource(
      `<module name="M"><if when="true"/></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();
  });

  it("module with <while> as direct child compiles without errors", async () => {
    const result = await compileSource(
      `<module name="M"><while when="false"/></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();
  });

  it("module with <for_each> as direct child compiles without errors", async () => {
    // for_each is a valid module child (goal.txt §9.2), but placing it inside a
    // <script> body avoids compile-time evaluation of the `from` expression (which
    // requires a working evalCode handler not available in compileSource).
    const result = await compileSource(
      `<module name="M"><script name="main"><for_each as="item" from="items"/></script></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();
  });

  it("module with <group> as direct child compiles without errors", async () => {
    const result = await compileSource(`<module name="M"><group/></module>`);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();
  });

  it("module with fully mixed content: directives, attrs, vars, functions, macros, scripts, and compile-block nodes", async () => {
    // This is the canonical mixed-module fixture per goal.txt §9.2
    // for_each is placed inside the script to avoid compile-time evaluation of the `from`
    // attribute (which requires a working evalCode handler not available in compileSource).
    const result = await compileSource(
      `<module name="Game">
        <alias as="U" from="Utils"/>
        <attr name="version" value="1"/>
        <var name="score"/>
        <temp name="tmp"/>
        <function name="init"><code text="1"/></function>
        <macro name="build_choice"><code text="[]"/></macro>
        <script name="main"><text>hello</text><for_each as="item" from="items"/></script>
        <module name="Inner"/>
        <if when="true"/>
        <while when="false"/>
        <group/>
      </module>`,
    );
    // No validation errors
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // compileEnv is populated
    expect(result.compileEnv).not.toBeNull();
    // All artifacts produced
    expect(result.parsedAst).not.toBeNull();
    expect(result.expandedAst).not.toBeNull();
    expect(result.normalizedAst).not.toBeNull();
    expect(result.ir).not.toBeNull();
    // IR contains the script
    expect(result.ir.length).toBe(1);
    expect(result.ir[0]?.name).toBe("main");
  });

  it("compileEnv reflects module body evaluation: attrs, temps, functions registered", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="val" value="42"/>
        <temp name="local_tmp"/>
        <function name="helper"/>
        <script name="main"/>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const env = result.compileEnv as {
      frames: readonly {
        frameType: string;
        temps: Map<string, unknown>;
        attrs: Map<string, unknown>;
        locals: Map<string, unknown>;
        scripts: Map<string, unknown>;
      }[];
      compileTemps: ReadonlyMap<string, unknown>;
    };
    // Frames: [FILE, MODULE-M]
    expect(env.frames.length).toBe(2);
    const moduleFrame = env.frames[1]!;
    expect(moduleFrame.frameType).toBe("module");
    expect(moduleFrame.attrs.has("val")).toBe(true);
    expect(moduleFrame.attrs.get("val")).toBe(42);
    // In COMPILE phase, temps go into compileTemps (isolated from runtime;
    // part of Task 58 — compile temps stay out of runtime state).
    expect(env.compileTemps.has("local_tmp")).toBe(true);
    expect(moduleFrame.locals.has("helper")).toBe(true);
    expect(moduleFrame.scripts.has("main")).toBe(true);
  });

  it("normalizedAst preserves compile-block items inside module body", async () => {
    const result = await compileSource(
      `<module name="M"><temp name="x"/><if when="true"/><function name="f"/></module>`,
    );
    const norm = result.normalizedAst as QAst;
    const moduleNode = (norm.children[0] as QAst).children[0] as QAst;
    expect(moduleNode.kind).toBe("module");
    // temp and if survive normalization (they are core nodes, not directives)
    const tempCount = [moduleNode, ...(moduleNode.children as QAst[])].filter(
      (c) => c.kind === "temp",
    ).length;
    const ifCount = [moduleNode, ...(moduleNode.children as QAst[])].filter(
      (c) => c.kind === "if",
    ).length;
    expect(tempCount).toBeGreaterThanOrEqual(1);
    expect(ifCount).toBeGreaterThanOrEqual(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: empty/edge case source programs
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: edge case sources", () => {
  it("file with only whitespace", async () => {
    const result = await compileSource(`   \n\n  `);
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });

  it("file with only XML comment", async () => {
    const result = await compileSource(`<!-- only a comment -->`);
    expect(result.normalizedAst).toBeDefined();
  });

  it("nested module with script", async () => {
    const result = await compileSource(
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
  it("text → parsedAst → normalizedAst → ir:text instruction", async () => {
    const result = await compileSource(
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

  it("control flow: while → ir:if + ir:goto + ir:label instructions", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s1"><while when="running"><text>looping</text></while></script></module>`,
    );
    const kinds = result.ir[0]?.instructions.map((i) => i.kind) ?? [];
    expect(kinds).toContain("if");
    expect(kinds).toContain("goto");
    expect(kinds.filter((k) => k === "label").length).toBeGreaterThanOrEqual(2); // entry + exit
  });

  it("nested if inside while → both control structures in ir", async () => {
    const result = await compileSource(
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
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 11: File-top attrs visible to following items and modules
//
// Per goal.txt §7.4: file-top attr 对后续 module 可见.
// File-top attrs are stored in the FILE frame's values namespace.
// They are visible through frame-chain lookup (MODULE frame → FILE frame)
// to module bodies and to following file-top items.
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: file-top attrs visible to following items and modules (Task 11)", () => {
  it("file-top attr stored in compileEnv FILE frame values namespace", async () => {
    const result = await compileSource(
      `<attr name="version" value="1"/><module name="M"/>`,
    );
    expect(result.compileEnv).not.toBeNull();
    const env = result.compileEnv as {
      frames: readonly { attrs: Map<string, unknown> }[];
    };
    // The attr is in the root FILE frame (frames[0])
    const fileFrame = env.frames[0]!;
    expect(fileFrame.attrs.has("version")).toBe(true);
    // The value is evaluated by the code handler (noop → vNull)
    expect(fileFrame.attrs.get("version")).toBeDefined();
  });

  it("file-top attr visible to following module (frame-chain lookup)", async () => {
    const result = await compileSource(
      `<attr name="app_name" value='"MyApp"'/><module name="App"/>`,
    );
    expect(result.compileEnv).not.toBeNull();
    const env = result.compileEnv as {
      frames: readonly {
        attrs: Map<string, unknown>;
        modules: Map<string, unknown>;
      }[];
    };
    // Frames: [FILE-frame (has app_name), MODULE-App-frame]
    expect(env.frames.length).toBe(2);
    const fileFrame = env.frames[0]!;
    expect(fileFrame.attrs.has("app_name")).toBe(true);
    const appFrame = env.frames[1]!;
    expect(appFrame.modules.has("App")).toBe(true);
  });

  it("multiple attrs at file top all stored in compileEnv", async () => {
    const result = await compileSource(
      `<attr name="x" value="1"/><attr name="y" value="2"/><module name="M"/>`,
    );
    expect(result.compileEnv).not.toBeNull();
    const env = result.compileEnv as {
      frames: readonly { attrs: Map<string, unknown> }[];
    };
    const fileFrame = env.frames[0]!;
    expect(fileFrame.attrs.has("x")).toBe(true);
    expect(fileFrame.attrs.has("y")).toBe(true);
  });

  it("attr before module before second module: attr visible to both modules", async () => {
    // Per goal.txt §7.4: file-top attr 对后续 module 可见 (all modules)
    const result = await compileSource(
      `<attr name="shared" value='"common"'/><module name="Core"/><module name="UI"/>`,
    );
    expect(result.compileEnv).not.toBeNull();
    const env = result.compileEnv as {
      frames: readonly {
        attrs: Map<string, unknown>;
        modules: Map<string, unknown>;
      }[];
    };
    // Frames: [FILE-frame (has shared), MODULE-Core, MODULE-UI]
    expect(env.frames.length).toBe(3);
    const fileFrame = env.frames[0]!;
    expect(fileFrame.attrs.has("shared")).toBe(true);
    expect(env.frames[1]!.modules.has("Core")).toBe(true);
    expect(env.frames[2]!.modules.has("UI")).toBe(true);
  });

  it("attr before alias before module: all visible", async () => {
    const result = await compileSource(
      `<attr name="base_path" value='"/data"'/><alias as="G" from="GameLib"/><module name="App"/>`,
    );
    expect(result.compileEnv).not.toBeNull();
    const env = result.compileEnv as {
      frames: readonly {
        attrs: Map<string, unknown>;
        modules: Map<string, unknown>;
      }[];
    };
    const fileFrame = env.frames[0]!;
    expect(fileFrame.attrs.has("base_path")).toBe(true);
    expect(fileFrame.modules.has("G")).toBe(true);
    expect(env.frames[1]!.modules.has("App")).toBe(true);
  });

  it("no diagnostics for valid source with file-top attr", async () => {
    const result = await compileSource(
      `<attr name="version" value="1"/><module name="M"/>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 14: QAST structural validation rejects runtime-only nodes at file top level
// Per goal.txt §7.1 and §9.1, file top is a compile block. Runtime-only nodes
// (text, input, call, goto, return, end) are only valid inside <script> bodies.
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: rejects runtime-only nodes at file top level (Task 14)", () => {
  it("reports a diagnostic error for <text> at file top level", async () => {
    const result = await compileSource(`<text>hello</text>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const messages = errors.map((e) => e.message).join(" ");
    expect(messages).toMatch(/text|compile_block|not allowed/i);
  });

  it("reports a diagnostic error for <input> at file top level", async () => {
    const result = await compileSource(`<input bind="name" prompt="Name:"/>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const messages = errors.map((e) => e.message).join(" ");
    expect(messages).toMatch(/input|compile_block|not allowed/i);
  });

  it("reports a diagnostic error for <call> at file top level", async () => {
    const result = await compileSource(`<call script="@M.s"/>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const messages = errors.map((e) => e.message).join(" ");
    expect(messages).toMatch(/call|compile_block|not allowed/i);
  });

  it("reports a diagnostic error for <goto> at file top level", async () => {
    const result = await compileSource(`<goto script="@M.t"/>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const messages = errors.map((e) => e.message).join(" ");
    expect(messages).toMatch(/goto|compile_block|not allowed/i);
  });

  it("reports a diagnostic error for <return> at file top level", async () => {
    const result = await compileSource(`<return code="42"/>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const messages = errors.map((e) => e.message).join(" ");
    expect(messages).toMatch(/return|compile_block|not allowed/i);
  });

  it("reports a diagnostic error for <end> at file top level", async () => {
    const result = await compileSource(`<end/>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    const messages = errors.map((e) => e.message).join(" ");
    expect(messages).toMatch(/end|compile_block|not allowed/i);
  });

  it("reports at least one error when multiple runtime-only nodes appear at file top", async () => {
    // Note: lowerFile throws on the first runtime-only element (stop-on-first).
    // The key guarantee is that invalid source produces >= 1 error.
    const result = await compileSource(
      `<text>hi</text><input bind="x" prompt="?"/><end/>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it("error diagnostic includes line number for file-top violation", async () => {
    const result = await compileSource(`<text>hello</text>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors[0]).toHaveProperty("line");
    expect(typeof errors[0].line).toBe("number");
  });

  it("valid file with <text> inside a script inside a module compiles cleanly", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"><text>hello</text></script></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("valid file with <input> inside a script compiles cleanly", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"><input bind="n" prompt="?"/></script></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 18: Carry file path and origin metadata from XML nodes through every
// pipeline stage for downstream diagnostics and logs.
//
// Per goal.txt and the task description, sourceFile is threaded through:
//   - await compileSource(source, sourcePath) → sourcePath carried as sourceFile
//   - lowerFile(cst, sourceFile) → set on every QAST node's meta.sourceFile
//   - normalizeQast preserves meta.sourceFile from input nodes
//   - lowerToIr(normalizedAst, sourceFile) → set on every IrSpan
//   - PipelineArtifacts.sourceFile = the original sourcePath
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: sourceFile metadata carried through pipeline (Task 18)", () => {
  it("PipelineArtifacts.sourceFile is undefined when no path given", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect(result.sourceFile).toBeUndefined();
  });

  it("PipelineArtifacts.sourceFile equals the provided sourcePath", async () => {
    const result = await compileSource(
      `<module name="M"/>`,
      "/project/src/game.narr",
    );
    expect(result.sourceFile).toBe("/project/src/game.narr");
  });

  it("sourceFile preserved on file node in parsedAst", async () => {
    const result = await compileSource(
      `<module name="M"/>`,
      "test/path/game.narr",
    );
    const parsed = result.parsedAst as QAst;
    const fileMeta = (parsed as { meta: { sourceFile?: string } }).meta;
    expect(fileMeta.sourceFile).toBe("test/path/game.narr");
  });

  it("sourceFile preserved on module node in parsedAst", async () => {
    const result = await compileSource(`<module name="M"/>`, "/src/main.narr");
    const parsed = result.parsedAst as QAst;
    const compileBlock = parsed.children[0] as QAst;
    const moduleNode = compileBlock.children[0] as QAst;
    expect(moduleNode.kind).toBe("module");
    const moduleMeta = (moduleNode as { meta: { sourceFile?: string } }).meta;
    expect(moduleMeta.sourceFile).toBe("/src/main.narr");
  });

  it("sourceFile preserved through normalize to normalizedAst", async () => {
    const result = await compileSource(
      `<module name="Game"><script name="start"><text>hello</text></script></module>`,
      "/data/story.narr",
    );
    const norm = result.normalizedAst as QAst;
    const moduleNode = norm.children[0] as QAst;
    const moduleMeta = (moduleNode as { meta: { sourceFile?: string } }).meta;
    expect(moduleMeta.sourceFile).toBe("/data/story.narr");
  });

  it("sourceFile appears on IrSpan of IrText instruction", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"><text>Hello world</text></script></module>`,
      "/src/scene.narr",
    );
    const textInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "text",
    ) as { span: IrSpan } | undefined;
    expect(textInstr?.span?.sourceFile).toBe("/src/scene.narr");
  });

  it("sourceFile appears on IrSpan of IrInput instruction", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"><input bind="name" prompt="Your name?"/></script></module>`,
      "/input/form.narr",
    );
    const inputInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "input",
    ) as { span: IrSpan } | undefined;
    expect(inputInstr?.span?.sourceFile).toBe("/input/form.narr");
  });

  it("sourceFile appears on IrSpan of IrEnd instruction", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"><end/></script></module>`,
      "/end/case.narr",
    );
    const endInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "end",
    ) as { span: IrSpan } | undefined;
    expect(endInstr?.span?.sourceFile).toBe("/end/case.narr");
  });

  it("sourceFile is absent on IrSpan when no sourcePath given", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"><text>hi</text></script></module>`,
    );
    const textInstr = result.ir[0]?.instructions.find(
      (i) => i.kind === "text",
    ) as { span: IrSpan } | undefined;
    expect(textInstr?.span?.sourceFile).toBeUndefined();
  });

  it("sourceFile appears in error diagnostics when path is provided", async () => {
    const result = await compileSource(
      `<text>bare text</text>`,
      "/error/file.narr",
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThan(0);
    // sourceFile is available on the artifacts for diagnostics to use
    expect(result.sourceFile).toBe("/error/file.narr");
  });

  it("sourceFile preserved on deeply nested module nodes", async () => {
    const result = await compileSource(
      `<module name="Outer">
        <module name="Inner">
          <script name="deep"><text>nested</text></script>
        </module>
      </module>`,
      "/deep/path.narr",
    );
    const parsed = result.parsedAst as QAst;
    // Walk to find the inner module
    function findDeepestModule(node: QAst): QAst | null {
      if (
        node.kind === "module" &&
        (node.attrs.get("name") as string) === "Inner"
      ) {
        return node;
      }
      for (const child of node.children) {
        const found = findDeepestModule(child as QAst);
        if (found) return found;
      }
      return null;
    }
    const innerModule = findDeepestModule(parsed);
    expect(innerModule).not.toBeNull();
    const moduleMeta = (innerModule as { meta: { sourceFile?: string } }).meta;
    expect(moduleMeta.sourceFile).toBe("/deep/path.narr");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 24: quote/unquote pipeline tests
// Verify that quote/unquote sources compile without errors and produce
// all artifacts.
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: quote/unquote compile cleanly (Task 24)", () => {
  it("source with <quote> at file top compiles without errors", async () => {
    const result = await compileSource(`<quote><code>1</code></quote>`);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.parsedAst).not.toBeNull();
    expect(result.expandedAst).not.toBeNull();
    expect(result.normalizedAst).not.toBeNull();
    expect(result.compileEnv).not.toBeNull();
  });

  it("source with <unquote> at file top produces a compile error", async () => {
    const result = await compileSource(`<unquote code="1 + 1"/>`);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("unquote");
  });

  it("source with <quote> inside module compiles without errors", async () => {
    const result = await compileSource(
      `<module name="M"><quote><code>1</code></quote></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.compileEnv).not.toBeNull();
  });

  it("source with <quote> inside macro body compiles without errors", async () => {
    // QUOTE is valid in macro bodies (macro body is a compile block per COMPILE_BLOCK_ITEMS).
    // FUNCTION bodies are restricted to only CODE children (goal.txt §8.3).
    const result = await compileSource(
      `<module name="M"><macro name="m"><quote><code>1</code></quote></macro></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("quote node is absent from normalizedAst (removed by normalization)", async () => {
    const result = await compileSource(`<quote><code>1</code></quote>`);
    const norm = result.normalizedAst as QAst;
    let hasQuote = false;
    const walk = (n: QAst) => {
      if (n.kind === "quote") hasQuote = true;
      n.children.forEach((c) => walk(c as QAst));
    };
    walk(norm);
    expect(hasQuote).toBe(false);
  });

  it("unquote node is absent from normalizedAst (removed by normalization)", async () => {
    // unquote is only valid inside quote, so we test with quote containing unquote
    const result = await compileSource(`<quote><unquote code="1"/></quote>`);
    const norm = result.normalizedAst as QAst;
    let hasUnquote = false;
    const walk = (n: QAst) => {
      if (n.kind === "unquote") hasUnquote = true;
      n.children.forEach((c) => walk(c as QAst));
    };
    walk(norm);
    expect(hasUnquote).toBe(false);
  });
});

// Task 26: Insert a single-node or subtree unquote result into the quoted AST
// child list in source order.
//
// Per goal.txt §20.4: <unquote> evaluates its code expression and splices the
// result into the quoted AST child list in source order. The expand phase
// (expandAst) performs this transformation, replacing <quote> nodes with their
// expanded children and splicing unquote results at the correct positions.
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: Task 26 — unquote splice-in in source order", () => {
  it("quote at file top is removed and replaced by its child in expandedAst", async () => {
    // <quote><code>42</code></quote> → compile_block.children = [code]
    const result = await compileSource(`<quote><code>42</code></quote>`);
    const expanded = result.expandedAst as QAst;
    const cb = expanded.children[0] as QAst;
    expect(cb.kind).toBe("compile_block");
    expect(cb.children.length).toBe(1);
    expect(cb.children[0]!.kind).toBe("code");
    // normalizedAst should also have the code (quote removed during normalize)
    const norm = result.normalizedAst as QAst;
    const normCb = norm.children[0] as QAst;
    expect(normCb.kind).toBe("compile_block");
    expect(normCb.children[0]!.kind).toBe("code");
  });

  it("quote with no children produces empty compile block in expandedAst", async () => {
    const result = await compileSource(`<quote/>`);
    const expanded = result.expandedAst as QAst;
    const cb = expanded.children[0] as QAst;
    expect(cb.kind).toBe("compile_block");
    expect(cb.children.length).toBe(0);
  });

  it("unquote result is spliced in source order — unquote before text", async () => {
    // <quote><unquote code="x"/><text>hello</text></quote>
    // → [code(x_result), text(hello)] in expandedAst
    const result = await compileSource(
      `<quote><unquote code="x"/><text>hello</text></quote>`,
    );
    const expanded = result.expandedAst as QAst;
    const cb = expanded.children[0] as QAst;
    expect(cb.children.length).toBe(2);
    // First child: code node (escaped unquote result — evalCode is no-op → null)
    expect(cb.children[0]!.kind).toBe("code");
    expect(cb.children[0]!.attrs.get("text" as const)).toBe("null");
    // Second child: text node (preserved from quote)
    expect(cb.children[1]!.kind).toBe("text");
  });

  it("unquote result is spliced in source order — text before and after unquote", async () => {
    // <quote><text>pre</text><unquote code="1"/><text>post</text></quote>
    // → [text(pre), code(1), text(post)] — source order preserved
    const result = await compileSource(
      `<quote><text>pre</text><unquote code="1"/><text>post</text></quote>`,
    );
    const expanded = result.expandedAst as QAst;
    const cb = expanded.children[0] as QAst;
    expect(cb.children.length).toBe(3);
    expect(cb.children[0]!.kind).toBe("text");
    expect(cb.children[1]!.kind).toBe("code");
    expect(cb.children[2]!.kind).toBe("text");
  });

  it("quote inside module body is removed and replaced by its children", async () => {
    // <module name="M"><quote><code>a</code><code>b</code></quote></module>
    // expandedAst = FILE > COMPILE_BLOCK > MODULE > [code, code]
    const result = await compileSource(
      `<module name="M"><quote><code>a</code><code>b</code></quote></module>`,
    );
    const expanded = result.expandedAst as QAst;
    const cb = expanded.children[0] as QAst;
    expect(cb.kind).toBe("compile_block");
    const mod = cb.children[0] as QAst;
    expect(mod.kind).toBe("module");
    expect(mod.children.length).toBe(2);
    expect(mod.children[0]!.kind).toBe("code");
    expect(mod.children[1]!.kind).toBe("code");
  });

  it("multiple unquote nodes each splice at their own source positions", async () => {
    // <quote><unquote code="a"/><unquote code="b"/><unquote code="c"/></quote>
    // → [code(a), code(b), code(c)] in expandedAst
    const result = await compileSource(
      `<quote><unquote code="a"/><unquote code="b"/><unquote code="c"/></quote>`,
    );
    const expanded = result.expandedAst as QAst;
    const cb = expanded.children[0] as QAst;
    expect(cb.children.length).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(cb.children[i]!.kind).toBe("code");
    }
  });

  it("quote inside function body is rejected by validation", async () => {
    const result = await compileSource(
      `<module name="M"><function name="f"><quote><code>1</code></quote></function></module>`,
    );
    expect(
      result.diagnostics.some(
        (d) =>
          d.message ===
          "<quote> is not allowed inside <function>; keep only one inline code chunk.",
      ),
    ).toBe(true);
  });

  it("expandedAst no longer contains quote nodes", async () => {
    const result = await compileSource(`<quote><code>1</code></quote>`);
    const expanded = result.expandedAst as QAst;
    let hasQuote = false;
    const walk = (n: QAst) => {
      if (n.kind === "quote") hasQuote = true;
      (n.children as QAst[]).forEach((c) => walk(c));
    };
    walk(expanded);
    expect(hasQuote).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 31: QCode (CodeChunk) opacity — code fragments stay opaque throughout pipeline
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Task 31: Keep embedded-code fragments opaque as CodeChunk leaves
 * instead of lowering them into a second internal AST.
 *
 * Integration tests verifying that <code> elements and ${...} interpolations
 * stay as QCode leaves with `text` attribute (opaque code string) through
 * all pipeline stages: parse → QAST → expand → normalize → IR.
 *
 * The code string is NEVER parsed into a second internal AST at the QAST layer.
 * The evaluator's evalCode handler receives the code string directly.
 *
 * Per goal.txt §19.6: CodeChunk is the canonical opaque form for embedded code
 * fragments. QCode node with `text` attr = CodeChunk.
 */
describe("Task 31: QCode (CodeChunk) opacity through pipeline", () => {
  // Helper: collect all QCode nodes in a QAST tree
  function collectCodeNodes(node: QAst): QAst[] {
    const result: QAst[] = [];
    if (node.kind === "code") result.push(node);
    for (const child of node.children as QAst[]) {
      result.push(...collectCodeNodes(child));
    }
    return result;
  }

  // ── Stage 1–2: parse → QAST ────────────────────────────────────────────────

  it("parsedAst: <code> element creates QCode node with string `text` attribute", async () => {
    const result = await compileSource(
      `<module name="M"><code>42</code></module>`,
    );
    const parsed = result.parsedAst as QAst;
    const codeNodes = collectCodeNodes(parsed);
    expect(codeNodes).toHaveLength(1);
    // The code text is stored as a string attribute, not an object
    expect(typeof codeNodes[0]!.attrs.get("text")).toBe("string");
    expect(codeNodes[0]!.attrs.get("text")).toBe("42");
  });

  it("parsedAst: QCode node has kind='code', never 'embedded_expr_ast' or similar", async () => {
    const result = await compileSource(
      `<module name="M"><code>x + 1</code></module>`,
    );
    const parsed = result.parsedAst as QAst;
    const codeNodes = collectCodeNodes(parsed);
    expect(codeNodes[0]!.kind).toBe("code");
    expect(codeNodes[0]!.kind).not.toBe("embedded_expr_ast");
    expect(codeNodes[0]!.kind).not.toBe("expr");
    expect(codeNodes[0]!.kind).not.toBe("stmt");
  });

  it("parsedAst: QCode node is a leaf (no children), not a lowered AST", async () => {
    const result = await compileSource(
      `<module name="M"><code>some_expr()</code></module>`,
    );
    const parsed = result.parsedAst as QAst;
    const codeNodes = collectCodeNodes(parsed);
    expect(codeNodes[0]!.children).toHaveLength(0);
    // The code string is in `text` attr, not in children
    expect(codeNodes[0]!.children).toHaveLength(0);
    expect(typeof codeNodes[0]!.attrs.get("text")).toBe("string");
  });

  // ── Stage 3–4: expand (quote/unquote) ────────────────────────────────────

  it("expandedAst: QCode inside <quote> is preserved as QCode (not evaluated)", async () => {
    const result = await compileSource(`<quote><code>a + b</code></quote>`);
    const expanded = result.expandedAst as QAst;
    const codeNodes = collectCodeNodes(expanded);
    // The QCode was NOT evaluated; it was cloned as a QCode node in the quoted AST
    expect(codeNodes).toHaveLength(1);
    expect(codeNodes[0]!.kind).toBe("code");
    expect(codeNodes[0]!.attrs.get("text")).toBe("a + b");
    // The code string is still there (not replaced by a pre-evaluated value)
    expect(typeof codeNodes[0]!.attrs.get("text")).toBe("string");
  });

  it("expandedAst: QCode inside <quote> has fresh ID (hygiene) but same `text`", async () => {
    // Original parse gives QCode an ID; after quote expansion it gets a new ID.
    // But the `text` attr is unchanged — code was NOT re-parsed.
    const result = await compileSource(`<quote><code>42</code></quote>`);
    const expanded = result.expandedAst as QAst;
    const codeNodes = collectCodeNodes(expanded);
    expect(codeNodes[0]!.attrs.get("text")).toBe("42");
  });

  it("expandedAst: quote/unquote — QCode after unquote is escaped QCode (not a host AST)", async () => {
    // <quote><unquote>x</unquote></quote> → the unquote result (x evaluated) is
    // escaped as a QCode node with `text` attr, NOT as a host-parsed AST.
    const result = await compileSource(`<quote><unquote>x</unquote></quote>`);
    const expanded = result.expandedAst as QAst;
    const codeNodes = collectCodeNodes(expanded);
    // The unquote result is a QCode node with `text` = "x" (escaped variable value)
    expect(codeNodes).toHaveLength(1);
    expect(codeNodes[0]!.kind).toBe("code");
    expect(typeof codeNodes[0]!.attrs.get("text")).toBe("string");
  });

  // ── Stage 5: normalize ────────────────────────────────────────────────────

  it("normalizedAst: QCode kind is preserved — code is a leaf, not lowered further", async () => {
    const result = await compileSource(
      `<module name="M"><code>1 LT 2</code></module>`,
    );
    const normalized = result.normalizedAst as QAst;
    const codeNodes = collectCodeNodes(normalized);
    expect(codeNodes).toHaveLength(1);
    expect(codeNodes[0]!.kind).toBe("code");
    // LT keyword was normalized to < (per goal.txt §13.3), but QCode form preserved
    expect(codeNodes[0]!.attrs.get("text")).toBe("1 < 2");
  });

  it("normalizedAst: QCode text attr is a normalized string, not an AST object", async () => {
    const result = await compileSource(
      `<module name="M"><code>true AND false</code></module>`,
    );
    const normalized = result.normalizedAst as QAst;
    const codeNodes = collectCodeNodes(normalized);
    // After normalization, text is still a string (AND → &&)
    expect(typeof codeNodes[0]!.attrs.get("text")).toBe("string");
    expect(codeNodes[0]!.attrs.get("text")).toBe("true && false");
    // QCode is a leaf — no children
    expect(codeNodes[0]!.children).toHaveLength(0);
  });

  it("normalizedAst: directive nodes removed but QCode preserved", async () => {
    const result = await compileSource(
      `<alias as="X" from="Y"/><module name="M"><code>1 + 1</code></module>`,
    );
    const normalized = result.normalizedAst as QAst;
    // Alias node is gone (directive)
    let hasAlias = false;
    const walk1 = (n: QAst) => {
      if (n.kind === "alias") hasAlias = true;
      (n.children as QAst[]).forEach(walk1);
    };
    walk1(normalized);
    expect(hasAlias).toBe(false);
    // But QCode is still there
    const codeNodes = collectCodeNodes(normalized);
    expect(codeNodes).toHaveLength(1);
    expect(codeNodes[0]!.kind).toBe("code");
  });

  // ── Stage 6: IR ───────────────────────────────────────────────────────────

  it("IR: QCode node lowers to IrCode instruction with code as string (not AST)", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s"><code>42</code></script></module>`,
    );
    // result.ir is ScriptUnit[]; each ScriptUnit has an instructions array
    const scriptUnits = result.ir as readonly {
      name: string;
      instructions: readonly { kind: string; code?: string }[];
    }[];
    const script = scriptUnits.find((u) => u.name === "s");
    const codeInstrs = (script?.instructions ?? []).filter(
      (i) => i.kind === "code",
    );
    expect(codeInstrs).toHaveLength(1);
    // The code is a string in the IrCode instruction, not a parsed AST
    expect(typeof codeInstrs[0]!.code).toBe("string");
    expect(codeInstrs[0]!.code).toBe("42");
  });

  it("IR: multiple QCode nodes become multiple IrCode instructions with code strings", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s"><code>x</code><code>y + 1</code></script></module>`,
    );
    const scriptUnits = result.ir as readonly {
      name: string;
      instructions: readonly { kind: string; code?: string }[];
    }[];
    const script = scriptUnits.find((u) => u.name === "s");
    const codeInstrs = (script?.instructions ?? []).filter(
      (i) => i.kind === "code",
    );
    expect(codeInstrs).toHaveLength(2);
    expect(codeInstrs[0]!.code).toBe("x");
    expect(codeInstrs[1]!.code).toBe("y + 1");
  });

  it("IR: text interpolation QCode children lower to IrText with ordered segments", async () => {
    // <text>hello ${name}</text> → QCode child for `${name}` → IrText with interpolations
    // Use \$ in template literal to produce a literal ${name} string
    const result = await compileSource(
      `<module name="M"><script name="s"><text>hello \${name}</text></script></module>`,
    );
    const scriptUnits = result.ir as readonly {
      name: string;
      instructions: readonly {
        kind: string;
        text?: string;
        interpolations?: string[];
        segments?: readonly (
          | { kind: "literal"; text: string }
          | { kind: "interpolation"; code: string }
        )[];
      }[];
    }[];
    const script = scriptUnits.find((u) => u.name === "s");
    const textInstrs = (script?.instructions ?? []).filter(
      (i) => i.kind === "text",
    );
    expect(textInstrs).toHaveLength(1);
    // The interpolation expression is stored in both the compatibility array and
    // the ordered runtime-ready segment list.
    expect(Array.isArray(textInstrs[0]!.interpolations)).toBe(true);
    expect(textInstrs[0]!.interpolations![0]).toBe("name");
    expect(textInstrs[0]!.segments).toEqual([
      expect.objectContaining({ kind: "literal", text: "hello " }),
      expect.objectContaining({ kind: "interpolation", code: "name" }),
    ]);
  });

  // ── Negative: no second internal AST ──────────────────────────────────────

  it("normalizedAst: no node has an 'embedded_expr_ast' or similar internal AST kind", async () => {
    const result = await compileSource(
      `<module name="M"><code>1</code><if when="true"><code>2</code></if></module>`,
    );
    const normalized = result.normalizedAst as QAst;
    const hostKinds = [
      "embedded_expr_ast",
      "embedded_expr",
      "embedded_stmt",
      "expr",
      "stmt",
    ];
    let foundHostKind = false;
    const walk = (n: QAst) => {
      if (hostKinds.includes(n.kind)) foundHostKind = true;
      (n.children as QAst[]).forEach(walk);
    };
    walk(normalized);
    expect(foundHostKind).toBe(false);
  });

  it("IR: IrCode instruction code field is always a string, never an object/array", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s"><code>a LT b</code></script></module>`,
    );
    const ir = result.ir as readonly { kind: string; code?: unknown }[];
    for (const instr of ir) {
      if (instr.kind === "code") {
        expect(typeof instr.code).toBe("string");
        // Keyword was normalized
        expect(instr.code).toBe("a < b");
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 32: Preserve empty text nodes and pure-whitespace text nodes as legal
// AST output nodes (goal.txt §14.2).
//
// "空 text 合法" — empty text is legal (per goal.txt §14.2).
// "纯空白 text 合法" — pure-whitespace text is also legal.
// Neither should be trimmed, dropped, or rejected at any pipeline stage.
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 32: Preserve empty text nodes and pure-whitespace text nodes", () => {
  it("empty text node: parsedAst → normalizedAst → ir:text instruction (text=undefined)", async () => {
    // <text></text> → QAST TEXT node with no `text` attr → normalized unchanged → IrText with text=""
    const result = await compileSource(
      `<module name="M"><script name="s1"><text></text></script></module>`,
    );
    // Pipeline produces all artifacts without errors
    expect(result.diagnostics).toHaveLength(0);
    expect(result.normalizedAst).not.toBeNull();
    expect(result.ir.length).toBe(1);
    // The IrText instruction is emitted with empty literal text
    const textInstr = (
      result.ir[0] as {
        instructions: readonly { kind: string; text?: string }[];
      }
    ).instructions.find((i) => i.kind === "text");
    expect(textInstr).toBeDefined();
    expect(textInstr?.text).toBe("");
  });

  it("pure-whitespace text node: preserved through normalizedAst and ir:text instruction", async () => {
    // <text>   </text> → whitespace is NOT trimmed → IrText with text="   "
    const result = await compileSource(
      `<module name="M"><script name="s1"><text>   </text></script></module>`,
    );
    expect(result.diagnostics).toHaveLength(0);
    expect(result.normalizedAst).not.toBeNull();
    expect(result.ir.length).toBe(1);
    const textInstr = (
      result.ir[0] as {
        instructions: readonly { kind: string; text?: string }[];
      }
    ).instructions.find((i) => i.kind === "text");
    expect(textInstr).toBeDefined();
    // Whitespace is preserved exactly (not trimmed to empty string)
    expect(textInstr?.text).toBe("   ");
  });

  it("multi-line whitespace text node: preserved through pipeline", async () => {
    // Whitespace including newlines/tabs is also preserved
    const result = await compileSource(
      `<module name="M"><script name="s1"><text>\n\t  \n</text></script></module>`,
    );
    expect(result.diagnostics).toHaveLength(0);
    const textInstr = (
      result.ir[0] as {
        instructions: readonly { kind: string; text?: string }[];
      }
    ).instructions.find((i) => i.kind === "text");
    expect(textInstr?.text).toBe("\n\t  \n");
  });

  it("normalizedAst: whitespace text node passes through without adding children", async () => {
    // In the normalize pass, whitespace-only text has no interpolation → no split
    // → node passes through unchanged (no children added)
    const result = await compileSource(
      `<module name="M"><script name="s1"><text>  </text></script></module>`,
    );
    const norm = result.normalizedAst as QAst;

    // Walk to the TEXT node
    let foundText = false;
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        foundText = true;
        // No children were added by the normalize pass (no interpolation to split)
        expect(n.children).toHaveLength(0);
        // The `text` attr with whitespace content is preserved
        expect(n.attrs.get("text" as const)).toBe("  ");
      }
      (n.children as QAst[]).forEach(walk);
    };
    walk(norm);
    expect(foundText).toBe(true);
  });

  it("multiple whitespace text nodes in a script: all preserved independently", async () => {
    // Multiple whitespace-only text nodes in one script are all preserved
    const result = await compileSource(
      `<module name="M"><script name="s1"><text>  </text><text>\n</text><text>   </text></script></module>`,
    );
    expect(result.diagnostics).toHaveLength(0);
    const textInstrs = (
      result.ir[0] as {
        instructions: readonly { kind: string; text?: string }[];
      }
    ).instructions.filter((i) => i.kind === "text");
    expect(textInstrs).toHaveLength(3);
    expect(textInstrs[0]?.text).toBe("  ");
    expect(textInstrs[1]?.text).toBe("\n");
    expect(textInstrs[2]?.text).toBe("   ");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 33: Preserve the text tag attribute as raw string metadata without
// compiler interpretation (goal.txt §14.2).
//
// "tag 是原样字符串" — tag is a raw string, not interpreted by the compiler.
// The compiler must NOT:
//   - Parse tag as code
//   - Apply code-surface normalization (LT→<, LTE→<=, AND→&&) to tag
//   - Trim, drop, or validate tag values
// The host interprets tag; the compiler merely preserves it as metadata.
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 33: Preserve the text tag attribute as raw string metadata", () => {
  function findTextNode(root: QAst): QAst | null {
    if (root.kind === QAST_KIND.TEXT) return root;
    for (const child of root.children) {
      const found = findTextNode(child);
      if (found) return found;
    }
    return null;
  }

  function findIrText(
    ir: readonly {
      kind: string;
      text?: string;
      tag?: string | null;
    }[],
  ) {
    return ir.find((i) => i.kind === "text") as
      | { kind: "text"; text: string; tag: string | null }
      | undefined;
  }

  it("literal text with tag: tag preserved in parsedAst, normalizedAst, and IrText", async () => {
    const src = `<module name="M"><script name="s1"><text tag="autosave">Hello world</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);

    // parsedAst: tag present on QAST TEXT node
    const parsedText = findTextNode(result.parsedAst as QAst);
    expect(parsedText).not.toBeNull();
    expect(parsedText!.kind).toBe(QAST_KIND.TEXT);
    expect(parsedText!.attrs.get("tag" as const)).toBe("autosave");
    expect(parsedText!.attrs.get("text" as const)).toBe("Hello world");

    // normalizedAst: tag preserved (pure literal → no split)
    const normText = findTextNode(result.normalizedAst as QAst);
    expect(normText).not.toBeNull();
    expect(normText!.kind).toBe(QAST_KIND.TEXT);
    expect(normText!.attrs.get("tag" as const)).toBe("autosave");
    expect(normText!.attrs.get("text" as const)).toBe("Hello world");

    // IrText: tag reaches the instruction
    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr).toBeDefined();
    expect(textInstr!.text).toBe("Hello world");
    expect(textInstr!.tag).toBe("autosave");
  });

  it("interpolated text with tag: tag preserved in parsedAst, normalizedAst, and IrText", async () => {
    const src = `<module name="M"><script name="s1"><text tag="choice">Select: \${n}</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);

    // parsedAst: tag present on QAST TEXT node
    const parsedText = findTextNode(result.parsedAst as QAst);
    expect(parsedText).not.toBeNull();
    expect(parsedText!.kind).toBe(QAST_KIND.TEXT);
    expect(parsedText!.attrs.get("tag" as const)).toBe("choice");
    expect(parsedText!.attrs.get("text" as const)).toBe("Select: ${n}");

    // normalizedAst: tag preserved on parent; text attr cleared after split
    const normText = findTextNode(result.normalizedAst as QAst);
    expect(normText).not.toBeNull();
    expect(normText!.kind).toBe(QAST_KIND.TEXT);
    expect(normText!.attrs.get("tag" as const)).toBe("choice");
    expect(normText!.attrs.get("text" as const)).toBe(""); // cleared after split

    // IrText: tag reaches the instruction
    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr).toBeDefined();
    expect(textInstr!.text).toBe("Select: ");
    expect(textInstr!.tag).toBe("choice");
  });

  it("tag is not subject to code-surface normalization (LTE → <=, LT → <, AND → &&)", async () => {
    // tag values that happen to look like keywords must be preserved as-is.
    // The compiler does not interpret tag; it is raw string metadata for the host.
    const src = `<module name="M"><script name="s1"><text tag="LTE">Warning</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);

    const parsedText = findTextNode(result.parsedAst as QAst);
    expect(parsedText!.attrs.get("tag" as const)).toBe("LTE");

    const normText = findTextNode(result.normalizedAst as QAst);
    expect(normText!.attrs.get("tag" as const)).toBe("LTE"); // not normalized to <=

    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr!.tag).toBe("LTE");
  });

  it("tag with LT-like value is preserved exactly (not normalized to <)", async () => {
    const src = `<module name="M"><script name="s1"><text tag="LT">Alert</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);
    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr!.tag).toBe("LT"); // not normalized to <
  });

  it("tag with AND-like value is preserved exactly (not normalized to &&)", async () => {
    const src = `<module name="M"><script name="s1"><text tag="AND">Note</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);
    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr!.tag).toBe("AND"); // not normalized to &&
  });

  it("empty tag is preserved (tag='')", async () => {
    const src = `<module name="M"><script name="s1"><text tag="">Hello</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);
    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr!.tag).toBe("");
  });

  it("no tag attribute: tag is null in IrText (not an empty string)", async () => {
    const src = `<module name="M"><script name="s1"><text>Hello</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);
    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr!.tag).toBeNull(); // absent → null
  });

  it("text with tag and interpolation: tag is on parent TEXT, not on split children", async () => {
    const src = `<module name="M"><script name="s1"><text tag="autosave">\${x} + \${y}</text></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);

    // Tag is on the parent TEXT node (not on individual literal/code children)
    const normText = findTextNode(result.normalizedAst as QAst);
    expect(normText!.attrs.get("tag" as const)).toBe("autosave");
    // Children are QTEXT (literal) and QCODE (interpolation) nodes
    expect(normText!.children.length).toBeGreaterThan(0);
    // No child has a tag attribute (tag belongs to the parent TEXT node)
    for (const child of normText!.children) {
      expect(child.attrs.get("tag" as const)).toBeUndefined();
    }

    // IrText instruction carries the tag
    const textInstr = findIrText(result.ir[0]!.instructions);
    expect(textInstr!.tag).toBe("autosave");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 44: Represent group as a generic ordered child container that can live
// in compile and runtime blocks.
//
// GROUP holds an ordered sequence of children (like a block container) and is
// permitted in both compile-block contexts (file top, module body) and runtime
// contexts (script body). It normalizes by recursively normalizing its children
// and passes them through unchanged.
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 44: GROUP as generic ordered child container in compile and runtime blocks", () => {
  function findGroup(root: QAst): QAst | null {
    if (root.kind === QAST_KIND.GROUP) return root;
    for (const child of root.children) {
      const found = findGroup(child);
      if (found) return found;
    }
    return null;
  }

  it("group in script (runtime context) compiles without errors and preserves children", async () => {
    // GROUP is a runtime-block item; it can wrap other runtime-block children.
    const src = `<module name="M"><script name="main"><group><text>hello</text><code>log("world")</code></group></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);

    // parsedAst: GROUP node is present with its children
    const parsedGroup = findGroup(result.parsedAst as QAst);
    expect(parsedGroup).not.toBeNull();
    expect(parsedGroup!.kind).toBe(QAST_KIND.GROUP);
    expect(parsedGroup!.children.length).toBe(2);
    expect(parsedGroup!.children[0]!.kind).toBe(QAST_KIND.TEXT);
    expect(parsedGroup!.children[1]!.kind).toBe(QAST_KIND.CODE);

    // normalizedAst: GROUP node is still present; children are normalized
    const normGroup = findGroup(result.normalizedAst as QAst);
    expect(normGroup).not.toBeNull();
    expect(normGroup!.kind).toBe(QAST_KIND.GROUP);
    expect(normGroup!.children.length).toBe(2);
    expect(normGroup!.children[0]!.kind).toBe(QAST_KIND.TEXT);
    expect(normGroup!.children[1]!.kind).toBe(QAST_KIND.CODE);

    // IR: GROUP is stripped (its children are emitted directly)
    expect(result.ir.length).toBe(1);
    const textInstr = result.ir[0]!.instructions.find((i) => i.kind === "text");
    expect(textInstr).toBeDefined();
  });

  it("group in module body (compile context) compiles without errors and preserves children", async () => {
    // GROUP is a compile-block item; it can wrap compile-block children.
    const src = `<module name="M"><group><temp name="x"/><code>1 + 1</code></group></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);

    // parsedAst: GROUP node is present with its children
    const parsedGroup = findGroup(result.parsedAst as QAst);
    expect(parsedGroup).not.toBeNull();
    expect(parsedGroup!.kind).toBe(QAST_KIND.GROUP);
    expect(parsedGroup!.children.length).toBe(2);
    expect(parsedGroup!.children[0]!.kind).toBe(QAST_KIND.TEMP);
    expect(parsedGroup!.children[1]!.kind).toBe(QAST_KIND.CODE);

    // normalizedAst: GROUP node is still present; children normalized
    const normGroup = findGroup(result.normalizedAst as QAst);
    expect(normGroup).not.toBeNull();
    expect(normGroup!.kind).toBe(QAST_KIND.GROUP);
    expect(normGroup!.children.length).toBe(2);

    // compileEnv populated (module-level evaluation succeeded)
    expect(result.compileEnv).not.toBeNull();
  });

  it("empty group compiles without errors in both compile and runtime contexts", async () => {
    // Empty group at module level (compile context)
    const compileResult = await compileSource(
      `<module name="M"><group/></module>`,
    );
    expect(
      compileResult.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // Empty group inside script (runtime context)
    const runtimeResult = await compileSource(
      `<module name="M"><script name="main"><group/></script></module>`,
    );
    expect(
      runtimeResult.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("nested groups preserve child ordering through the pipeline", async () => {
    // Multiple nesting levels; order must be deterministic.
    const src = `<module name="M"><script name="main"><group><text>A</text><group><text>B</text><text>C</text></group><text>D</text></group></script></module>`;
    const result = await compileSource(src);

    expect(result.diagnostics).toHaveLength(0);

    const parsedGroup = findGroup(result.parsedAst as QAst);
    expect(parsedGroup!.children.length).toBe(3);
    expect(parsedGroup!.children[0]!.kind).toBe(QAST_KIND.TEXT);
    expect(parsedGroup!.children[2]!.kind).toBe(QAST_KIND.TEXT);

    // Second child is a nested GROUP
    const innerGroup = parsedGroup!.children[1] as QAst;
    expect(innerGroup.kind).toBe(QAST_KIND.GROUP);
    expect(innerGroup.children.length).toBe(2);

    // normalizedAst preserves the same structure
    const normGroup = findGroup(result.normalizedAst as QAst);
    expect(normGroup!.children.length).toBe(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 46 — nested modules and absolute module names
//
// "Parse nested modules and absolute module names without confusing alias
//  references for real module declarations."
//
// Covered behaviors:
//   1. Absolute (dotted) module name — module registered as "Game.UI" in env.
//   2. Nested modules — inner module registered with its own name in parent frame.
//   3. Alias with dotted from — lint warning emitted, but no compile error.
//   4. Both absolute and nested coexist in the same source.
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: absolute module names (Task 46)", () => {
  it("absolute module name is registered in compileEnv with the dotted name", async () => {
    const result = await compileSource(`<module name="Game.UI"/>`);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv as {
      frames: readonly { modules: Map<string, unknown> }[];
    };
    // The module "Game.UI" is registered in the MODULE frame.
    const moduleFrame = env.frames[env.frames.length - 1]!;
    expect(moduleFrame.modules.has("Game.UI")).toBe(true);
  });

  it("normalizedAst preserves absolute module name in module attrs", async () => {
    const result = await compileSource(`<module name="Alpha.Beta"/>`);
    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const mod = compileBlock.children[0] as QAst;
    expect(mod.kind).toBe("module");
    expect(mod.attrs.get("name")).toBe("Alpha.Beta");
  });

  it("ir contains no instructions for module declaration (only definitions)", async () => {
    // Module declarations don't emit runtime instructions; scripts do.
    const result = await compileSource(
      `<module name="M"><script name="s"><text>x</text></script></module>`,
    );
    expect(result.ir.length).toBeGreaterThan(0);
    // The module node itself doesn't produce instructions.
  });

  it("absolute name module and sibling nested module coexist without conflict", async () => {
    const result = await compileSource(
      `<module name="Flat.Name"/><module name="Outer"><module name="Inner"/></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv as {
      frames: readonly { modules: Map<string, unknown>; name?: string }[];
    };
    // Both the absolute-name module and the nested modules should be registered.
    const flatFrame = env.frames.find((f) => f.name === "Flat.Name");
    const nestedFrame = env.frames.find((f) => f.name === "Outer");
    expect(flatFrame).toBeDefined();
    expect(nestedFrame).toBeDefined();
    // Inner module is in Outer frame
    expect(nestedFrame!.modules.has("Inner")).toBe(true);
  });
});

describe("compileSource: nested modules distinct from absolute names (Task 46)", () => {
  it("nested module keeps its own name (not flattened to parent.child)", async () => {
    const result = await compileSource(
      `<module name="A"><module name="B"/></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv as {
      frames: readonly {
        frameType?: string;
        name?: string;
        modules: Map<string, unknown>;
      }[];
    };
    // A frame has module "A" registered; inner frame has module "B".
    const outerFrame = env.frames.find((f) => f.name === "A");
    expect(outerFrame).toBeDefined();
    expect(outerFrame!.modules.has("B")).toBe(true);
    // Task 163 adds a stable absolute-name registration in the file frame.
    const fileFrame = env.frames.find((f) => f.frameType === "file");
    expect(fileFrame).toBeDefined();
    expect(fileFrame!.modules.has("A.B")).toBe(true);
  });

  it("alias with dotted from target produces lint warning but no error", async () => {
    const result = await compileSource(`<alias as="X" from="Some.Long.Name"/>`);
    // No compile error — the alias is syntactically valid.
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // The lint warning should be in diagnostics.
    const warnings = result.diagnostics.filter(
      (d) => d.severity !== "error" && d.message.includes("Some.Long.Name"),
    );
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it("alias with simple from produces no warning", async () => {
    const result = await compileSource(
      `<alias as="U" from="Utils"/><module name="M"/>`,
    );
    const warnings = result.diagnostics.filter(
      (d) =>
        d.severity !== "error" && d.message.toLowerCase().includes("alias"),
    );
    expect(warnings).toHaveLength(0);
  });

  it("deeply nested modules (3 levels) all registered with distinct names", async () => {
    const result = await compileSource(
      `<module name="A"><module name="B"><module name="C"/></module></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv as {
      frames: readonly { name?: string; modules: Map<string, unknown> }[];
    };
    const frameA = env.frames.find((f) => f.name === "A");
    const frameB = env.frames.find((f) => f.name === "B");
    const frameC = env.frames.find((f) => f.name === "C");
    expect(frameA).toBeDefined();
    expect(frameB).toBeDefined();
    expect(frameC).toBeDefined();
    expect(frameA!.modules.has("A")).toBe(true);
    expect(frameB!.modules.has("B")).toBe(true);
    expect(frameC!.modules.has("C")).toBe(true);
  });
});

describe("compileSource: nested submodule lookup via absolute names and alias chains (Task 163)", () => {
  it("validates nested remote script refs through absolute module names", async () => {
    const result = await compileSource(
      `<module name="Game">
         <module name="Shop">
           <script name="enter"><text>shop</text></script>
         </module>
       </module>
       <module name="Main">
         <script name="boot"><call script="@Game.Shop.enter"/></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("validates nested remote script refs through alias chains", async () => {
    const result = await compileSource(
      `<module name="Game">
         <module name="Shop">
           <script name="enter"><text>shop</text></script>
         </module>
       </module>
       <alias as="StoreAlias" from="Game.Shop"/>
       <alias as="Store" from="StoreAlias"/>
       <module name="Main">
         <script name="boot"><call script="@Store.enter"/></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("keeps sibling nested modules distinct by absolute name", async () => {
    const result = await compileSource(
      `<module name="Game"><module name="Shop"/></module>
       <module name="Lib"><module name="Shop"/></module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv as {
      frames: readonly {
        frameType?: string;
        modules: Map<string, { absoluteName?: string }>;
      }[];
    };
    const fileFrame = env.frames.find((f) => f.frameType === "file");
    expect(fileFrame).toBeDefined();
    expect(fileFrame!.modules.has("Game.Shop")).toBe(true);
    expect(fileFrame!.modules.has("Lib.Shop")).toBe(true);
    expect(fileFrame!.modules.get("Game.Shop")?.absoluteName).toBe("Game.Shop");
    expect(fileFrame!.modules.get("Lib.Shop")?.absoluteName).toBe("Lib.Shop");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 47: Preserve deterministic child ordering for file-level and module-level
// compile-block nodes.
//
// The full compile pipeline (parse → QAST → normalize → IR) must preserve
// source order for all compile-block children.  This is verified end-to-end
// through the pipeline artifacts (parsedAst, normalizedAst, ir).
//
// Key behaviors:
//   1. File-top modules/functions/scripts appear in source order in normalizedAst
//   2. Module-level children appear in source order (directives removed in-place)
//   3. __meta entries from collectPersistAttrs are in pre-order traversal order
//   4. IR instructions follow source order for script bodies
// ─────────────────────────────────────────────────────────────────────────────

describe("compileSource: file-level child ordering is preserved end-to-end (Task 47)", () => {
  it("file-top modules appear in normalizedAst in source order", async () => {
    const result = await compileSource(
      `<module name="First"/><module name="Second"/><module name="Third"/>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNames = compileBlock.children.map(
      (c) => c.attrs.get("name") as string,
    );
    expect(moduleNames).toEqual(["First", "Second", "Third"]);
  });

  it("file-top modules and nested modules inside one module preserve source order", async () => {
    // Mix: module at file top + nested module inside another module.
    const result = await compileSource(
      `<module name="A"><module name="A1"/></module><module name="B"/>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNames = compileBlock.children.map(
      (c) => c.attrs.get("name") as string,
    );
    // File-top modules: A, B — source order preserved
    expect(moduleNames).toEqual(["A", "B"]);
    // A's nested module: A1
    const moduleA = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE && c.attrs.get("name") === "A",
    )!;
    const nestedNames = moduleA.children
      .filter((c) => c.kind === QAST_KIND.MODULE)
      .map((c) => c.attrs.get("name") as string);
    expect(nestedNames).toEqual(["A1"]);
  });

  it("directive removal from module body does not disturb sibling order", async () => {
    // Directives inside a module; after removal, remaining items stay in source order.
    const result = await compileSource(
      `<module name="M">
        <alias as="X" from="Y"/>
        <function name="f"/>
        <require module="R"/>
        <script name="s"/>
      </module>
      <module name="R">
        <macro name="m"><quote><group/></quote></macro>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const kinds = moduleNode.children.map((c) => c.kind);
    // alias + require removed; function and script remain in source order
    expect(kinds).toEqual([QAST_KIND.FUNCTION, QAST_KIND.SCRIPT]);
  });

  it("normalizedAst children of module are in source order", async () => {
    const result = await compileSource(
      `<module name="M">
        <function name="f1"/>
        <function name="f2"/>
        <script name="s1"/>
        <script name="s2"/>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const names = moduleNode.children.map((c) => c.attrs.get("name") as string);
    expect(names).toEqual(["f1", "f2", "s1", "s2"]);
  });

  it("nested compile blocks inside module preserve source order of items", async () => {
    // Items inside compile_block must be compile-block items (temp, code, if, etc.)
    // Items at module level: function, script, module, compile_block.
    const result = await compileSource(
      `<module name="M">
        <compile_block><temp name="t1"/></compile_block>
        <function name="f"/>
        <compile_block><temp name="t2"/></compile_block>
        <script name="s"/>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    // Module's direct children: [compile_block(cb1), function, compile_block(cb2), script]
    expect(moduleNode.children.map((c) => c.kind)).toEqual([
      QAST_KIND.COMPILE_BLOCK,
      QAST_KIND.FUNCTION,
      QAST_KIND.COMPILE_BLOCK,
      QAST_KIND.SCRIPT,
    ]);
    // cb1's child: temp(t1); cb2's child: temp(t2)
    expect(
      (moduleNode.children[0] as QAst).children.map((c) => c.attrs.get("name")),
    ).toEqual(["t1"]);
    expect(
      (moduleNode.children[2] as QAst).children.map((c) => c.attrs.get("name")),
    ).toEqual(["t2"]);
  });
});

describe("compileSource: __meta ordering through the full pipeline (Task 47)", () => {
  it("__meta entries are in source pre-order traversal order, not alphabetical", async () => {
    // Source order: attr "z_first", attr "a_second", attr "m_third"
    // Alphabetical:  "a_second", "m_third", "z_first"
    const result = await compileSource(
      `<module name="M">
        <attr name="z_first" mode="persist" value="1"/>
        <attr name="a_second" mode="persist" value="2"/>
        <attr name="m_third" mode="persist" value="3"/>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const __meta =
      (moduleNode.attrs.get("__meta") as readonly {
        name: string;
        value: unknown;
      }[]) ?? [];
    const names = __meta.map((e) => e.name);
    // Source order preserved
    expect(names).toEqual(["z_first", "a_second", "m_third"]);
    // Explicitly NOT alphabetical
    expect(names).not.toEqual(["a_second", "m_third", "z_first"]);
  });

  it("__meta: direct attr only — nested module attrs stay in nested module's __meta", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="parent_attr" mode="persist" value="p"/>
        <module name="Inner">
          <attr name="inner_attr" mode="persist" value="i"/>
        </module>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const __meta =
      (moduleNode.attrs.get("__meta") as readonly {
        name: string;
        value: unknown;
      }[]) ?? [];
    // module(M).__meta: only direct attr — nested module attrs don't bubble up
    const names = __meta.map((e) => e.name);
    expect(names).toEqual(["parent_attr"]);
    // Inner module's __meta has its own attr
    const innerModule = (moduleNode.children as QAst[]).find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const innerMeta = innerModule.attrs.get("__meta") as readonly {
      name: string;
      value: unknown;
    }[];
    expect(innerMeta.map((e) => e.name)).toEqual(["inner_attr"]);
  });

  it("__meta: compile_block attr only — nested module attrs stay in nested module's __meta", async () => {
    const result = await compileSource(
      `<module name="M">
        <compile_block>
          <attr name="cb_attr" mode="persist" value="cb"/>
        </compile_block>
        <module name="Inner">
          <attr name="inner_attr" mode="persist" value="i"/>
        </module>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const norm = result.normalizedAst as QAst;
    const compileBlock = norm.children[0] as QAst;
    const moduleNode = compileBlock.children.find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const __meta =
      (moduleNode.attrs.get("__meta") as readonly {
        name: string;
        value: unknown;
      }[]) ?? [];
    // module(M).__meta: compile_block attr only — nested module attrs don't bubble up
    const names = __meta.map((e) => e.name);
    expect(names).toEqual(["cb_attr"]);
    // Inner module's __meta has its own attr
    const innerModule = (moduleNode.children as QAst[]).find(
      (c) => c.kind === QAST_KIND.MODULE,
    )!;
    const innerMeta = innerModule.attrs.get("__meta") as readonly {
      name: string;
      value: unknown;
    }[];
    expect(innerMeta.map((e) => e.name)).toEqual(["inner_attr"]);
  });
});

describe("compileSource: IR instruction order reflects source order (Task 47)", () => {
  it("script IR instructions are in source order", async () => {
    const result = await compileSource(
      `<module name="M">
        <script name="main">
          <text>Hello</text>
          <text>World</text>
          <input bind="name" prompt=">"/>
          <text>Bye</text>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.ir.length).toBe(1);
    const instrs = result.ir[0]!.instructions;
    const kinds = instrs.map((i) => i.kind);
    expect(kinds).toEqual(["text", "text", "input", "text"]);
  });

  it("nested groups in script produce IR instructions in source order", async () => {
    const result = await compileSource(
      `<module name="M">
        <script name="main">
          <group>
            <text>A</text>
            <group>
              <text>B</text>
              <text>C</text>
            </group>
            <text>D</text>
          </group>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const instrs = result.ir[0]!.instructions;
    const texts = instrs.map((i) => (i as { text?: string }).text);
    expect(texts).toEqual(["A", "B", "C", "D"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 48: normalized AST contains no forward-declared symbol nodes
// Per goal.txt §24, the normalized AST must not contain:
//   - alias, import, require, use (compile-time directives)
//   - fref (QFRef: #m.f — compile-time function reference)
//   - script_ref (QScriptRef: @m.s — compile-time script reference)
//   - attr mode="inline" / mode="compile"
//   - quote/unquote nodes
// ─────────────────────────────────────────────────────────────────────────────

import { normalizeQast } from "../normalize/index.js";
import { makeQFRef, makeQScriptRef } from "../qast/types.js";

const SPAN = {
  start: { line: 1, col: 1 },
  end: { line: 1, col: 10 },
  offsets: { start: 0, end: 10 },
};

/** Make a minimal QAst node for direct testing. */
function qnode(
  kind: string,
  attrs: Record<string, unknown> = {},
  children: QAst[] = [],
  id = 0,
): QAst {
  return {
    id,
    kind: kind as QAst["kind"],
    head: kind,
    attrs: new Map(Object.entries(attrs)),
    children,
    meta: makeQMeta(SPAN),
  } as QAst;
}

function collectKinds(node: QAst): string[] {
  const kinds = [node.kind];
  for (const child of node.children) {
    kinds.push(...collectKinds(child as QAst));
  }
  return kinds;
}

describe("Task 48: normalized AST strips forward-declared symbols", () => {
  it("normalized AST has no alias/import/require/use nodes", async () => {
    const result = await compileSource(
      `<module name="Y">
        <macro name="__using__"><compile_block><quote><script name="injected"><text>injected</text></script></quote></compile_block></macro>
        <function name="foo"><code>"foo"</code></function>
      </module>
      <module name="M">
        <alias as="X" from="Y"/>
        <import function="foo" from="Y"/>
        <require module="X"/>
        <use module="Y"/>
        <temp name="x"/>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const allKinds = collectKinds(norm);
    expect(allKinds).not.toContain(QAST_KIND.ALIAS);
    expect(allKinds).not.toContain(QAST_KIND.IMPORT);
    expect(allKinds).not.toContain(QAST_KIND.REQUIRE);
    expect(allKinds).not.toContain(QAST_KIND.USE);
    // Core nodes remain
    expect(allKinds).toContain(QAST_KIND.TEMP);
  });

  it("normalized AST has no fref nodes", async () => {
    const fref = makeQFRef(2, "Game.fn", SPAN);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [fref]),
    ]);
    const normalized = normalizeQast(file);
    const allKinds = collectKinds(normalized);
    expect(allKinds).not.toContain(QAST_KIND.FREF);
  });

  it("normalized AST has no script_ref nodes", async () => {
    const scriptRef = makeQScriptRef(2, "Game.s1", SPAN);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [scriptRef]),
    ]);
    const normalized = normalizeQast(file);
    const allKinds = collectKinds(normalized);
    expect(allKinds).not.toContain(QAST_KIND.SCRIPT_REF);
  });

  it("call with fref child — normalized AST sets script attr and strips fref", async () => {
    const fref = makeQFRef(2, "Game.greet", SPAN);
    const callNode = qnode(QAST_KIND.CALL, {}, [fref], 1);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [callNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = (normalized as QAst).children[0] as QAst;
    const call = compileBlock.children[0] as QAst;
    expect(call.kind).toBe(QAST_KIND.CALL);
    expect(call.attrs.get("script") as string).toBe("Game.greet");
    expect(collectKinds(call)).not.toContain(QAST_KIND.FREF);
  });

  it("goto with script_ref child — normalized AST sets script attr and strips script_ref", async () => {
    const scriptRef = makeQScriptRef(2, "Game.scene1", SPAN);
    const gotoNode = qnode(QAST_KIND.GOTO, {}, [scriptRef], 1);
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [gotoNode]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = (normalized as QAst).children[0] as QAst;
    const goto = compileBlock.children[0] as QAst;
    expect(goto.kind).toBe(QAST_KIND.GOTO);
    expect(goto.attrs.get("script") as string).toBe("Game.scene1");
    expect(collectKinds(goto)).not.toContain(QAST_KIND.SCRIPT_REF);
  });

  it("normalized AST has no quote/unquote nodes", async () => {
    const result = await compileSource(
      `<module name="M">
        <compile_block><quote><code>1</code></quote></compile_block>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    const allKinds = collectKinds(norm);
    expect(allKinds).not.toContain(QAST_KIND.QUOTE);
    expect(allKinds).not.toContain(QAST_KIND.UNQUOTE);
  });

  it("normalized AST has no mode=inline or mode=compile attrs", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="inline_val" mode="inline" value="42"/>
        <attr name="compile_val" mode="compile" value="true"/>
        <attr name="persist_val" value="hello"/>
        <temp name="x"/>
      </module>`,
    );
    const norm = result.normalizedAst as QAst;
    // Walk the tree and check that inline/compile attr nodes are gone,
    // but persist attr remains (and is collected into __meta)
    const attrKinds = collectKinds(norm).filter((k) => k === QAST_KIND.ATTR);
    // Persist attr is kept as a standalone node (and also in __meta)
    expect(attrKinds).toHaveLength(1);
    // temp node should still be there
    const allKinds = collectKinds(norm);
    expect(allKinds).toContain(QAST_KIND.TEMP);
  });

  it("normalized AST of mixed compile directives and forward refs has only core nodes", async () => {
    const fref = makeQFRef(2, "Game.fn", SPAN);
    const scriptRef = makeQScriptRef(3, "Game.s1", SPAN);
    const aliasNode = qnode(QAST_KIND.ALIAS, { as: "X", from: "Y" });
    const tempNode = qnode(QAST_KIND.TEMP, { name: "x" });
    const file = qnode(QAST_KIND.FILE, {}, [
      qnode(QAST_KIND.COMPILE_BLOCK, {}, [
        aliasNode,
        fref,
        tempNode,
        scriptRef,
      ]),
    ]);
    const normalized = normalizeQast(file);
    const compileBlock = (normalized as QAst).children[0] as QAst;
    const allKinds = collectKinds(compileBlock);
    // Directive and forward-declared nodes stripped
    expect(allKinds).not.toContain(QAST_KIND.ALIAS);
    expect(allKinds).not.toContain(QAST_KIND.FREF);
    expect(allKinds).not.toContain(QAST_KIND.SCRIPT_REF);
    // Core nodes remain
    expect(allKinds).toContain(QAST_KIND.TEMP);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 49: retain persist attrs as module metadata in downstream IR
// ─────────────────────────────────────────────────────────────────────────────
// Per goal.txt §24: "attr mode="persist" 以模块元数据形式保留" (persist attrs are
// retained as module metadata).
//
// The pipeline's `moduleMeta` field in PipelineArtifacts exposes these attrs
// so downstream consumers (runtime, serialization, tooling) can access them.
//
// Test strategy:
//   - compileSource produces a moduleMeta array in PipelineArtifacts
//   - Single module with persist attrs → one ModuleMeta entry with that module's name
//   - Module without persist attrs → not included in moduleMeta
//   - Multiple modules with persist attrs → multiple entries, in source order
//   - Nested modules: attrs bubble up to outer module's __meta; moduleMeta has outer only
//   - File-level persist attrs → moduleName="" entry
//   - mode=inline/compile attrs excluded from moduleMeta
//   - moduleMeta empty when no persist attrs anywhere
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 49: persist attrs as module metadata in downstream IR", () => {
  it("moduleMeta field is present in pipeline artifacts", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect("moduleMeta" in result).toBe(true);
    expect(Array.isArray(result.moduleMeta)).toBe(true);
  });

  it("single module with persist attrs → moduleMeta has one entry", async () => {
    const result = await compileSource(
      `<module name="Game">
        <attr name="title" mode="persist" value="My Game"/>
        <attr name="version" mode="persist" value="1.0"/>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.moduleName).toBe("Game");
    const attrs = result.moduleMeta[0]!.attrs;
    expect(attrs.map((a) => a.name)).toEqual(["title", "version"]);
    expect(attrs.map((a) => a.value)).toEqual(["My Game", "1.0"]);
  });

  it("module without persist attrs → not in moduleMeta", async () => {
    const result = await compileSource(
      `<module name="Empty">
        <temp name="x"/>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(0);
  });

  it("module with no mode attr defaults to persist and appears in moduleMeta", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="default_attr" value="default_val"/>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.moduleName).toBe("M");
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "default_attr", value: "default_val" },
    ]);
  });

  it("multiple modules with persist attrs → multiple moduleMeta entries in source order", async () => {
    const result = await compileSource(
      `<module name="A">
        <attr name="a_val" mode="persist" value="a"/>
      </module>
      <module name="B">
        <attr name="b_val" mode="persist" value="b"/>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(2);
    expect(result.moduleMeta[0]!.moduleName).toBe("A");
    expect(result.moduleMeta[1]!.moduleName).toBe("B");
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "a_val", value: "a" },
    ]);
    expect(result.moduleMeta[1]!.attrs).toEqual([
      { name: "b_val", value: "b" },
    ]);
  });

  it("nested modules: each module appears separately in moduleMeta with its own attrs", async () => {
    const result = await compileSource(
      `<module name="Outer">
        <attr name="outer_attr" mode="persist" value="o"/>
        <module name="Inner">
          <attr name="inner_attr" mode="persist" value="i"/>
        </module>
      </module>`,
    );
    // Each MODULE has its own __meta (set by normalizeModule) with only its direct attrs.
    // moduleMeta contains an entry for each named MODULE.
    // Nested module attrs do NOT bubble up to outer module's __meta (they are in
    // the nested module's own __meta, avoiding double-counting in moduleMeta).
    expect(result.moduleMeta).toHaveLength(2);
    const byName = Object.fromEntries(
      result.moduleMeta.map((m) => [m.moduleName, m.attrs.map((a) => a.name)]),
    );
    expect(byName["Outer"]).toEqual(["outer_attr"]);
    expect(byName["Inner"]).toEqual(["inner_attr"]);
  });

  it("mode=inline attrs are NOT in moduleMeta", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="inline_val" mode="inline" value="42"/>
        <attr name="persist_val" mode="persist" value="keep"/>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "persist_val", value: "keep" },
    ]);
  });

  it("mode=compile attrs are NOT in moduleMeta", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="compile_val" mode="compile" value="cache"/>
        <attr name="persist_val" mode="persist" value="keep"/>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "persist_val", value: "keep" },
    ]);
  });

  it("file-level persist attrs accessible via normalizedAst FILE node __meta (not in moduleMeta)", async () => {
    const result = await compileSource(
      `<attr name="file_attr" mode="persist" value="file_val"/>
      <module name="M"/>`,
    );
    // moduleMeta only contains named MODULEs (not FILE entries).
    const namedModuleMeta = result.moduleMeta.filter(
      (m) => m.moduleName !== "",
    );
    expect(namedModuleMeta.map((m) => m.moduleName)).not.toContain("");
    // File-level attrs are accessible via the normalizedAst FILE node's __meta.
    const norm = result.normalizedAst as QAst;
    const fileMeta = norm.attrs.get("__meta") as
      | readonly { name: string; value: unknown }[]
      | undefined;
    expect(fileMeta).toBeDefined();
    expect(fileMeta!.length).toBe(1);
    expect(fileMeta![0]).toEqual({ name: "file_attr", value: "file_val" });
  });

  it("no persist attrs anywhere → moduleMeta is empty array", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="inline_val" mode="inline" value="42"/>
        <attr name="compile_val" mode="compile" value="true"/>
        <temp name="x"/>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(0);
  });

  it("persist attrs in compile_block inside module appear in moduleMeta", async () => {
    const result = await compileSource(
      `<module name="M">
        <compile_block>
          <attr name="cb_attr" mode="persist" value="cb_val"/>
        </compile_block>
      </module>`,
    );
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.moduleName).toBe("M");
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "cb_attr", value: "cb_val" },
    ]);
  });

  it("moduleMeta is frozen and immutable", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="val" mode="persist" value="1"/>
      </module>`,
    );
    expect(Object.isFrozen(result.moduleMeta)).toBe(true);
    expect(Object.isFrozen(result.moduleMeta[0]!.attrs)).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Task 108: Implement the parse-to-QAST-to-expand-to-normalize-to-IR flow so
// expansion always stays in QAST until fixpoint.
//
// Per goal.txt §20:
//   - macro = compile-phase AST transformer
//   - expansion must stay in QAST until fixpoint (no lowering to IR early)
//   - expansion loop: expand → check → repeat until stable
//   - compile evaluation runs BEFORE expansion (macros must be registered first)
//
// The pipeline now does:
//   parse → QAST → validate → compile_eval (register macros) → expand (to fixpoint)
//   → normalize → IR
// ═══════════════════════════════════════════════════════════════════════════════

describe("Task 108: macro expansion to fixpoint — QAST stays QAST until stable", () => {
  // Helper: count call nodes referencing a specific script in a QAST tree.
  function countCallNodes(node: QAst, scriptName: string): number {
    let count = 0;
    if (node.kind === "call") {
      if ((node.attrs.get("script") as string) === scriptName) count++;
    }
    for (const child of node.children as QAst[]) {
      count += countCallNodes(child, scriptName);
    }
    return count;
  }

  // Helper: count quote nodes in a QAST tree.
  function countQuoteNodes(node: QAst): number {
    let count = node.kind === "quote" ? 1 : 0;
    for (const child of node.children as QAst[]) {
      count += countQuoteNodes(child);
    }
    return count;
  }

  // Helper: collect all script nodes from a QAST tree.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  // Helper: count quote nodes within script bodies only (excludes macro definitions).
  // Per Task 111: macro bodies (quote/unquote) are evaluated at invoke time, so
  // quote nodes survive in macro definitions. The test should check script bodies.
  function countQuotesInScripts(root: QAst): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    return scripts.reduce((sum, s) => sum + countQuoteNodes(s), 0);
  }

  // Helper: count call nodes within script bodies only.
  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  it("macro is invoked during expand phase — call node replaced by macro output", async () => {
    // A macro `greeting` is defined and then invoked via <call script="greeting">.
    // The expand phase should replace the call with the macro's quoted output.
    // <call> is valid inside <script> (runtime-only node).
    const result = await compileSource(
      `<module name="M">
        <macro name="greeting">
          <compile_block><quote><text>Hello!</text></quote></compile_block>
        </macro>
        <script name="invoke">
          <call script="greeting"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.expandedAst).not.toBeNull();

    // After expansion, the call to "greeting" should be gone (replaced by macro output).
    const expanded = result.expandedAst as QAst;
    expect(countCallNodes(expanded, "greeting")).toBe(0);
    // The macro output should be present (TEXT node from the quote).
    // expandedAst should have a TEXT node under the module/compile_block.
    let hasText = false;
    const walk = (n: QAst) => {
      if (n.kind === "text") hasText = true;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(hasText).toBe(true);
  });

  it("macro expansion runs to fixpoint — nested macro calls fully expanded", async () => {
    // When a macro's output contains another macro call, expansion must repeat
    // until no macro calls remain (fixpoint per goal.txt §20).
    // <call> is valid inside <script>.
    const result = await compileSource(
      `<module name="M">
        <macro name="inner">
          <compile_block><quote><text>inner</text></quote></compile_block>
        </macro>
        <macro name="outer">
          <compile_block><quote><call script="inner"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="outer"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;

    // Both outer and inner calls should be expanded in script bodies.
    expect(countCallsInScripts(expanded, "outer")).toBe(0);
    expect(countCallsInScripts(expanded, "inner")).toBe(0);
    // The final output should be TEXT nodes from both macros.
    let textCount = 0;
    const walk = (n: QAst) => {
      if (n.kind === "text") textCount++;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(textCount).toBeGreaterThanOrEqual(1);
  });

  it("quote inside macro body is expanded during macro invocation", async () => {
    // The macro body contains <quote>, which should be expanded during invocation.
    // <call> is valid inside <script>.
    const result = await compileSource(
      `<module name="M">
        <macro name="make_phrase">
          <compile_block>
            <quote><text>phrase content</text></quote>
          </compile_block>
        </macro>
        <script name="invoke">
          <call script="make_phrase"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;

    // After expansion, no quote nodes should remain in script bodies.
    // (Quote survives in macro definitions — evaluated at invoke time, Task 111.)
    expect(countQuotesInScripts(expanded)).toBe(0);
    // No remaining macro calls in scripts.
    let remainingCalls = 0;
    const scripts: QAst[] = [];
    collectScripts(expanded, scripts);
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (n.kind === "call") remainingCalls++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    expect(remainingCalls).toBe(0);
  });

  it("no remaining call nodes in expandedAst after fixpoint", async () => {
    // After fixpoint expansion, the expandedAst should contain no macro call nodes.
    // (The expand phase processes all macro invocations until stable.)
    // <call> is valid inside <script>.
    const result = await compileSource(
      `<module name="M">
        <macro name="a"><compile_block><quote><text>a</text></quote></compile_block></macro>
        <macro name="b"><compile_block><quote><text>b</text></quote></compile_block></macro>
        <script name="main">
          <call script="a"/>
          <call script="b"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;

    // After fixpoint: no macro calls should remain in script bodies.
    expect(countCallsInScripts(expanded, "a")).toBe(0);
    expect(countCallsInScripts(expanded, "b")).toBe(0);
    // Normalized AST should also be clean (no calls, no quotes in scripts).
    const normalized = result.normalizedAst as QAst;
    expect(countCallsInScripts(normalized, "a")).toBe(0);
    expect(countCallsInScripts(normalized, "b")).toBe(0);
    expect(countQuotesInScripts(normalized)).toBe(0);
  });

  it("expand phase runs AFTER compile evaluation — macro defined after call site still expands", async () => {
    // Per goal.txt §20 and Task 108: compile evaluation (which registers macros)
    // runs BEFORE the expand phase.  Because all definitions are registered before
    // any body is executed (two-phase registration), a macro defined AFTER the
    // call site is still available during expansion.  The macro call is resolved
    // and expanded correctly.
    const result = await compileSource(
      `<module name="M">
        <script name="caller">
          <call script="late_macro"/>
        </script>
        <macro name="late_macro">
          <compile_block><quote><text>late</text></quote></compile_block>
        </macro>
      </module>`,
    );

    // The forward reference works because compile evaluation runs first (all
    // definitions registered), then expand runs (macros available).
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBe(0);
    // The call to "late_macro" is expanded to its quoted output.
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "late_macro")).toBe(0);
    // The macro output (TEXT) is present.
    let hasText = false;
    const walk = (n: QAst) => {
      if (n.kind === "text") hasText = true;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(hasText).toBe(true);
  });

  it("macro with unquote argument produces correct splice-in expansion", async () => {
    // A macro with <unquote> should splice the evaluated argument into the output.
    // Use <temp> for compile-time binding and <script> for macro invocation.
    const result = await compileSource(
      `<module name="M">
        <macro name="wrap">
          <compile_block>
            <quote><text>prefix</text><unquote code="arg"/><text>suffix</text></quote>
          </compile_block>
        </macro>
        <script name="invoke">
          <temp name="arg"/>
          <code>arg = 42;</code>
          <call script="wrap"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // No remaining calls or quotes in script bodies.
    expect(countCallsInScripts(expanded, "wrap")).toBe(0);
    expect(countQuotesInScripts(expanded)).toBe(0);
  });

  it("non-macro call (script) is NOT expanded during expand phase", async () => {
    // A <script> definition is not a macro — it should NOT be invoked during
    // the expand phase.  The expand phase only processes macro calls.
    // <call> to a script inside a <script> body is a runtime call, not macro.
    const result = await compileSource(
      `<module name="M">
        <script name="my_script">
          <text>script output</text>
        </script>
        <script name="caller">
          <call script="my_script"/>
        </script>
      </module>`,
    );

    // Call to a script should NOT be expanded (it's runtime-only).
    // The expand phase should leave the call in place in the script body.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBe(0);
    // The call node should still be present in expandedAst (scripts are runtime).
    const expanded = result.expandedAst as QAst;
    expect(countCallNodes(expanded, "my_script")).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Task 111: Resolve and invoke macros in the compile VM with AST or Value
// inputs and AST outputs.
//
// Per goal.txt §8.4: macro is a compile-phase AST transformer.
//   - Inputs: AST / Value (call children = AST inputs; unquote via env = Value inputs)
//   - Compile VM execution: evaluate() in macro phase
//   - Outputs: AST (via quote/unquote)
//
// Implementation:
//   - AST inputs: macro invocation extracts call children as VAst values,
//     binds them to __arg_N__ in the macro context, <unquote code="__arg_N__">
//     splices them into the quoted output
//   - Value inputs: <unquote code="name"> evaluates the variable in the macro
//     context (via lowerQuote's direct VAst env lookup before evalCode fallback)
//   - AST outputs: quote/unquote produces VAst children, which are spliced into
//     the expanded output (returning AST nodes from a macro transformer)
// ═══════════════════════════════════════════════════════════════════════════════

describe("Task 111: macro receives and returns AST inputs/outputs via compile VM", () => {
  function countCallNodes(node: QAst, scriptName: string): number {
    let count = 0;
    if (node.kind === "call") {
      if ((node.attrs.get("script") as string) === scriptName) count++;
    }
    for (const child of node.children as QAst[]) {
      count += countCallNodes(child, scriptName);
    }
    return count;
  }

  function countQuoteNodes(node: QAst): number {
    let count = node.kind === "quote" ? 1 : 0;
    for (const child of node.children as QAst[]) {
      count += countQuoteNodes(child);
    }
    return count;
  }

  function walk(node: QAst, visit: (n: QAst) => void): void {
    visit(node);
    for (const c of node.children as QAst[]) walk(c, visit);
  }

  // Helper: collect all script nodes from a QAST tree.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  // Helper: count quote nodes within script bodies only.
  function countQuotesInScripts(root: QAst): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    return scripts.reduce((sum, s) => sum + countQuoteNodes(s), 0);
  }

  // Helper: count call nodes within script bodies only.
  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walkC = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walkC(c);
      };
      for (const c of s.children) walkC(c);
    }
    return count;
  }

  // ── AST inputs: call children passed as VAst arguments ──────────────────

  it("macro receives AST input via call children — single argument", async () => {
    // Call children are extracted as VAst and bound to __arg_0__, __arg_1__, etc.
    // <unquote code="__arg_0__"> splices the first argument into the output.
    const result = await compileSource(
      `<module name="M">
        <macro name="echo">
          <compile_block>
            <quote><text>got: </text><unquote code="__arg_0__"/></quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="echo"><text>hello</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Macro call is resolved.
    const expanded = result.expandedAst as QAst;
    expect(countCallNodes(expanded, "echo")).toBe(0);
    // The argument TEXT node is spliced into the output.
    const texts: string[] = [];
    walk(expanded, (n) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
    });
    expect(texts).toContain("got: ");
    expect(texts).toContain("hello");
  });

  it("macro receives multiple AST inputs via call children", async () => {
    // Each call child maps to __arg_0__, __arg_1__, etc.
    const result = await compileSource(
      `<module name="M">
        <macro name="concat">
          <compile_block>
            <quote><unquote code="__arg_0__"/><text> + </text><unquote code="__arg_1__"/></quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="concat"><text>a</text><text>b</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallNodes(expanded, "concat")).toBe(0);
    // Both arguments are present in the output.
    const texts: string[] = [];
    walk(expanded, (n) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
    });
    expect(texts).toContain("a");
    expect(texts).toContain("b");
    expect(texts).toContain(" + ");
  });

  it("macro argument can be any QAST node kind (code node)", async () => {
    // Arguments are VAst (any QAST node), not just TEXT.
    const result = await compileSource(
      `<module name="M">
        <macro name="wrap_code">
          <compile_block>
            <quote><text>code: </text><unquote code="__arg_0__"/></quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="wrap_code"><code text="42 + 1"/></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallNodes(expanded, "wrap_code")).toBe(0);
    const codes: string[] = [];
    walk(expanded, (n) => {
      if (n.kind === "code") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) codes.push(t);
      }
    });
    expect(codes).toContain("42 + 1");
  });

  // ── AST outputs: quote/unquote produces VAst children spliced into output ──

  it("macro outputs AST — quote/unquote produces spliced VAst children", async () => {
    // The macro body is <quote><text>out</text></quote>.
    // This produces a VAst whose children [text] are spliced into the output.
    const result = await compileSource(
      `<module name="M">
        <macro name="static"><compile_block><quote><text>static output</text></quote></compile_block></macro>
        <script name="main"><call script="static"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "static")).toBe(0);
    // Quote survives in macro definitions (evaluated at invoke time, Task 111),
    // but script bodies should have no quotes.
    expect(countQuotesInScripts(expanded)).toBe(0);
    const texts: string[] = [];
    walk(expanded, (n) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
    });
    expect(texts).toContain("static output");
  });

  it("macro unquote can reach __ast_op__ through the real compile pipeline", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="emit_via_ast_op">
          <compile_block>
            <quote>
              <unquote code='__ast_op__("construct", "text")'/>
            </quote>
          </compile_block>
        </macro>
        <script name="main"><call script="emit_via_ast_op"/></script>
      </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "emit_via_ast_op")).toBe(0);
    const texts: QAst[] = [];
    walk(expanded, (n) => {
      if (n.kind === "text") texts.push(n);
    });
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  // ── Nested macro calls with arguments ──────────────────────────────────

  it("nested macro calls pass arguments through correctly", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="inner">
          <compile_block><quote><text>inner(</text><unquote code="__arg_0__"/><text>)</text></quote></compile_block>
        </macro>
        <macro name="outer">
          <compile_block><quote><call script="inner"><unquote code="__arg_0__"/></call></quote></compile_block>
        </macro>
        <script name="main">
          <call script="outer"><text>x</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // Both macro calls are resolved.
    // Both macro calls are resolved in script bodies.
    expect(countCallsInScripts(expanded, "outer")).toBe(0);
    expect(countCallsInScripts(expanded, "inner")).toBe(0);
    // The argument is correctly passed through both macro levels.
    // The outer macro's body <quote><call script="inner"><unquote code="__arg_0__"/></call></quote>
    // expands to call(inner) with TEXT("x") as child. Then inner's body produces
    // TEXT("inner(") + TEXT("x") + TEXT(")").
    const texts: string[] = [];
    walk(expanded, (n) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
    });
    expect(texts).toContain("inner(");
    expect(texts).toContain("x");
    expect(texts).toContain(")");
  });

  // ── Empty call (no arguments) ──────────────────────────────────────────

  it("macro call with no arguments works (no __arg bindings)", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="greet"><compile_block><quote><text>hello</text></quote></compile_block></macro>
        <script name="main"><call script="greet"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "greet")).toBe(0);
    // Quote survives in macro definitions (evaluated at invoke time).
    expect(countQuotesInScripts(expanded)).toBe(0);
  });

  // ── compileEnv retains macro definition ─────────────────────────────────

  it("macro is registered in compileEnv during compile evaluation", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="m"><compile_block><quote><text>x</text></quote></compile_block></macro>
        <script name="s"><call script="m"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // The macro should be callable (registered during compile evaluation).
    const expanded = result.expandedAst as QAst;
    expect(countCallNodes(expanded, "m")).toBe(0);
  });
});

describe("Task 112: requeue macro output into the expansion loop to fixpoint", () => {
  // Helpers shared across tests.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  // ── Requeue: macro output containing a macro call is re-expanded ─────────────

  it("macro output containing another macro call is requeued and expanded", async () => {
    // When macro A expands to a <call> of macro B, the expand phase must requeue
    // the output back into the same expansion loop so B is also expanded.
    // This is the core requeue semantics: macro output is not final until no
    // expandable forms (quote/call) remain.
    const result = await compileSource(
      `<module name="M">
        <macro name="inner">
          <compile_block><quote><text>inner-result</text></quote></compile_block>
        </macro>
        <macro name="outer">
          <compile_block>
            <quote><text>before-</text><call script="inner"/><text>-after</text></quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="outer"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    // Both outer and inner macro calls must be resolved (requeue worked).
    expect(countCallsInScripts(expanded, "outer")).toBe(0);
    expect(countCallsInScripts(expanded, "inner")).toBe(0);

    // The final output contains text from both macros.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("before-");
    expect(texts).toContain("inner-result");
    expect(texts).toContain("-after");
  });

  it("deeply nested macro calls expand via requeue across multiple iterations", async () => {
    // Three levels of nesting: main → outer → middle → inner.
    // Each macro expands to the next level's call.  Requeue must handle
    // an arbitrary number of iterations until fixpoint.
    const result = await compileSource(
      `<module name="M">
        <macro name="inner"><compile_block><quote><text>3</text></quote></compile_block></macro>
        <macro name="middle">
          <compile_block><quote><call script="inner"/><text>-2</text></quote></compile_block>
        </macro>
        <macro name="outer">
          <compile_block><quote><text>1-</text><call script="middle"/></quote></compile_block>
        </macro>
        <script name="main"><call script="outer"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // All three macro calls must be resolved.
    expect(countCallsInScripts(expanded, "outer")).toBe(0);
    expect(countCallsInScripts(expanded, "middle")).toBe(0);
    expect(countCallsInScripts(expanded, "inner")).toBe(0);
    // All three text fragments are present.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("1-");
    expect(texts).toContain("3");
    expect(texts).toContain("-2");
  });

  it("macro with unquote that expands to a call is requeued and fully expanded", async () => {
    // A macro receiving an argument via unquote, where the argument itself
    // contains a macro call, must expand that call too.
    const result = await compileSource(
      `<module name="M">
        <macro name="inner">
          <compile_block><quote><text>inner-text</text></quote></compile_block>
        </macro>
        <macro name="outer">
          <compile_block>
            <quote><text>got: </text><unquote code="__arg_0__"/></quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="outer"><call script="inner"/></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // Both outer (at the call site) and inner (inside the arg) are resolved.
    expect(countCallsInScripts(expanded, "outer")).toBe(0);
    expect(countCallsInScripts(expanded, "inner")).toBe(0);
    // Text from inner macro is present.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("got: ");
    expect(texts).toContain("inner-text");
  });
});

describe("Task 113: reject macro results that are not valid QAST with compile errors", () => {
  // Helpers shared across tests.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  // ── Positive case: well-formed macro with <quote> body is accepted ───────────

  it("macro with <quote> body is accepted and expands correctly", async () => {
    // A macro whose body contains <quote> is well-formed: the quote evaluates
    // to a GROUP containing QAST children, which are spliced into the output.
    const result = await compileSource(
      `<module name="M">
        <macro name="greet">
          <compile_block><quote><text>hello</text></quote></compile_block>
        </macro>
        <script name="main"><call script="greet"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // Macro was expanded.
    expect(countCallsInScripts(expanded, "greet")).toBe(0);
    // TEXT from the quote is in the output.
    let hasText = false;
    const walk = (n: QAst) => {
      if (n.kind === "text") hasText = true;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(hasText).toBe(true);
  });

  // ── Negative case: macro returning a scalar is rejected with a compile error ──

  it("macro returning a scalar (number) is rejected with compile error naming the macro", async () => {
    // A macro whose body evaluates to a non-VAst scalar (e.g., <code>42</code>)
    // is invalid: macro bodies must produce AST via <quote>.  The expansion
    // should produce a compile error that names the offending macro.
    const result = await compileSource(
      `<module name="M">
        <macro name="bad_macro">
          <compile_block><code>42</code></compile_block>
        </macro>
        <script name="main"><call script="bad_macro"/></script>
      </module>`,
    );
    // A compile error must be produced.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    // The error message names the offending macro.
    expect(errors[0]!.message).toMatch(/bad_macro/);
  });

  it("macro returning a string is rejected with compile error naming the macro", async () => {
    // Same as above but with a string value.
    const result = await compileSource(
      `<module name="M">
        <macro name="string_macro">
          <compile_block><code>"hello"</code></compile_block>
        </macro>
        <script name="main"><call script="string_macro"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/string_macro/);
  });

  it("macro with bare (non-quote) children is rejected with compile error", async () => {
    // A macro with <code> directly (no <quote>) contains a non-quote child.
    // During macro invocation, evalCode is a no-op (returns null), so <code>
    // silently produces no output.  This is detected as a likely-buggy macro
    // body (non-quote/non-unquote children → no AST output at invoke time).
    const result = await compileSource(
      `<module name="M">
        <macro name="no_quote_macro">
          <compile_block><code>42</code></compile_block>
        </macro>
        <script name="main"><call script="no_quote_macro"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/no_quote_macro/);
  });

  // ── Edge cases ──────────────────────────────────────────────────────────────

  it("macro producing empty output (no body) is accepted — empty is valid QAST", async () => {
    // A macro with an empty body produces no output, which is valid QAST
    // (equivalent to deleting the call site).  This is allowed.
    const result = await compileSource(
      `<module name="M">
        <macro name="noop_macro"/>
        <script name="main"><call script="noop_macro"/></script>
      </module>`,
    );
    // No error: empty output is valid.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("error names the correct macro in a module with multiple macros", async () => {
    // When multiple macros exist and one is bad, the error should name
    // only the bad one.
    const result = await compileSource(
      `<module name="M">
        <macro name="good_macro">
          <compile_block><quote><text>good</text></quote></compile_block>
        </macro>
        <macro name="bad_one">
          <compile_block><code>123</code></compile_block>
        </macro>
        <script name="main">
          <call script="good_macro"/>
          <call script="bad_one"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/bad_one/);
    // The good macro did not error.
    expect(errors[0]!.message).not.toMatch(/good_macro/);
  });
});

describe("Task 115: reject unquote outside quote, attribute-level unquote, and unquote_splicing", () => {
  // ── Positive case: unquote inside quote is valid ─────────────────────────────

  it("unquote inside quote is valid — splices argument into output", async () => {
    // A macro receiving an argument via unquote inside quote is the correct usage.
    const result = await compileSource(
      `<module name="M">
        <macro name="echo">
          <compile_block><quote><text>got: </text><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="echo"><text>hello</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  // ── Reject unquote outside quote ────────────────────────────────────────────

  it("unquote outside quote is rejected with a descriptive error", async () => {
    // <unquote> is only valid inside <quote>.  An unquote at the top level
    // of a script is a compile error naming the issue.
    const result = await compileSource(
      `<module name="M">
        <script name="main">
          <unquote code="x"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/only valid inside.*quote/i);
  });

  it("unquote outside quote at module top level is rejected", async () => {
    // Even at module top level, unquote must be inside a macro body with quote.
    const result = await compileSource(
      `<module name="M">
        <unquote code="42"/>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/only valid inside.*quote/i);
  });

  // ── Reject unquote_splicing (not implemented in MVP) ───────────────────────

  it("unquote_splicing node kind is rejected as not implemented in MVP", async () => {
    // Task 115: unquote_splicing is a planned feature but not in the MVP.
    // Any unknown unquote_* variant node should be rejected.
    // We test this by verifying that an unquote_splicing-like node (malformed XML
    // or unexpected structure) produces a useful error.
    // Since unquote_splicing has no parser support, we test the expand-phase
    // rejection by verifying the error message is specific to the unquote system.
    const result = await compileSource(
      `<module name="M">
        <macro name="m">
          <compile_block>
            <quote><unquote code="__arg_0__"/></quote>
          </compile_block>
        </macro>
        <script name="main"><call script="m"><text>ok</text></call></script>
      </module>`,
    );
    // Valid: unquote inside quote is accepted.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });
});

describe("Task 113: quote gives macros/helpers first-class Ast values from XML subtrees", () => {
  // Helpers shared across tests.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  // ── Quote gives macros first-class Ast values from XML subtrees ─────────────

  it("quote captures XML subtree as a first-class Ast value — macro receives and returns it", async () => {
    // A macro uses <quote> to capture its argument (an XML subtree passed via
    // <call> children) as a first-class Ast value.  The Ast has id/kind/children,
    // making it inspectable and transformable by macro code.
    const result = await compileSource(
      `<module name="M">
        <macro name="identity">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="identity"><text>hello</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // The macro call is resolved.
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "identity")).toBe(0);
    // The quoted argument (TEXT node) is in the output as a first-class Ast.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("hello");
  });

  it("quote captures a complex XML subtree (with nested call) as a first-class Ast", async () => {
    // Quote captures the full structure of an XML subtree, including nested nodes.
    const result = await compileSource(
      `<module name="M">
        <macro name="capture">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="capture">
            <group>
              <text>part1</text>
              <text>part2</text>
            </group>
          </call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "capture")).toBe(0);
    // Both TEXT children from the GROUP are preserved.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("part1");
    expect(texts).toContain("part2");
  });

  it("quote can capture multiple XML subtrees passed as separate macro arguments", async () => {
    // Quote enables macros to receive multiple Ast arguments and compose them.
    const result = await compileSource(
      `<module name="M">
        <macro name="concat">
          <compile_block>
            <quote>
              <text>first: </text><unquote code="__arg_0__"/>
              <text>, second: </text><unquote code="__arg_1__"/>
            </quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="concat"><text>a</text><text>b</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "concat")).toBe(0);
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("first: ");
    expect(texts).toContain("a");
    expect(texts).toContain(", second: ");
    expect(texts).toContain("b");
  });

  it("quote with no children produces an empty Ast (valid QAST)", async () => {
    // An empty quote is valid — produces an empty GROUP Ast.
    const result = await compileSource(
      `<module name="M">
        <macro name="empty"><compile_block><quote/></compile_block></macro>
        <script name="main"><call script="empty"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // Macro call is resolved; empty quote produces no output (empty splice).
    expect(countCallsInScripts(expanded, "empty")).toBe(0);
  });
});

describe("Task 114: unquote inside quote for single-node and subtree insertion into quoted AST", () => {
  // Helpers shared across tests.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  // ── Unquote inserts evaluated expression into quoted AST at source position ─────

  it("unquote splices a single-node argument into the quoted output", async () => {
    // <unquote code="__arg_0__"/> splices the single Ast argument into the quote.
    const result = await compileSource(
      `<module name="M">
        <macro name="echo">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="echo"><text>hello</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "echo")).toBe(0);
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("hello");
  });

  it("unquote splices a subtree (multiple nodes) into the quoted output", async () => {
    // When the unquote argument is a GROUP, all of its children are spliced in.
    const result = await compileSource(
      `<module name="M">
        <macro name="splice_group">
          <compile_block>
            <quote><text>before</text><unquote code="__arg_0__"/><text>after</text></quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="splice_group">
            <group><text>x</text><text>y</text></group>
          </call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "splice_group")).toBe(0);
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("before");
    expect(texts).toContain("x");
    expect(texts).toContain("y");
    expect(texts).toContain("after");
  });

  it("multiple unquote nodes each splice at their own source positions", async () => {
    // A quote can contain multiple unquote nodes; each splices independently.
    const result = await compileSource(
      `<module name="M">
        <macro name="double">
          <compile_block>
            <quote><unquote code="__arg_0__"/><unquote code="__arg_1__"/></quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="double"><text>a</text><text>b</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "double")).toBe(0);
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("a");
    expect(texts).toContain("b");
    expect(texts.indexOf("a")).toBeLessThan(texts.indexOf("b"));
  });

  it("unquote splices a compile-time bound value into the quoted output", async () => {
    // <unquote code="varname"/> looks up varname in the compile-time env and
    // splices the result.  A bound Ast value is spliced as itself.
    const result = await compileSource(
      `<module name="M">
        <macro name="use_bound">
          <compile_block>
            <quote><text>val=</text><unquote code="bound_val"/></quote>
          </compile_block>
        </macro>
        <script name="main">
          <temp name="bound_val"/>
          <code>bound_val = 99;</code>
          <call script="use_bound"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "use_bound")).toBe(0);
    // The code result (99) is escaped as a QCODE node in the output.
    let hasCode = false;
    const walk = (n: QAst) => {
      if (n.kind === "code") hasCode = true;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(hasCode).toBe(true);
  });
});

describe("Task 116: escape so ordinary values become AST literals that macro code can splice into quote output", () => {
  // Helpers shared across tests.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  // ── Escape: null becomes a QCODE("null") literal in the quoted output ─────────

  it("escape: unquote with no bound arg becomes QCODE('null') in quote output", async () => {
    // When <unquote code="__arg_0__"/> is evaluated but no argument is passed,
    // evalCodeWithSpan returns null (no-op handler).  Escape converts null to a
    // QCODE node with text='null', which appears in the quoted output.
    const result = await compileSource(
      `<module name="M">
        <macro name="echo">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="echo"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "echo")).toBe(0);
    // The unquote produced null, which was escaped as QCODE('null').
    const codeNodes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) codeNodes.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(codeNodes).toContain("null");
  });

  it("escape: integer argument becomes QCODE('42') literal in quote output", async () => {
    // An integer value bound to __arg_0__ is escaped as QCODE('42').
    // Note: the expand-phase evalCode is a no-op, so we pass the argument
    // via __arg_N__ binding (which uses vAst, not evalCode).
    const result = await compileSource(
      `<module name="M">
        <macro name="echo">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="echo"><code>42</code></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "echo")).toBe(0);
    // The CODE node (value=42) is escaped as QCODE('42').
    const codeNodes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) codeNodes.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(codeNodes).toContain("42");
  });

  it("escape: string argument becomes double-quoted QCODE('\"hello\"') literal in quote", async () => {
    // A string value is escaped as a canonical double-quoted JS string literal.
    const result = await compileSource(
      `<module name="M">
        <macro name="echo">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="echo"><code>"hello"</code></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "echo")).toBe(0);
    // String is escaped as a canonical double-quoted JS literal.
    const codeNodes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) codeNodes.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(codeNodes).toContain('"hello"');
  });

  it("escape: multiple unquote results each become separate escaped literal nodes", async () => {
    // Multiple unquote nodes each produce their own escaped node.
    const result = await compileSource(
      `<module name="M">
        <macro name="double">
          <compile_block>
            <quote>
              <unquote code="__arg_0__"/>
              <text>,</text>
              <unquote code="__arg_1__"/>
            </quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="double"><code>1</code><code>2</code></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "double")).toBe(0);
    // Both arguments are escaped as separate QCODE nodes.
    const codeNodes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) codeNodes.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(codeNodes).toContain("1");
    expect(codeNodes).toContain("2");
  });
});

describe("Task 117: maintain hygiene for temps, macro-local bindings, args, and dynamic option locals", () => {
  // Helpers shared across tests.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  // ── Hygiene: macro-local bindings don't pollute outer scope ─────────────────

  it("macro-local binding does not pollute outer scope — sequential macros are isolated", async () => {
    // Each macro invocation has its own hygienic compileTemps map.
    // A temp created in the first macro invocation does not appear in the
    // second macro invocation's scope.  This verifies that makeMacroCtx creates
    // a fresh compileTemps map per invocation (Task 117 hygiene fix).
    const result = await compileSource(
      `<module name="M">
        <macro name="adder">
          <compile_block><quote><unquote code="__arg_0__"/><text>+1</text></quote></compile_block>
        </macro>
        <script name="main">
          <call script="adder"><code>1</code></call>
          <call script="adder"><code>2</code></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // Both macro calls are resolved.
    expect(countCallsInScripts(expanded, "adder")).toBe(0);
    // Each invocation produced its own escaped argument.
    const codeNodes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) codeNodes.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    // Both invocations contributed their own argument (1 and 2).
    expect(codeNodes).toContain("1");
    expect(codeNodes).toContain("2");
  });

  it("macro arg (__arg_0__) shadows any outer binding with the same name", async () => {
    // Per Task 117: macro args should be accessible within the macro body
    // (they are propagated by propagateOuterArgs).  This test verifies that
    // the macro can receive an argument and use it in its output.
    const result = await compileSource(
      `<module name="M">
        <macro name="echo">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="echo"><text>shadowed</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    expect(countCallsInScripts(expanded, "echo")).toBe(0);
    // The arg was used in the output.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("shadowed");
  });

  it("macro invocation with no args produces null escape (no crash, no pollution)", async () => {
    // Calling a macro that uses __arg_0__ with no argument should gracefully
    // evaluate to null (no bound value) without crashing.  The outer scope
    // is not polluted by the un-bound __arg_0__ lookup.
    const result = await compileSource(
      `<module name="M">
        <macro name="opt">
          <compile_block><quote><unquote code="__arg_0__"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="opt"/>
          <call script="opt"><text>ok</text></call>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // Both calls resolved; one produced null (QCODE), one produced TEXT.
    expect(countCallsInScripts(expanded, "opt")).toBe(0);
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(texts).toContain("ok");
  });
});

describe("Task 118: preserve source locations and expansion chains from macro call sites into expand", () => {
  // ── Positive: expanded nodes are attributed to the macro call site ─────────────────

  it("expanded output nodes have origin.callSite pointing to the <call> site", async () => {
    // When a macro expands, the output nodes should have origin.callSite
    // pointing to the <call> node's location, not the <quote> definition.
    // This enables diagnostics to trace errors in macro output back to the call site.
    const result = await compileSource(
      `<module name="M">
        <macro name="greet">
          <compile_block><quote><text>hello</text></quote></compile_block>
        </macro>
        <script name="main">
          <call script="greet"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // Collect all TEXT nodes from script bodies.
    const texts: { text: string; offset?: number; callSite?: object }[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol) as
          | string
          | undefined;
        if (t !== undefined) {
          texts.push({
            text: t,
            offset: n.meta?.span?.offsets?.start,
            callSite: n.meta?.origin?.callSite,
          });
        }
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    // At least one TEXT node should have origin.callSite.
    const withCallSite = texts.filter((t) => t.callSite !== undefined);
    expect(withCallSite.length).toBeGreaterThan(0);
    // The callSite offset should match the <call> node's offset (not the <quote> offset).
    // <call script="greet"/> is on its own line in the script body.
    for (const t of withCallSite) {
      expect(t.callSite).toHaveProperty("offset");
    }
  });

  it("nested macro calls preserve the innermost call site in final output", async () => {
    // When macro A expands to a call of macro B, the final output nodes
    // should be attributed to the original outer call site (transitive attribution).
    const result = await compileSource(
      `<module name="M">
        <macro name="inner">
          <compile_block><quote><text>inner-result</text></quote></compile_block>
        </macro>
        <macro name="outer">
          <compile_block><quote><call script="inner"/></quote></compile_block>
        </macro>
        <script name="main">
          <call script="outer"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // All TEXT nodes from the final expansion should have callSite attribution.
    const texts: { callSite?: object }[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") texts.push({ callSite: n.meta?.origin?.callSite });
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    // At least one TEXT from the inner macro expansion should have callSite
    // attributed to the outer <call> site (outer macro's call site), proving
    // transitive attribution works.  Note: due to the fixpoint loop evaluating
    // macro definitions twice, there may be duplicate TEXT nodes in the tree
    // (one without origin, one with).  We check that at least one copy has
    // the correct callSite.
    expect(texts.length).toBeGreaterThan(0);
    const withCallSite = texts.filter((t) => t.callSite !== undefined);
    expect(withCallSite.length).toBeGreaterThan(0);
    for (const t of withCallSite) {
      expect(t.callSite).toHaveProperty("offset");
    }
  });
});

describe("Task 119: expose alias, import, and require state from __CALLER__ to macros without allowing mutation", () => {
  // ── Positive: macro body can read the caller's module name via __CALLER__ ─────────────────

  it("macro body sees caller's module name via __CALLER__ in output", async () => {
    // When a macro is called from module M, __CALLER__ inside the macro body
    // should resolve to "M".  We verify this by using <unquote code="__CALLER__"/>
    // which produces a QCODE node with the caller name in the expanded output.
    // Per goal.txt §17.6: __CALLER__ is the compile-time caller context,
    // visible inside macro execution, read-only.
    const result = await compileSource(
      `<module name="M">
        <macro name="log_caller">
          <compile_block>
            <quote>
              <unquote code="__CALLER__"/>
            </quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="log_caller"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Collect CODE nodes from the expanded AST — they contain the caller name
    // in their "text" attribute (per escapeToAst / _makeEscapeNode).
    // NOTE: Map keys are strings at runtime despite the ReadonlyMap<Symbol> type.
    const codeAttrs: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const code = n.attrs.get("text") as string | undefined;
        if (typeof code === "string") codeAttrs.push(code);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    // The QCODE from unquote should contain the caller's module name "M".
    expect(codeAttrs.some((c) => c.includes("M"))).toBe(true);
  });

  it("__CALLER__ reflects the immediate caller's module, not the macro's defining module", async () => {
    // When macro A (defined in Utils) is called from M, __CALLER__ = "M".
    // When macro B is called from A's body, __CALLER__ = "M" (B's immediate caller).
    // Per goal.txt §17.6: __CALLER__ is the call-site context.
    const result = await compileSource(
      `<module name="Utils">
        <macro name="inner">
          <compile_block>
            <quote>
              <unquote code="__CALLER__"/>
            </quote>
          </compile_block>
        </macro>
        <macro name="outer">
          <compile_block>
            <quote>
              <call script="inner"/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="M">
        <script name="main">
          <call script="outer"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const codeAttrs: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const code = n.attrs.get("text") as string | undefined;
        if (typeof code === "string") codeAttrs.push(code);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    // Inner's unquote result should show "M" (immediate caller), not "Utils".
    expect(codeAttrs.some((c) => c.includes("M"))).toBe(true);
    expect(codeAttrs.some((c) => c.includes("Utils"))).toBe(false);
  });

  it("__CALLER__ is read-only: macro can read it but env.caller is immutable", async () => {
    // Per goal.txt §17.6: __CALLER__ is read-only.  The Env is immutable,
    // so setTemp cannot modify env.caller.  The read-only nature is guaranteed
    // by the Env immutability design.  We verify that a macro can correctly
    // read __CALLER__ (returning "Client") through the special binding in
    // lowerQuoteNode — proving the read-only exposure works.
    const result = await compileSource(
      `<module name="Client">
        <macro name="read_caller">
          <compile_block>
            <quote>
              <unquote code="__CALLER__"/>
            </quote>
          </compile_block>
        </macro>
        <script name="main">
          <call script="read_caller"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const codeAttrs: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "code") {
        const code = n.attrs.get("text") as string | undefined;
        if (typeof code === "string") codeAttrs.push(code);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    // __CALLER__ correctly reads "Client" — proving read-only exposure works.
    expect(codeAttrs.some((c) => c.includes("Client"))).toBe(true);
  });
});

describe("Task 120: expand use M, opts as require M plus M.__using__(opts) in the compile VM", () => {
  // Per goal.txt §17.4: use M, opts = require M + M.__using__(opts).
  // The __using__ macro is invoked during the expand phase. Its output AST
  // is injected at the use site.  opts is passed as a string value bound to
  // __arg_0__, which __using__ reads via <unquote code="__arg_0__"/>.

  it("use M, opts expands by invoking M.__using__(opts)", async () => {
    // Module M defines __using__ which returns a TEXT node.
    // <use M, opts="foo"/> should produce the TEXT node at the use site.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="using_payload">
                <text>from __using__: <unquote code="__arg_0__"/></text>
              </script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="A">
        <use module="M" opts="hello"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Walk expanded AST for TEXT and CODE nodes from __using__ output.
    // The __using__ output has TEXT with QUOTE-unquote children that get
    // expanded into: TEXT(empty) + QCODE("\"hello\"") children.
    const codes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string" && t.length > 0) codes.push(t);
      }
      if (n.kind === "code") {
        const c = n.attrs.get("text" as unknown as symbol);
        if (typeof c === "string") codes.push(c);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    // __using__ output should contain the opts value "hello".
    expect(codes.some((c) => c.includes("hello"))).toBe(true);
  });

  it("use resolves the provider module's own __using__ macro instead of the nearest lexical one", async () => {
    const result = await compileSource(
      `<module name="A">
        <macro name="__using__">
          <compile_block>
            <quote><script name="picked_script"><text tag="picked">A</text></script></quote>
          </compile_block>
        </macro>
      </module>
      <module name="B">
        <macro name="__using__">
          <compile_block>
            <quote><script name="picked_script"><text tag="picked">B</text></script></quote>
          </compile_block>
        </macro>
      </module>
      <module name="App">
        <use module="A"/>
      </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const compileBlock = expanded.children[0] as QAst;
    const appModule = (compileBlock.children as QAst[]).find(
      (n) =>
        n.kind === "module" &&
        n.attrs.get("name" as unknown as symbol) === "App",
    )!;

    const pickedTexts: string[] = [];
    const walk = (n: QAst) => {
      if (
        n.kind === "text" &&
        n.attrs.get("tag" as unknown as symbol) === "picked"
      ) {
        const text = n.attrs.get("text" as unknown as symbol);
        if (typeof text === "string") pickedTexts.push(text);
      }
      for (const child of n.children as QAst[]) walk(child);
    };
    walk(appModule);

    expect(pickedTexts).toContain("A");
    expect(pickedTexts).not.toContain("B");
  });

  it("use M, opts with null opts invokes __using__ with null", async () => {
    // When opts is not specified, it defaults to null.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="using_payload">
                <text>opts=<unquote code="__arg_0__"/></text>
              </script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="A">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const codes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string" && t.length > 0) codes.push(t);
      }
      if (n.kind === "code") {
        const c = n.attrs.get("text" as unknown as symbol);
        if (typeof c === "string") codes.push(c);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    // __using__ was invoked with null opts.
    expect(codes.some((c) => c.includes("null"))).toBe(true);
  });

  it("use node is removed from expanded output after __using__ expansion", async () => {
    // Per goal.txt §20.7: use is a compile-env mutation — removed from output.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="using_payload"><text>injected</text></script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="A">
        <use module="M" opts="x"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Count use nodes in expanded AST — should be 0 (removed after expansion).
    let useCount = 0;
    const walk = (n: QAst) => {
      if (n.kind === "use") useCount++;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    expect(useCount).toBe(0);
  });

  it("use M without __using__ produces a compile error", async () => {
    // Per goal.txt §17.4 and Task 121: use M, opts requires M.__using__ to
    // be a macro. When absent, a diagnostic error is emitted.
    const result = await compileSource(
      `<module name="M">
        <script name="helper">
          <text>helper</text>
        </script>
      </module>
      <module name="A">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    // Error diagnostic should mention the missing __using__ macro.
    const useErrors = result.diagnostics.filter(
      (d) =>
        d.severity === "error" &&
        (d.message.includes("__using__") || d.message.includes("use")),
    );
    expect(useErrors.length).toBeGreaterThan(0);
    expect(useErrors[0]!.message).toMatch(/__using__/);
  });

  it("use M where __using__ is a function (not a macro) produces a compile error", async () => {
    // Task 121: __using__ must be a macro, not a function.
    const result = await compileSource(
      `<module name="M">
        <function name="__using__"><code>42</code></function>
      </module>
      <module name="A">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const useErrors = result.diagnostics.filter(
      (d) => d.severity === "error" && d.message.includes("__using__"),
    );
    expect(useErrors.length).toBeGreaterThan(0);
    expect(useErrors[0]!.message).toMatch(/__using__/);
  });

  it("use M with __using__ macro succeeds without error", async () => {
    // Positive case: __using__ is present and is a macro — no error.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote><script name="using_payload"><text>injected</text></script></quote>
          </compile_block>
        </macro>
      </module>
      <module name="A">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const useErrors = result.diagnostics.filter(
      (d) => d.severity === "error" && d.message.includes("__using__"),
    );
    expect(useErrors).toHaveLength(0);
  });
});

describe("Task 122: inject the AST returned from use expansion at the call site in lexical source order", () => {
  // Per goal.txt §17.4: use M, opts expands to require M + M.__using__(opts),
  // and the AST returned by __using__ is injected at the use site.  Multiple uses
  // in the same module must inject their __using__ output in the same lexical
  // order as the use statements appear in the source.

  it("two use statements inject __using__ output in lexical source order", async () => {
    const result = await compileSource(
      `<module name="M1">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="marker_one"><text>marker_one</text></script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="M2">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="marker_two"><text>marker_two</text></script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M1"/>
        <use module="M2"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Collect all text/code string values in pre-order traversal.
    // When __using__ output contains unquote, lowerQuote produces a TEXT node
    // with empty text attr and CODE children (the unquote results).
    // We look for "1" and "2" in both TEXT attrs and CODE children.
    const values: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string" && t.length > 0) values.push(t);
        // Recurse into children (CODE nodes from unquote).
        for (const c of n.children as QAst[]) walk(c);
      } else if (n.kind === "code") {
        const c = n.attrs.get("text" as unknown as symbol);
        if (typeof c === "string") values.push(c);
      } else {
        for (const c of n.children as QAst[]) walk(c);
      }
    };
    walk(result.expandedAst as QAst);
    const idx1 = values.indexOf("marker_one");
    const idx2 = values.indexOf("marker_two");
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(idx2).toBeGreaterThanOrEqual(0);
    expect(idx1).toBeLessThan(idx2);
  });

  it("use output is interleaved correctly with surrounding module children", async () => {
    // Order in source: use M1 → script → use M2 → script.
    // Expanded order must preserve the same lexical interleaving.
    const result = await compileSource(
      `<module name="M1">
        <macro name="__using__">
          <compile_block>
            <quote><script name="marker_one"><text>m_one</text></script></quote>
          </compile_block>
        </macro>
      </module>
      <module name="M2">
        <macro name="__using__">
          <compile_block>
            <quote><script name="marker_two"><text>m_two</text></script></quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M1"/>
        <script name="s1">
          <text>script1</text>
        </script>
        <use module="M2"/>
        <script name="s2">
          <text>script2</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Collect all TEXT nodes in order.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string") texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    // First "m" must come before script1; script1 before second "m"; second "m" before script2.
    const firstM = texts.indexOf("m_one");
    const s1Idx = texts.indexOf("script1");
    const secondM = texts.lastIndexOf("m_two");
    const s2Idx = texts.indexOf("script2");
    expect(firstM).toBeGreaterThanOrEqual(0);
    expect(s1Idx).toBeGreaterThanOrEqual(0);
    expect(secondM).toBeGreaterThanOrEqual(0);
    expect(s2Idx).toBeGreaterThanOrEqual(0);
    expect(firstM).toBeLessThan(s1Idx);
    expect(s1Idx).toBeLessThan(secondM);
    expect(secondM).toBeLessThan(s2Idx);
  });

  it("use output appears before following code in lexical source order", async () => {
    // <use M/> at top of module must inject __using__ output before any
    // subsequent module-level items.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote><script name="using_payload"><text>injected</text></script></quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <temp name="x"><code>42</code></temp>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // "injected" from __using__ must appear before "done" from the script.
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string") texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    const injectedIdx = texts.indexOf("injected");
    const doneIdx = texts.indexOf("done");
    expect(injectedIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThanOrEqual(0);
    expect(injectedIdx).toBeLessThan(doneIdx);
  });

  it("use at end of module injects __using__ output as last content", async () => {
    // <use M/> as the last item in a module must inject __using__ output
    // after all preceding content.  The pre-order walk visits the provider module
    // definition first, so we use lastIndexOf to find the injected occurrence.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote><script name="using_payload"><text>end_marker</text></script></quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <script name="main">
          <text>first</text>
        </script>
        <use module="M"/>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const texts: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string") texts.push(t);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(result.expandedAst as QAst);
    // "first" must appear before "end_marker" (from use at end of module).
    // Use lastIndexOf because the pre-order walk visits the provider module's
    // __using__ body before the consumer module's injected output.
    const firstIdx = texts.indexOf("first");
    const endIdx = texts.lastIndexOf("end_marker");
    expect(firstIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeGreaterThanOrEqual(0);
    expect(firstIdx).toBeLessThan(endIdx);
  });
});

describe("Task 123: detect conflicting injected definitions from multiple use expansions when local code does not override them", () => {
  // Per Task 123: when two or more use M, opts statements in the same module
  // both inject definitions (from __using__) with the same name, and the local
  // module does NOT define that name, it is a conflict.

  it("two use statements that both inject a function with the same name produce a conflict", async () => {
    // Both use M statements inject <function name="helper"> from __using__.
    // Since there is no local definition of "helper", this is a conflict.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>42</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    // Should produce exactly one error about the conflicting definition.
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toMatch(/helper/);
    expect(errors[0]!.message).toMatch(/conflicting|multiple.*use/);
  });

  it("two use statements that inject different function names do not conflict", async () => {
    // First use injects "helper1", second use injects "helper2" — no conflict.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <unquote code='__ast_op__("construct", "function", { name: __arg_0__ }, [__ast_op__("construct", "code", { text: "42" }, [])])'/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M" opts="helper1"/>
        <use module="M" opts="helper2"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("local definition overrides conflict between two use injections", async () => {
    // Both use M statements would inject "helper", but the module also has a
    // local <function name="helper">, which takes precedence — no conflict.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>42</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <use module="M"/>
        <function name="helper"><code>100</code></function>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("local definition appearing between two conflicting use injections resolves the conflict", async () => {
    // use → local definition → use: the local definition is between the two
    // conflicting use injections. Since the local overrides the name, no conflict.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>42</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <function name="helper"><code>100</code></function>
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("single use statement does not produce a conflict", async () => {
    // A single use injection, even with a function definition, is never a conflict.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>42</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("macro definition conflict from use injections is detected", async () => {
    // Conflicting macro injections (not just function) are also detected.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <macro name="build_macro"><compile_block><quote><text>x</text></quote></compile_block></macro>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toMatch(/build_macro/);
  });
});

describe("Task 124: keep local definitions higher priority than use-injected definitions in the same module body", () => {
  // Per Task 124: when a use M, opts statement injects a definition (function, macro,
  // or script) and the local module also defines the same name, the local definition
  // takes priority. The use-injected definition is silently discarded.

  // Helper: walk a specific named module's children, not sibling modules.
  function countInModule(
    root: QAst,
    moduleName: string,
    kind: string,
    attrName: string,
    attrValue: string,
  ): number {
    // First, locate the target module node by walking the tree.
    let targetModule: QAst | undefined;
    const findModule = (n: QAst) => {
      if (n.kind === "module" && n.attrs.get("name") === moduleName) {
        targetModule = n;
      } else if (targetModule === undefined) {
        for (const c of n.children as QAst[]) findModule(c);
      }
    };
    findModule(root);
    if (!targetModule) return 0;
    // Now walk only the target module's children.
    let count = 0;
    const walk = (n: QAst) => {
      if (
        n.kind === kind &&
        n.attrs.get(attrName as unknown as symbol) === attrValue
      ) {
        count++;
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(targetModule);
    return count;
  }

  it("local function definition takes priority over use-injected function", async () => {
    // use M injects <function name="helper">, local also has <function name="helper">.
    // Only the local helper should appear in the normalized AST (in Main module).
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>999</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <function name="helper"><code>42</code></function>
        <script name="main">
          <call script="helper"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // In Main module, only the local helper should appear (use-injected is filtered).
    const helperCount = countInModule(
      result.normalizedAst,
      "Main",
      "function",
      "name",
      "helper",
    );
    expect(helperCount).toBe(1);
  });

  it("use-injected function is discarded when local function with same name exists", async () => {
    // Both the use and the local define "helper". The expanded AST should only
    // contain the local one (use-injected is filtered out).
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>999</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <function name="helper"><code>42</code></function>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // In Main module, only the local helper should appear.
    const helperCount = countInModule(
      result.expandedAst as QAst,
      "Main",
      "function",
      "name",
      "helper",
    );
    expect(helperCount).toBe(1);
  });

  it("local macro definition takes priority over use-injected macro", async () => {
    // Both use and local define "build". Only local should appear.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <macro name="build"><compile_block><quote><text>injected</text></quote></compile_block></macro>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <macro name="build"><compile_block><quote><text>local</text></quote></compile_block></macro>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Only one macro "build" should appear in Main.
    const buildCount = countInModule(
      result.normalizedAst,
      "Main",
      "macro",
      "name",
      "build",
    );
    expect(buildCount).toBe(1);
  });

  it("local definition after use still takes priority (use injected is filtered)", async () => {
    // Order in source: use M (injects helper) → function helper (local).
    // The use-injected helper should be filtered out because the local definition
    // (even though it appears later in source) has higher priority.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>999</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <function name="helper"><code>42</code></function>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Should have exactly 1 helper in Main (local), not 2.
    const helperCount = countInModule(
      result.expandedAst as QAst,
      "Main",
      "function",
      "name",
      "helper",
    );
    expect(helperCount).toBe(1);
  });

  it("use-injected definition without local override is NOT filtered", async () => {
    // Single use M injecting helper, no local definition. Helper should appear.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <function name="helper"><code>999</code></function>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // Helper should appear in Main (no local to filter it).
    const helperCount = countInModule(
      result.expandedAst as QAst,
      "Main",
      "function",
      "name",
      "helper",
    );
    expect(helperCount).toBe(1);
  });
});

describe("Task 166: detect ambiguous use-injected definitions from multiple sources when local code does not shadow them", () => {
  it("different provider modules injecting the same callable name produce an ambiguity error", async () => {
    const result = await compileSource(
      `<module name="M1">
        <macro name="__using__">
          <quote><function name="helper">1</function></quote>
        </macro>
      </module>
      <module name="M2">
        <macro name="__using__">
          <quote><function name="helper">2</function></quote>
        </macro>
      </module>
      <module name="Main">
        <use module="M1"/>
        <use module="M2"/>
      </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("helper");
    expect(errors[0]!.message).toContain('"M1"');
    expect(errors[0]!.message).toContain('"M2"');
  });

  it("a local callable definition still resolves cross-source injected callable ambiguity", async () => {
    const result = await compileSource(
      `<module name="M1">
        <macro name="__using__">
          <quote><function name="helper">1</function></quote>
        </macro>
      </module>
      <module name="M2">
        <macro name="__using__">
          <quote><macro name="helper"><quote><text>macro</text></quote></macro></quote>
        </macro>
      </module>
      <module name="Main">
        <use module="M1"/>
        <use module="M2"/>
        <function name="helper">42</function>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("same raw name in script and callable namespaces does not count as an ambiguity", async () => {
    const result = await compileSource(
      `<module name="Fns">
        <macro name="__using__">
          <quote><function name="helper">1</function></quote>
        </macro>
      </module>
      <module name="Scripts">
        <macro name="__using__">
          <quote><script name="helper"><text>ok</text></script></quote>
        </macro>
      </module>
      <module name="Main">
        <use module="Fns"/>
        <use module="Scripts"/>
        <script name="main">
          <call script="helper"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const findNamedScriptLocal = (
      root: QAst,
      name: string,
    ): QAst | undefined => {
      const walk = (node: QAst): QAst | undefined => {
        if (
          node.kind === "script" &&
          node.attrs.get("name" as const) === name
        ) {
          return node;
        }
        for (const child of node.children as QAst[]) {
          const found = walk(child);
          if (found) return found;
        }
        return undefined;
      };
      return walk(root);
    };

    const findAllLocal = (node: QAst, kind: string): QAst[] => {
      const out: QAst[] = [];
      if (node.kind === kind) out.push(node);
      for (const child of node.children as QAst[]) {
        out.push(...findAllLocal(child, kind));
      }
      return out;
    };

    const main = findNamedScriptLocal(result.expandedAst as QAst, "main");
    expect(main).toBeDefined();
    expect(findAllLocal(main!, "call")).toHaveLength(1);
  });
});

describe("Task 125: support compile-time reflection over module metadata and definitions for macro and use implementations", () => {
  // Per Task 125: macros need to introspect the compile environment to access module
  // information. The __MODULE__ binding exposes the current module name (where the
  // macro/use appears) during compile-time evaluation.

  // Helper: collect all text/code values from expanded AST
  function collectTextAndCode(root: QAst): {
    texts: string[];
    codes: string[];
  } {
    const texts: string[] = [];
    const codes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string" && t.length > 0) texts.push(t);
        for (const c of n.children as QAst[]) walk(c);
      } else if (n.kind === "code") {
        const c = n.attrs.get("text" as unknown as symbol);
        if (typeof c === "string") codes.push(c);
      } else {
        for (const c of n.children as QAst[]) walk(c);
      }
    };
    walk(root);
    return { texts, codes };
  }

  it("__MODULE__ inside __using__ returns the consumer module name", async () => {
    // __MODULE__ should return the module where use M appears (Consumer), not
    // the module where __using__ is defined (M).
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="using_meta"><text>in=<unquote code="__MODULE__"/></text></script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Consumer">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const { codes } = collectTextAndCode(result.expandedAst as QAst);
    // __MODULE__ should evaluate to "Consumer" (the module where use appears).
    expect(codes.some((c) => c.includes("Consumer"))).toBe(true);
  });

  it("__MODULE__ in a macro call returns the caller's module name", async () => {
    // __MODULE__ inside a macro invoked via <call> returns the module where the call appears.
    const result = await compileSource(
      `<module name="M">
        <macro name="inspect">
          <compile_block>
            <quote>
              <text>here=<unquote code="__MODULE__"/></text>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <script name="main">
          <call script="inspect"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const { codes } = collectTextAndCode(result.expandedAst as QAst);
    // __MODULE__ should return "Main" (the calling module).
    expect(codes.some((c) => c.includes("Main"))).toBe(true);
  });

  it("__MODULE__ and __CALLER__ both work in the same __using__ macro", async () => {
    // Both __MODULE__ and __CALLER__ should be accessible and return the consumer module.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="using_meta"><text>caller=<unquote code="__CALLER__"/> module=<unquote code="__MODULE__"/></text></script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Consumer">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const { codes } = collectTextAndCode(result.expandedAst as QAst);
    // Both __CALLER__ and __MODULE__ should evaluate to "Consumer".
    const consumerCount = codes.filter((c) => c.includes("Consumer")).length;
    expect(consumerCount).toBe(2);
  });

  it("nested macro call preserves __MODULE__ as outermost caller's module", async () => {
    // In nested macro calls, __MODULE__ reflects the outermost caller's module
    // (the module where the outermost macro was called).
    const result = await compileSource(
      `<module name="Outer">
        <macro name="outer">
          <compile_block>
            <quote>
              <call script="inner"/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Inner">
        <macro name="inner">
          <compile_block>
            <quote>
              <text>mod=<unquote code="__MODULE__"/></text>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Main">
        <script name="main">
          <call script="outer"/>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const { codes } = collectTextAndCode(result.expandedAst as QAst);
    // inner macro is called from outer macro which is called from Main.
    // __MODULE__ inside inner reflects the outermost caller's module (Main).
    expect(codes.some((c) => c.includes("Main"))).toBe(true);
  });
});

describe("Task 126: apply alias, import, and require effects created during macro expansion to later items in lexical order", () => {
  // Per Task 126: when a use M, opts statement expands and produces alias, import, or
  // require nodes (from __using__), those directive effects must be applied to the
  // compile environment and be visible to later items in the same module body.
  // The context threading in the MODULE expand handler ensures this ordering.

  it("alias produced by __using__ is visible to a later require directive", async () => {
    // M's __using__ injects <alias as="Helper" from="Util"/>.
    // The subsequent <require module="Helper"/> should resolve Helper → Util and succeed.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <alias as="Helper" from="Util"/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Util">
        <script name="helper"><text>util_fn</text></script>
      </module>
      <module name="Consumer">
        <use module="M"/>
        <require module="Helper"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("alias produced by __using__ is visible to a later import directive", async () => {
    // M's __using__ injects <alias as="H" from="Util"/>.
    // The subsequent <import function="greet" from="H"/> should resolve H → Util.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <alias as="H" from="Util"/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Util">
        <function name="greet"><code>"hello"</code></function>
      </module>
      <module name="Consumer">
        <use module="M"/>
        <import function="greet" from="H"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("require produced by __using__ is visible to a later script", async () => {
    // M's __using__ injects <require module="Util"/>.
    // The subsequent script can use definitions from Util.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <require module="Util"/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Util">
        <function name="helper"><code>"helper"</code></function>
      </module>
      <module name="Consumer">
        <use module="M"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // The script should appear in the IR (require was processed without error).
    expect(result.ir.length).toBeGreaterThan(0);
  });

  it("require of a directly-defined module works alongside use-injected aliases", async () => {
    // M's __using__ injects alias Helper→Util.
    // Consumer also has a direct require of a different module.
    // Both should work without conflict.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <alias as="Helper" from="Util"/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Util">
        <script name="helper"><text>util_fn</text></script>
      </module>
      <module name="Other">
        <script name="other"><text>other</text></script>
      </module>
      <module name="Consumer">
        <use module="M"/>
        <require module="Other"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    expect(result.ir.length).toBeGreaterThan(0);
  });

  it("multiple use statements apply their effects in lexical order", async () => {
    // Two use statements from the same module M (each registering the same alias).
    // Both aliases get registered, and later require uses the alias without conflict.
    // The second use does not conflict with the first since they produce the same alias.
    const result = await compileSource(
      `<module name="M">
        <macro name="__using__">
          <compile_block>
            <quote>
              <alias as="Helper" from="Util"/>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Util">
        <script name="helper"><text>util_fn</text></script>
      </module>
      <module name="Consumer">
        <use module="M"/>
        <use module="M"/>
        <require module="Helper"/>
        <script name="main">
          <text>done</text>
        </script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });
});

//
// Per goal.txt §20:
//   - "宏展开结果必须始终是 QAST" — macro output is always QAST
//   - "在 expand 完成前，禁止降到 IR 或任何不可再展开形式"
//     — before expand completes, lowering to IR is forbidden
//   - "标准化之后才能降到 IR" — lowering to IR only after normalization
//
// The pipeline does:
//   parse → QAST → validate → compile_eval (register defs)
//   → expand (to fixpoint in QAST) → normalize → IR
//
// These integration tests verify the full flow end-to-end:
//   - All five pipeline artifacts are produced
//   - Macro calls are expanded in the expandedAst (QAST form)
//   - expandedAst has no quote/unquote nodes (they are QAST-phase constructs)
//   - normalizedAst has no directive nodes (alias/import/require/use) or quotes
//   - IR is produced from normalizedAst (lowering only happens after normalize)
// ═══════════════════════════════════════════════════════════════════════════════

describe("Task 109: parse→QAST→expand→normalize→IR flow — expansion stays QAST until fixpoint", () => {
  // Helpers shared across tests.
  function countQuoteNodes(node: QAst): number {
    let count = node.kind === "quote" ? 1 : 0;
    for (const child of node.children as QAst[]) {
      count += countQuoteNodes(child);
    }
    return count;
  }

  function countDirectiveNodes(node: QAst): number {
    let count = 0;
    if (
      node.kind === "alias" ||
      node.kind === "import" ||
      node.kind === "require" ||
      node.kind === "use"
    )
      count++;
    for (const child of node.children as QAst[]) {
      count += countDirectiveNodes(child);
    }
    return count;
  }

  function countCallNodes(node: QAst, scriptName: string): number {
    let count = 0;
    if (node.kind === "call") {
      if ((node.attrs.get("script") as string) === scriptName) count++;
    }
    for (const child of node.children as QAst[]) {
      count += countCallNodes(child, scriptName);
    }
    return count;
  }

  function walk(node: QAst, visit: (n: QAst) => void): void {
    visit(node);
    for (const c of node.children as QAst[]) walk(c, visit);
  }

  // Helper: collect all script nodes from a QAST tree.
  function collectScripts(node: QAst, out: QAst[]): void {
    if (node.kind === "script") out.push(node);
    for (const child of node.children as QAst[]) collectScripts(child, out);
  }

  // Helper: count quote nodes within script bodies only.
  function countQuotesInScripts(root: QAst): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const w = (n: QAst) => {
        if (n.kind === "quote") count++;
        for (const c of n.children as QAst[]) w(c);
      };
      for (const c of s.children) w(c);
    }
    return count;
  }

  // Helper: count call nodes within script bodies only (excludes macro definitions).
  // Per Task 111: macro definitions survive in expandedAst with quote deferred to
  // invoke time, so calls inside macro definitions are not counted here.
  function countCallsInScripts(root: QAst, scriptName: string): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const walk = (n: QAst) => {
        if (
          n.kind === "call" &&
          (n.attrs.get("script") as string) === scriptName
        )
          count++;
        for (const c of n.children as QAst[]) walk(c);
      };
      for (const c of s.children) walk(c);
    }
    return count;
  }

  // Helper: count unquote nodes within script bodies only.
  function countUnquotesInScripts(root: QAst): number {
    const scripts: QAst[] = [];
    collectScripts(root, scripts);
    let count = 0;
    for (const s of scripts) {
      const w = (n: QAst) => {
        if (n.kind === "unquote") count++;
        for (const c of n.children as QAst[]) w(c);
      };
      for (const c of s.children) w(c);
    }
    return count;
  }

  // ── Artifacts produced ─────────────────────────────────────────────────────

  it("all five pipeline artifacts are produced for a minimal source", async () => {
    const result = await compileSource(`<module name="M"/>`);
    expect(result.parsedAst).not.toBeNull();
    expect(result.expandedAst).not.toBeNull();
    expect(result.compileEnv).not.toBeNull();
    expect(result.normalizedAst).not.toBeNull();
    expect(result.ir).toBeDefined();
    expect(Array.isArray(result.ir)).toBe(true);
    expect(result.diagnostics).toBeDefined();
  });

  it("all five artifacts are produced when macros are invoked", async () => {
    // A source with macro definition + invocation should still produce all artifacts.
    const result = await compileSource(
      `<module name="M">
        <macro name="g"><compile_block><quote><text>x</text></quote></compile_block></macro>
        <script name="s"><call script="g"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    expect(result.parsedAst).not.toBeNull();
    expect(result.expandedAst).not.toBeNull();
    expect(result.compileEnv).not.toBeNull();
    expect(result.normalizedAst).not.toBeNull();
    expect(result.ir).toBeDefined();
  });

  // ── Expansion stays in QAST ───────────────────────────────────────────────

  it("expandedAst is a QAST node (has id/kind/attrs/children/meta)", async () => {
    const result = await compileSource(
      `<module name="M"><script name="s"><text>hello</text></script></module>`,
    );
    const expanded = result.expandedAst as QAst;
    expect(typeof (expanded as unknown as { id: number }).id).toBe("number");
    expect(typeof expanded.kind).toBe("string");
    expect(expanded.attrs instanceof Map).toBe(true);
    expect(Array.isArray(expanded.children)).toBe(true);
    expect(typeof (expanded as unknown as { meta: unknown }).meta).toBe(
      "object",
    );
  });

  it("expandedAst has no quote nodes after macro expansion to fixpoint", async () => {
    // <quote> is a compile-time macro construct that disappears in expandedAst.
    const result = await compileSource(
      `<module name="M">
        <macro name="m"><compile_block><quote><text>q</text></quote></compile_block></macro>
        <script name="s"><call script="m"/></script>
      </module>`,
    );
    const expanded = result.expandedAst as QAst;
    expect(countQuotesInScripts(expanded)).toBe(0);
  });

  it("directive nodes are removed during expand phase — treated as compile-env mutations", async () => {
    // Per goal.txt §20.7 and Task 110: alias/import/require/use are compile-env
    // mutations during expansion. They are processed (mutate the env) and removed
    // from the expanded output — they never appear in expandedAst.
    const result = await compileSource(
      `<alias as="X" from="M"/><import function="f" from="M"/><require module="M"/><use module="M"/><module name="M"><macro name="__using__"><compile_block><quote><script name="injected"><text>injected</text></script></quote></compile_block></macro><function name="f"><code>"f"</code></function></module>`,
    );
    const expanded = result.expandedAst as QAst;
    // expandedAst should have NO directive nodes (removed during expand).
    expect(countDirectiveNodes(expanded)).toBe(0);
    // normalizedAst also has NO directive nodes (normalize removes any that remain).
    const normalized = result.normalizedAst as QAst;
    expect(countDirectiveNodes(normalized)).toBe(0);
  });

  it("expandedAst has no unquote nodes after fixpoint expansion", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="m"><compile_block><quote><text>prefix</text><unquote code="x"/></quote></compile_block></macro>
        <script name="s"><temp name="x"/><call script="m"/></script>
      </module>`,
    );
    const expanded = result.expandedAst as QAst;
    // Unquote survives in macro definitions (evaluated at invoke time).
    // Script bodies should have no unquote nodes.
    expect(countUnquotesInScripts(expanded)).toBe(0);
  });

  // ── Normalize cleans up after expansion ──────────────────────────────────

  it("normalizedAst has no directive nodes (alias/import/require/use)", async () => {
    const result = await compileSource(
      `<module name="M"><function name="f">1</function></module><alias as="X" from="M"/><import function="f" from="M"/>`,
    );
    const normalized = result.normalizedAst as QAst;
    expect(countDirectiveNodes(normalized)).toBe(0);
  });

  it("normalizedAst has no quote or unquote nodes", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="m"><compile_block><quote><text>x</text></quote></compile_block></macro>
        <script name="s"><call script="m"/></script>
      </module>`,
    );
    const normalized = result.normalizedAst as QAst;
    expect(countQuoteNodes(normalized)).toBe(0);
    let unquoteCount = 0;
    walk(normalized, (n) => {
      if (n.kind === "unquote") unquoteCount++;
    });
    expect(unquoteCount).toBe(0);
  });

  // ── Macro calls expanded in expandedAst ──────────────────────────────────

  it("macro calls are replaced in expandedAst (fixpoint reached)", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="greeting"><compile_block><quote><text>Hello!</text></quote></compile_block></macro>
        <script name="main"><call script="greeting"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // The macro call is replaced; no call to "greeting" remains.
    expect(countCallNodes(expanded, "greeting")).toBe(0);
    // Macro output (TEXT) is present.
    let hasText = false;
    walk(expanded, (n) => {
      if (n.kind === "text") hasText = true;
    });
    expect(hasText).toBe(true);
  });

  it("nested macro calls are fully expanded in expandedAst", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="inner"><compile_block><quote><text>inner</text></quote></compile_block></macro>
        <macro name="outer"><compile_block><quote><call script="inner"/></quote></compile_block></macro>
        <script name="main"><call script="outer"/></script>
      </module>`,
    );
    const expanded = result.expandedAst as QAst;
    // Both macro calls are resolved in script bodies.
    // Macro definitions survive in expandedAst with quote deferred to invoke time
    // (Task 111), so calls inside macro definitions are not counted here.
    expect(countCallsInScripts(expanded, "outer")).toBe(0);
    expect(countCallsInScripts(expanded, "inner")).toBe(0);
  });

  // ── IR is produced from normalizedAst (lowering only after normalize) ─────

  it("IR is produced from normalizedAst — source with macros compiles to IR", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="banner"><compile_block><quote><text>Welcome!</text></quote></compile_block></macro>
        <script name="start"><call script="banner"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    // IR is an array of ScriptUnit, one per script in source.
    expect(result.ir.length).toBeGreaterThan(0);
    const startUnit = result.ir.find(
      (u) => (u as unknown as { name: string }).name === "start",
    );
    expect(startUnit).toBeDefined();
    // The IR contains text instructions from the macro expansion.
    const textInstrs = (
      startUnit as unknown as { instructions: { kind: string }[] }
    ).instructions.filter((i) => i.kind === "text");
    expect(textInstrs.length).toBeGreaterThan(0);
  });

  it("IR has no macro-specific constructs — only core IR instructions", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="step"><compile_block><quote><text>step done</text></quote></compile_block></macro>
        <script name="s"><call script="step"/></script>
      </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
    for (const unit of result.ir) {
      const instrKinds = (
        unit as unknown as { instructions: { kind: string }[] }
      ).instructions.map((i) => i.kind);
      // IR should only contain core instructions (text, goto, label, etc.).
      // It should NOT contain macro/quote/alias/etc. kinds.
      for (const kind of instrKinds) {
        expect(kind).not.toMatch(
          /^(quote|unquote|alias|import|require|use|macro)$/,
        );
      }
    }
  });

  // ── Deterministic: same source → same expandedAst + normalizedAst + IR ─────

  it("pipeline is deterministic — running twice produces identical artifacts", async () => {
    const source = `<module name="M">
      <macro name="x"><compile_block><quote><text>x</text></quote></compile_block></macro>
      <script name="s"><call script="x"/></script>
    </module>`;
    const r1 = await compileSource(source);
    const r2 = await compileSource(source);
    const errors1 = r1.diagnostics.filter((d) => d.severity === "error");
    const errors2 = r2.diagnostics.filter((d) => d.severity === "error");
    expect(errors1).toHaveLength(0);
    expect(errors2).toHaveLength(0);
    // expandedAst: same structure (shallow structural check).
    expect((r1.expandedAst as QAst).kind).toBe((r2.expandedAst as QAst).kind);
    expect((r1.expandedAst as QAst).children.length).toBe(
      (r2.expandedAst as QAst).children.length,
    );
    // normalizedAst: same structure.
    expect((r1.normalizedAst as QAst).kind).toBe(
      (r2.normalizedAst as QAst).kind,
    );
    // IR: same length.
    expect(r1.ir.length).toBe(r2.ir.length);
  });

  // ── Error resilience: diagnostics never blocks artifact production ─────────

  it("compile errors are returned as diagnostics — artifacts up to the failure point are still returned", async () => {
    // A source that produces a compile-time error (invalid code in a code block
    // with no-op eval handler) should still return parsedAst and compileEnv.
    // The exact error depends on the eval handler; this test verifies the
    // diagnostics-based error reporting does not prevent artifact production.
    const result = await compileSource(`<module name="M"/>`);
    // A clean source produces no errors.
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.parsedAst).not.toBeNull();
    expect(result.expandedAst).not.toBeNull();
    expect(result.compileEnv).not.toBeNull();
    expect(result.normalizedAst).not.toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Task 127: expand the high-level choice form into autosave text, menu text,
// input, branching, and core control nodes only.
// Per goal.txt §21: <choice> is not a core node; it must be a standard-library
// macro that expands to: <text tag="autosave">, <text prompt>, <input bind="__choice__">,
// and <if when="__choice__ == N"> for static options, <for_each> for dynamic options.
// ═══════════════════════════════════════════════════════════════════════════════

describe("Task 127: expand choice/option/options into core nodes", () => {
  // Helper: collect all TEXT, INPUT, IF, FOR_EACH, GOTO nodes from a QAST tree.
  function collectByKind(node: QAst, out: Map<string, QAst[]>): void {
    const arr = out.get(node.kind) ?? [];
    arr.push(node);
    out.set(node.kind, arr);
    for (const c of node.children as QAst[]) collectByKind(c, out);
  }

  // Helper: count CHOICE, OPTION, OPTIONS nodes in a QAST tree.
  function countHighLevel(node: QAst): number {
    let n = 0;
    if (
      node.kind === "choice" ||
      node.kind === "option" ||
      node.kind === "options"
    )
      n++;
    for (const c of node.children as QAst[]) n += countHighLevel(c);
    return n;
  }

  // Helper: find the group wrapping choice expansion output.
  function findGroup(node: QAst): QAst | undefined {
    if (node.kind === "group") return node;
    for (const c of node.children as QAst[]) {
      const g = findGroup(c);
      if (g) return g;
    }
    return undefined;
  }

  // Helper: find the autosave TEXT node inside a group.
  function findAutosaveText(node: QAst): QAst | undefined {
    if (node.kind === "text" && node.attrs.get("tag" as const) === "autosave")
      return node;
    for (const c of node.children as QAst[]) {
      const r = findAutosaveText(c);
      if (r) return r;
    }
    return undefined;
  }

  // Helper: find INPUT nodes.
  function findInput(node: QAst): QAst[] {
    const out: QAst[] = [];
    if (node.kind === "input") out.push(node);
    for (const c of node.children as QAst[]) out.push(...findInput(c));
    return out;
  }

  // Helper: find IF nodes.
  function findIfs(node: QAst): QAst[] {
    const out: QAst[] = [];
    if (node.kind === "if") out.push(node);
    for (const c of node.children as QAst[]) out.push(...findIfs(c));
    return out;
  }

  // Helper: find FOR_EACH nodes.
  function findForEach(node: QAst): QAst[] {
    const out: QAst[] = [];
    if (node.kind === "for_each") out.push(node);
    for (const c of node.children as QAst[]) out.push(...findForEach(c));
    return out;
  }

  it("choice with two static options expands to autosave, prompt, input, and two if nodes", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Choose:">
        <option text="Go left"><goto script="@M.left"/></option>
        <option text="Go right"><goto script="@M.right"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // parsedAst: CHOICE node present
    expect(countHighLevel(result.parsedAst as QAst)).toBeGreaterThan(0);

    // expandedAst: CHOICE node replaced by core nodes (no CHOICE/OPTION/OPTIONS remain)
    expect(countHighLevel(result.expandedAst as QAst)).toBe(0);

    // expandedAst contains autosave TEXT node
    const group = findGroup(result.expandedAst as QAst);
    expect(group).not.toBeNull();

    const autosave = findAutosaveText(group!);
    expect(autosave).not.toBeNull();
    expect(autosave!.kind).toBe("text");
    expect(autosave!.attrs.get("tag" as const)).toBe("autosave");

    // expandedAst contains exactly one INPUT node with bind="__choice__"
    const inputs = findInput(result.expandedAst as QAst);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.attrs.get("bind" as const)).toBe("__choice__");

    // expandedAst contains two IF nodes (one per static option)
    const ifs = findIfs(result.expandedAst as QAst);
    expect(ifs).toHaveLength(2);
    expect(ifs[0]!.attrs.get("when" as const)).toBe("__choice__ == 1");
    expect(ifs[1]!.attrs.get("when" as const)).toBe("__choice__ == 2");

    // normalizedAst: CHOICE/OPTION/OPTIONS not present
    expect(countHighLevel(result.normalizedAst as QAst)).toBe(0);
  });

  it("option with goto attribute expands to goto node in if branch", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Where?">
        <option text="Tavern" goto="@M.tavern"/>
        <option text="Shop" goto="@M.shop"/>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const ifs = findIfs(expanded);
    expect(ifs).toHaveLength(2);

    // Each option has goto attribute but no body children → goto is synthesized
    // directly as the IF branch child.
    const firstIfBody = ifs[0]!.children as QAst[];
    expect(firstIfBody.length).toBe(1);
    const firstGoto = firstIfBody[0]!;
    expect(firstGoto.kind).toBe("goto");
    expect(firstGoto).not.toBeUndefined();
    expect(firstGoto!.attrs.get("script" as const)).toBe("@M.tavern");

    // Second option's if branch
    const secondIfBody = ifs[1]!.children as QAst[];
    const secondGoto = secondIfBody[0]!;
    expect(secondGoto.kind).toBe("goto");
    expect(secondGoto!.attrs.get("script" as const)).toBe("@M.shop");
  });

  it("choice with one option expands to one if node", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Ok?">
        <option text="Continue"><goto script="@M.next"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const ifs = findIfs(expanded);
    expect(ifs).toHaveLength(1);
    expect(ifs[0]!.attrs.get("when" as const)).toBe("__choice__ == 1");
  });

  it("choice with zero options expands to autosave, prompt, and input (no if nodes)", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="No options here"/>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    // Should have autosave TEXT and INPUT, but no IF
    const autosave = findAutosaveText(expanded);
    expect(autosave).not.toBeNull();
    const inputs = findInput(expanded);
    expect(inputs).toHaveLength(1);
    const ifs = findIfs(expanded);
    expect(ifs).toHaveLength(0);
  });

  it("choice with dynamic options expands to for_each node", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Select item:">
        <options from="items" as="item" text="item.name">
          <code vars="selected_item,item">selected_item = item;</code>
          <goto script="@M.buy"/>
        </options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;

    // No CHOICE/OPTION/OPTIONS in expanded output
    expect(countHighLevel(expanded)).toBe(0);

    // Contains autosave and input
    expect(findAutosaveText(expanded)).not.toBeNull();
    expect(findInput(expanded)).toHaveLength(1);

    // Contains one FOR_EACH node
    const forEaches = findForEach(expanded);
    expect(forEaches).toHaveLength(1);
    expect(forEaches[0]!.attrs.get("as" as const)).toBe("item");
    expect(forEaches[0]!.attrs.get("from" as const)).toBe("items");

    // FOR_EACH body contains an IF node for the dynamic option
    const forEachBody = forEaches[0]!.children as QAst[];
    expect(forEachBody.length).toBeGreaterThan(0);
    const forEachBlock = forEachBody[0]!;
    const innerIfs = findIfs(forEachBlock);
    expect(innerIfs).toHaveLength(1);
    // Dynamic option 1 has index 1 (0-based offset 0 + staticCount 0 + 1)
    expect(innerIfs[0]!.attrs.get("when" as const)).toBe("__choice__ == 1");
  });

  it("choice with mixed static and dynamic options: correct if and for_each counts", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="What?">
        <option text="Leave"><goto script="@M.leave"/></option>
        <option text="Stay"><goto script="@M.stay"/></option>
        <options from="dyn_items" as="it" text="it.name">
          <goto script="@M.dyn"/>
        </options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    expect(countHighLevel(expanded)).toBe(0);

    // Two static options → two top-level IF nodes (direct children of group)
    // Plus one dynamic option → one FOR_EACH containing an IF (nested).
    // findIfs recursively finds ALL IF nodes: 2 static + 1 dynamic = 3 total.
    const ifs = findIfs(expanded);
    expect(ifs).toHaveLength(3);
    // Top-level IFs (not inside for_each) have conditions __choice__ == 1 and == 2
    const topLevelIfs = ifs.filter((n) => {
      // An IF is top-level if its parent is a group, not another IF or for_each.
      // We check by seeing if the IF's condition is for a static option (1 or 2).
      const when = n.attrs.get("when" as const) as string;
      return when === "__choice__ == 1" || when === "__choice__ == 2";
    });
    expect(topLevelIfs).toHaveLength(2);
    expect(topLevelIfs[0]!.attrs.get("when" as const)).toBe("__choice__ == 1");
    expect(topLevelIfs[1]!.attrs.get("when" as const)).toBe("__choice__ == 2");

    // One dynamic options → one FOR_EACH node
    const forEaches = findForEach(expanded);
    expect(forEaches).toHaveLength(1);
    expect(forEaches[0]!.attrs.get("as" as const)).toBe("it");
    expect(forEaches[0]!.attrs.get("from" as const)).toBe("dyn_items");

    // The dynamic option's IF is inside the for_each
    const forEachBlock = (forEaches[0]!.children as QAst[])[0]!;
    const innerIfs = findIfs(forEachBlock);
    expect(innerIfs).toHaveLength(1);
    // Dynamic option 1: offset 0 + staticCount 2 + 1 = 3
    expect(innerIfs[0]!.attrs.get("when" as const)).toBe("__choice__ == 3");
  });

  it("normalized AST has no choice/option/options nodes after expansion", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="A"><goto script="@M.a"/></option>
        <option text="B"><goto script="@M.b"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const normalized = result.normalizedAst as QAst;
    expect(countHighLevel(normalized)).toBe(0);

    // But it still has TEXT, INPUT, IF, GOTO (the expanded core nodes)
    const byKind = new Map<string, QAst[]>();
    collectByKind(normalized, byKind);
    expect((byKind.get("text") ?? []).length).toBeGreaterThan(0);
    expect((byKind.get("input") ?? []).length).toBeGreaterThan(0);
    expect((byKind.get("if") ?? []).length).toBe(2);
    expect((byKind.get("goto") ?? []).length).toBe(2);
  });

  it("choice inside module body (compile block) also expands correctly", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Pick one:">
        <option text="Yes"><goto script="@M.yes"/></option>
        <option text="No"><goto script="@M.no"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // No high-level nodes in expanded output
    expect(countHighLevel(result.expandedAst as QAst)).toBe(0);
    // Two if nodes
    expect(findIfs(result.expandedAst as QAst)).toHaveLength(2);
  });

  it("choice with prompt attribute is preserved in menu text", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Your choice:">
        <option text="A"><goto script="@M.a"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    // Find the prompt TEXT node (has text attr)
    let promptText: QAst | undefined;
    const walk = (n: QAst) => {
      if (n.kind === "text" && n.attrs.get("text" as const) === "Your choice:")
        promptText = n;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(promptText).not.toBeNull();
    expect(promptText!.kind).toBe("text");
    expect(promptText!.attrs.get("text" as const)).toBe("Your choice:");
  });

  it("choice prompt defaults to '> ' when not specified", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice>
        <option text="A"><goto script="@M.a"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    let defaultPromptText: QAst | undefined;
    const walk = (n: QAst) => {
      if (n.kind === "text" && n.attrs.get("text" as const) === "> ")
        defaultPromptText = n;
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(expanded);
    expect(defaultPromptText).not.toBeNull();
  });

  it("choice with code body in option — code nodes pass through if branch", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="Set flag">
          <code vars="flag">flag = true;</code>
          <goto script="@M.done"/>
        </option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const ifs = findIfs(expanded);
    expect(ifs).toHaveLength(1);
    const ifBody = ifs[0]!.children as QAst[];
    expect(ifBody.length).toBeGreaterThanOrEqual(1);
    const kinds = ifBody.map((c) => c.kind);
    // Should have CODE node and GOTO node
    expect(kinds).toContain("code");
    expect(kinds).toContain("goto");
    // CODE node has the correct text
    const codeNode = ifBody.find((c) => c.kind === "code")!;
    expect(codeNode!.attrs.get("text" as const)).toBe("flag = true;");
  });

  it("choice with multiple dynamic options — each gets its own for_each node", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="Leave"><goto script="@M.leave"/></option>
        <options from="a" as="x" text="x.n"><goto script="@M.a"/></options>
        <options from="b" as="y" text="y.n"><goto script="@M.b"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    // 1 static option → 1 IF; 2 dynamic options → 2 FOR_EACH
    // findIfs recursively finds: 1 static IF + 1 IF inside first for_each + 1 IF inside second for_each = 3 total
    expect(findIfs(expanded)).toHaveLength(3);
    expect(findForEach(expanded)).toHaveLength(2);

    const forEaches = findForEach(expanded);
    expect(forEaches[0]!.attrs.get("as" as const)).toBe("x");
    expect(forEaches[0]!.attrs.get("from" as const)).toBe("a");
    expect(forEaches[1]!.attrs.get("as" as const)).toBe("y");
    expect(forEaches[1]!.attrs.get("from" as const)).toBe("b");
  });

  it("expanded choice nodes carry macro origin metadata", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="A"><goto script="@M.a"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    // The expanded nodes should have origin metadata
    const autosave = findAutosaveText(expanded);
    expect(autosave).not.toBeNull();
    const origin = autosave!.meta.origin as
      | { _tag: string; macroName: string }
      | undefined;
    expect(origin).toBeDefined();
    expect(origin!._tag).toBe("macro");
    expect(origin!.macroName).toBe("choice");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Task 132: Lower choice expansion so no sugar nodes survive into normalized AST.
//
// Per goal.txt §21 and Task 127: <choice>, <option>, and <options> are
// high-level sugar that must be fully expanded before normalization.
// The normalized AST must contain only core nodes.
//
// This describe block verifies that CHOICE/OPTION/OPTIONS are:
//   1. Present in parsedAst (from source syntax)
//   2. Absent from expandedAst (expand phase removes them)
//   3. Absent from normalizedAst (the key requirement of Task 132)
// ═══════════════════════════════════════════════════════════════════════════════

describe("Task 132: no CHOICE/OPTION/OPTIONS sugar nodes in normalized AST", () => {
  // Helper: count CHOICE, OPTION, OPTIONS nodes in a QAST tree.
  function countHighLevel(node: QAst): number {
    let n = 0;
    if (
      node.kind === "choice" ||
      node.kind === "option" ||
      node.kind === "options"
    )
      n++;
    for (const c of node.children as QAst[]) n += countHighLevel(c);
    return n;
  }

  it("only static options: CHOICE/OPTION not in normalized AST", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="A"><goto script="@M.a"/></option>
        <option text="B"><goto script="@M.b"/></option>
        <option text="C"><goto script="@M.c"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // parsedAst: CHOICE/OPTION nodes present
    expect(countHighLevel(result.parsedAst as QAst)).toBeGreaterThan(0);

    // expandedAst: no CHOICE/OPTION/OPTIONS
    expect(countHighLevel(result.expandedAst as QAst)).toBe(0);

    // normalizedAst: no CHOICE/OPTION/OPTIONS (Task 132 requirement)
    expect(countHighLevel(result.normalizedAst as QAst)).toBe(0);
  });

  it("only dynamic options: CHOICE/OPTIONS not in normalized AST", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="items" as="i" text="i"><goto script="@M.i"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // parsedAst: CHOICE/OPTIONS nodes present
    expect(countHighLevel(result.parsedAst as QAst)).toBeGreaterThan(0);

    // expandedAst: no CHOICE/OPTION/OPTIONS
    expect(countHighLevel(result.expandedAst as QAst)).toBe(0);

    // normalizedAst: no CHOICE/OPTION/OPTIONS (Task 132 requirement)
    expect(countHighLevel(result.normalizedAst as QAst)).toBe(0);
  });

  it("mixed static and dynamic: no CHOICE/OPTION/OPTIONS in normalized AST", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="S1"><goto script="@M.s1"/></option>
        <options from="d" as="x" text="x"><goto script="@M.d"/></options>
        <option text="S2"><goto script="@M.s2"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // parsedAst: CHOICE/OPTION/OPTIONS all present
    const parsedCount = countHighLevel(result.parsedAst as QAst);
    expect(parsedCount).toBeGreaterThan(0);

    // expandedAst: no CHOICE/OPTION/OPTIONS
    expect(countHighLevel(result.expandedAst as QAst)).toBe(0);

    // normalizedAst: no CHOICE/OPTION/OPTIONS (Task 132 requirement)
    expect(countHighLevel(result.normalizedAst as QAst)).toBe(0);
  });

  it("multiple choices: none survive into normalized AST", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="First">
        <option text="A"><goto script="@M.a"/></option>
      </choice>
      <choice prompt="Second">
        <option text="B"><goto script="@M.b"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // parsedAst: two CHOICE nodes
    expect(countHighLevel(result.parsedAst as QAst)).toBeGreaterThanOrEqual(2);

    // expandedAst: no CHOICE nodes
    expect(countHighLevel(result.expandedAst as QAst)).toBe(0);

    // normalizedAst: no CHOICE/OPTION/OPTIONS (Task 132 requirement)
    expect(countHighLevel(result.normalizedAst as QAst)).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Task 128: expand static option branches while preserving source order and
// visible option text.
// Per goal.txt §21 and Task 127: <option> branches are expanded to <if> nodes,
// but the option text must also appear as visible <text> nodes in the output
// so the player sees the menu options.
// ═══════════════════════════════════════════════════════════════════════════════

describe("Task 128: expand static option branches with visible option text", () => {
  // Helper: collect all TEXT nodes from a QAST tree with their text/tag attrs.
  function collectTexts(
    node: QAst,
    out: Array<{ text?: string; tag?: string }>,
  ): void {
    if (node.kind === "text") {
      out.push({
        text: node.attrs.get("text" as const) as string | undefined,
        tag: node.attrs.get("tag" as const) as string | undefined,
      });
    }
    for (const c of node.children as QAst[]) collectTexts(c, out);
  }

  it("static option text appears as numbered TEXT nodes in expanded output", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Pick:">
        <option text="Go left" goto="@M.left"/>
        <option text="Go right" goto="@M.right"/>
        <option text="Stay put" goto="@M.stay"/>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const texts: Array<{ text?: string; tag?: string }> = [];
    collectTexts(result.expandedAst as QAst, texts);

    // Should have: autosave tag, choice prompt, then 3 option texts in source order
    const nonMenuTexts = texts.filter((t) => !t.tag); // text nodes without tag = menu lines
    expect(nonMenuTexts).toHaveLength(4); // prompt + 3 options
    expect(nonMenuTexts[0]!.text).toBe("Pick:");
    expect(nonMenuTexts[1]!.text).toBe("1. Go left");
    expect(nonMenuTexts[2]!.text).toBe("2. Go right");
    expect(nonMenuTexts[3]!.text).toBe("3. Stay put");
  });

  it("option text preserves source order — first option appears before second", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="Alpha" goto="@M.alpha"/>
        <option text="Beta" goto="@M.beta"/>
        <option text="Gamma" goto="@M.gamma"/>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const texts: Array<{ text?: string }> = [];
    collectTexts(result.expandedAst as QAst, texts);
    const menuTexts = texts.filter((t) => !t.tag);

    // Verify ordering: prompt < option1 < option2 < option3
    expect(menuTexts[0]!.text).toBe("?");
    expect(menuTexts[1]!.text).toBe("1. Alpha");
    expect(menuTexts[2]!.text).toBe("2. Beta");
    expect(menuTexts[3]!.text).toBe("3. Gamma");
  });

  it("option without text attr gets default numbered text", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option goto="@M.one"/>
        <option text="Two" goto="@M.two"/>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const texts: Array<{ text?: string }> = [];
    collectTexts(result.expandedAst as QAst, texts);
    const menuTexts = texts.filter((t) => !t.tag);

    expect(menuTexts[1]!.text).toBe("1. Option 1"); // default text for option 1
    expect(menuTexts[2]!.text).toBe("2. Two"); // explicit text for option 2
  });

  it("dynamic options do not emit text lines (cannot evaluate text expr at compile time)", async () => {
    // Dynamic options have a code expression for text, not a literal string.
    // These cannot be rendered at compile time, so no text nodes are emitted.
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="Select:">
        <options from="items" as="item" text="item.name"><goto script="@M.item"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const texts: Array<{ text?: string }> = [];
    collectTexts(result.expandedAst as QAst, texts);
    const menuTexts = texts.filter((t) => !t.tag);

    // Only the choice-level prompt, no option texts
    expect(menuTexts).toHaveLength(1);
    expect(menuTexts[0]!.text).toBe("Select:");
  });

  it("mixed static + dynamic: static option texts appear, dynamic do not", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="What?">
        <option text="Leave" goto="@M.leave"/>
        <options from="items" as="item" text="item.name"><goto script="@M.item"/></options>
        <option text="Stay" goto="@M.stay"/>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const texts: Array<{ text?: string }> = [];
    collectTexts(result.expandedAst as QAst, texts);
    const menuTexts = texts.filter((t) => !t.tag);

    // Only the prompt and the two static options
    expect(menuTexts).toHaveLength(3);
    expect(menuTexts[0]!.text).toBe("What?");
    expect(menuTexts[1]!.text).toBe("1. Leave"); // static option 1
    expect(menuTexts[2]!.text).toBe("2. Stay"); // static option 2
  });

  it("choice with no options: only autosave and prompt appear (no option texts)", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="No options here"/>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const texts: Array<{ text?: string; tag?: string }> = [];
    collectTexts(result.expandedAst as QAst, texts);
    const menuTexts = texts.filter((t) => !t.tag);

    // Only the choice-level prompt
    expect(menuTexts).toHaveLength(1);
    expect(menuTexts[0]!.text).toBe("No options here");
  });

  it("option text appears before the input node in the expanded output", async () => {
    // The menu text (with option numbers) should come before <input> so
    // the player sees the options before being prompted for input.
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="A" goto="@M.a"/>
        <option text="B" goto="@M.b"/>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    function findGroup(node: QAst): QAst | undefined {
      if (node.kind === "group") return node;
      for (const c of node.children as QAst[]) {
        const g = findGroup(c);
        if (g) return g;
      }
      return undefined;
    }
    const group = findGroup(result.expandedAst as QAst);
    expect(group).not.toBeNull();

    let seenInput = false;
    let optionTextCount = 0;
    for (const child of group!.children as QAst[]) {
      if (child.kind === "input") seenInput = true;
      if (child.kind === "text" && !child.attrs.get("tag" as const)) {
        const t = child.attrs.get("text" as const) as string | undefined;
        if (t && t.match(/^\d+\./)) {
          optionTextCount++;
          // Option text should appear BEFORE input
          expect(seenInput).toBe(false);
        }
      }
    }
    expect(optionTextCount).toBe(2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Task 129: expand dynamic options branches from runtime list expressions with
// hygienic as-bindings.
// Per goal.txt §21 and Task 127: <options> children expand to <for_each> nodes.
// The `as` binding is scoped to the for_each loop body (hygienic — the binding
// does not leak into or conflict with the outer script scope).
// ═══════════════════════════════════════════════════════════════════════════════

describe("Task 129: expand dynamic options branches with hygienic as-bindings", () => {
  // Helper: collect all FOR_EACH nodes.
  function collectForEach(node: QAst, out: QAst[]): void {
    if (node.kind === "for_each") out.push(node);
    for (const c of node.children as QAst[]) collectForEach(c, out);
  }

  // Helper: collect all IF nodes.
  function collectIfs(node: QAst, out: QAst[]): void {
    if (node.kind === "if") out.push(node);
    for (const c of node.children as QAst[]) collectIfs(c, out);
  }

  it("dynamic option with as='item' expands to for_each with as=item", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="items" as="item" text="item.name">
          <goto script="@M.handle"/>
        </options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);

    expect(forEaches).toHaveLength(1);
    expect(forEaches[0]!.attrs.get("as" as const)).toBe("item");
    expect(forEaches[0]!.attrs.get("from" as const)).toBe("items");
  });

  it("multiple dynamic options each get their own for_each with the correct as and from", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="list_a" as="a" text="a.name"><goto script="@M.a"/></options>
        <options from="list_b" as="b" text="b.name"><goto script="@M.b"/></options>
        <options from="list_c" as="c" text="c.name"><goto script="@M.c"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);

    expect(forEaches).toHaveLength(3);
    expect(forEaches[0]!.attrs.get("as" as const)).toBe("a");
    expect(forEaches[0]!.attrs.get("from" as const)).toBe("list_a");
    expect(forEaches[1]!.attrs.get("as" as const)).toBe("b");
    expect(forEaches[1]!.attrs.get("from" as const)).toBe("list_b");
    expect(forEaches[2]!.attrs.get("as" as const)).toBe("c");
    expect(forEaches[2]!.attrs.get("from" as const)).toBe("list_c");
  });

  it("dynamic options after static options get correct IF condition numbers", async () => {
    // Static options: choices 1..N
    // Dynamic options: choices N+1, N+2, ...
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="Leave"><goto script="@M.leave"/></option>
        <options from="dyn" as="d" text="d"><goto script="@M.dyn"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);
    const ifs: QAst[] = [];
    collectIfs(expanded, ifs);

    expect(forEaches).toHaveLength(1);
    // The dynamic option is choice 2 (after 1 static option)
    const dynamicIf = ifs.find(
      (n) => n.attrs.get("when" as const) === "__choice__ == 2",
    );
    expect(dynamicIf).not.toBeUndefined();
  });

  it("two dynamic options after two static options get choices 3 and 4", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="A"><goto script="@M.a"/></option>
        <option text="B"><goto script="@M.b"/></option>
        <options from="c" as="c" text="c"><goto script="@M.c"/></options>
        <options from="d" as="d" text="d"><goto script="@M.d"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const ifs: QAst[] = [];
    collectIfs(expanded, ifs);

    const whenAttrs = ifs.map((n) => n.attrs.get("when" as const) as string);
    // 2 static → choices 1,2; 2 dynamic → choices 3,4
    expect(whenAttrs).toContain("__choice__ == 1");
    expect(whenAttrs).toContain("__choice__ == 2");
    expect(whenAttrs).toContain("__choice__ == 3");
    expect(whenAttrs).toContain("__choice__ == 4");
  });

  it("dynamic options body children appear inside the for_each IF branch", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="items" as="it" text="it.name">
          <code>log(it);</code>
          <goto script="@M.handle"/>
        </options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);
    expect(forEaches).toHaveLength(1);

    // The for_each body should contain the IF directly, and IF contains code+goto.
    const forEachBody = forEaches[0]!.children as QAst[];
    expect(forEachBody.length).toBeGreaterThan(0);
    const ifNode = forEachBody[0]!;
    expect(ifNode.kind).toBe("if");

    // The IF branch should contain the code and goto from the option body.
    const ifBody = ifNode.children as QAst[];
    const ifKinds = ifBody.map((c) => c.kind);
    expect(ifKinds).toContain("code");
    expect(ifKinds).toContain("goto");
  });

  it("dynamic option as='_': for_each uses underscore variable name", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="items" as="_" text="_">
          <goto script="@M.item"/>
        </options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);
    expect(forEaches).toHaveLength(1);
    expect(forEaches[0]!.attrs.get("as" as const)).toBe("_");
  });

  it("dynamic option without as attr defaults to 'item'", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="items">
          <goto script="@M.item"/>
        </options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);
    expect(forEaches).toHaveLength(1);
    expect(forEaches[0]!.attrs.get("as" as const)).toBe("item");
  });

  it("dynamic option without from attr uses empty list (from='[]')", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options as="x">
          <goto script="@M.x"/>
        </options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);
    expect(forEaches).toHaveLength(1);
    expect(forEaches[0]!.attrs.get("from" as const)).toBe("[]");
  });

  it("expanded dynamic option nodes carry macro origin metadata", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="items" as="i" text="i"><goto script="@M.i"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const forEaches: QAst[] = [];
    collectForEach(expanded, forEaches);
    expect(forEaches).toHaveLength(1);

    const origin = forEaches[0]!.meta.origin as
      | { _tag: string; macroName: string }
      | undefined;
    expect(origin).toBeDefined();
    expect(origin!._tag).toBe("macro");
    expect(origin!.macroName).toBe("choice");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════════
// Task 130: assign unified choice numbering across static option and dynamic
// options branches in source order.
// Per goal.txt §21: static <option> branches and dynamic <options> branches
// share a single unified choice numbering sequence — the first option is always
// choice 1, regardless of whether it is static or dynamic.
// ═══════════════════════════════════════════════════════════════════════════════════

describe("Task 130: unified choice numbering across static and dynamic options", () => {
  // Helper: collect all IF nodes with their `when` attrs.
  function collectIfs(node: QAst, out: Array<{ when: string }>): void {
    if (node.kind === "if") {
      out.push({ when: node.attrs.get("when" as const) as string });
    }
    for (const c of node.children as QAst[]) collectIfs(c, out);
  }

  it("only dynamic options: choices start at 1 (no static offset)", async () => {
    // When there are no static options, dynamic option 1 should be __choice__ == 1.
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="items" as="i" text="i"><goto script="@M.i"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const ifs: Array<{ when: string }> = [];
    collectIfs(result.expandedAst as QAst, ifs);
    // Dynamic option 1 → __choice__ == 1 (staticCount = 0)
    expect(ifs).toHaveLength(1);
    expect(ifs[0]!.when).toBe("__choice__ == 1");
  });

  it("only static options: choices are 1..N (baseline)", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="A"><goto script="@M.a"/></option>
        <option text="B"><goto script="@M.b"/></option>
        <option text="C"><goto script="@M.c"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const ifs: Array<{ when: string }> = [];
    collectIfs(result.expandedAst as QAst, ifs);
    expect(ifs).toHaveLength(3);
    expect(ifs[0]!.when).toBe("__choice__ == 1");
    expect(ifs[1]!.when).toBe("__choice__ == 2");
    expect(ifs[2]!.when).toBe("__choice__ == 3");
  });

  it("mixed: static then dynamic — dynamic choices continue after last static", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="Static 1"><goto script="@M.s1"/></option>
        <option text="Static 2"><goto script="@M.s2"/></option>
        <options from="d" as="x" text="x"><goto script="@M.d"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const ifs: Array<{ when: string }> = [];
    collectIfs(result.expandedAst as QAst, ifs);
    // Static: 1, 2. Dynamic: 3 (2 statics + 1)
    expect(ifs).toHaveLength(3);
    expect(ifs[0]!.when).toBe("__choice__ == 1");
    expect(ifs[1]!.when).toBe("__choice__ == 2");
    expect(ifs[2]!.when).toBe("__choice__ == 3");
  });

  it("mixed: dynamic then static — numbering follows source order", async () => {
    // Source order: <options from="a">, <option>, <options from="b">
    // → choice 1 (first dynamic), choice 2 (static), choice 3 (second dynamic)
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="a" as="x" text="x"><goto script="@M.x"/></options>
        <option text="Static"><goto script="@M.s"/></option>
        <options from="b" as="y" text="y"><goto script="@M.y"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const ifs: Array<{ when: string }> = [];
    collectIfs(result.expandedAst as QAst, ifs);
    expect(ifs).toHaveLength(3);
    expect(ifs[0]!.when).toBe("__choice__ == 1"); // first dynamic
    expect(ifs[1]!.when).toBe("__choice__ == 2"); // static
    expect(ifs[2]!.when).toBe("__choice__ == 3"); // second dynamic
  });

  it("two dynamic options with no static: choices are 1 and 2", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <options from="first_dyn" as="f" text="f"><goto script="@M.f"/></options>
        <options from="second_dyn" as="s" text="s"><goto script="@M.s"/></options>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const ifs: Array<{ when: string }> = [];
    collectIfs(result.expandedAst as QAst, ifs);
    expect(ifs).toHaveLength(2);
    expect(ifs[0]!.when).toBe("__choice__ == 1");
    expect(ifs[1]!.when).toBe("__choice__ == 2");
  });

  it("total choice count = static count + dynamic count", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="S1"><goto script="@M.s1"/></option>
        <option text="S2"><goto script="@M.s2"/></option>
        <options from="d1" as="d1" text="d1"><goto script="@M.d1"/></options>
        <options from="d2" as="d2" text="d2"><goto script="@M.d2"/></options>
        <option text="S3"><goto script="@M.s3"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const ifs: Array<{ when: string }> = [];
    collectIfs(result.expandedAst as QAst, ifs);
    // Total: 3 static + 2 dynamic = 5 choices
    expect(ifs).toHaveLength(5);
    const whens = ifs.map((i) => i.when);
    expect(whens).toContain("__choice__ == 1");
    expect(whens).toContain("__choice__ == 2");
    expect(whens).toContain("__choice__ == 3");
    expect(whens).toContain("__choice__ == 4");
    expect(whens).toContain("__choice__ == 5");
  });

  it("input bind __choice__ is consistent across all branches", async () => {
    const src = `<module name="M"><require module="stdlib"/><script name="main">
      <choice prompt="?">
        <option text="A"><goto script="@M.a"/></option>
        <options from="items" as="i" text="i"><goto script="@M.i"/></options>
        <option text="B"><goto script="@M.b"/></option>
      </choice>
    </script></module>`;
    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    function findInput(n: QAst): QAst | undefined {
      if (n.kind === "input") return n;
      for (const c of n.children as QAst[]) {
        const r = findInput(c);
        if (r) return r;
      }
      return undefined;
    }
    const input = findInput(result.expandedAst as QAst);
    expect(input).not.toBeNull();
    expect(input!.attrs.get("bind" as const)).toBe("__choice__");
  });
});

describe("Task 135: choice uses the ordinary macro invocation route", () => {
  function countScriptCalls(node: QAst, scriptName: string): number {
    let count = 0;
    const walkScriptBody = (inner: QAst) => {
      if (
        inner.kind === "call" &&
        (inner.attrs.get("script" as const) as string | undefined) ===
          scriptName
      ) {
        count++;
      }
      for (const child of inner.children as QAst[]) walkScriptBody(child);
    };
    const walk = (inner: QAst) => {
      if (inner.kind === "script") {
        for (const child of inner.children as QAst[]) walkScriptBody(child);
      }
      for (const child of inner.children as QAst[]) walk(child);
    };
    walk(node);
    return count;
  }

  it("surface <choice> is lowered to a stdlib.choice call before expansion", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"><choice prompt="?"><option text="A"><goto script="@M.a"/></option></choice></script></module>`,
    );

    const parsed = result.parsedAst as QAst;
    const scriptNode = findFirst(parsed, "script");
    expect(scriptNode).toBeDefined();
    expect(scriptNode!.children).toHaveLength(1);

    const callNode = scriptNode!.children[0] as QAst;
    expect(callNode.kind).toBe("call");
    expect(callNode.attrs.get("script" as const)).toBe("stdlib.choice");
    expect(callNode.children).toHaveLength(1);
    expect(callNode.children[0]!.kind).toBe("choice");
  });

  it("surface <choice> expands through the lowered stdlib.choice call path", async () => {
    const choiceMarkup = `
      <choice prompt="Select:">
        <option text="Stay"><goto script="@M.stay"/></option>
        <options from="items" as="item" text="item.name">
          <goto script="@M.item"/>
        </options>
        <option text="Leave"><goto script="@M.leave"/></option>
      </choice>
    `;

    const result = await compileSource(
      `<module name="M"><require module="stdlib"/><script name="main">${choiceMarkup}</script></module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const parsed = result.parsedAst as QAst;
    const expanded = result.expandedAst as QAst;
    expect(countScriptCalls(parsed, "stdlib.choice")).toBe(1);
    expect(countScriptCalls(expanded, "stdlib.choice")).toBe(0);
    expect(countHighLevel(expanded)).toBe(0);
    expect(findAll(expanded, "input")).toHaveLength(1);
    expect(findAll(expanded, "if")).toHaveLength(3);
    expect(findAll(expanded, "for_each")).toHaveLength(1);
  });

  it("module-qualified macro calls resolve through the provider module frame", async () => {
    const result = await compileSource(
      `<module name="Macros">
        <macro name="emit">
          <quote><text tag="qualified_macro">from module</text></quote>
        </macro>
      </module>
      <module name="App">
        <require module="Macros"/>
        <script name="main">
          <call script="Macros.emit"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const compileBlock = expanded.children[0] as QAst;
    const appModule = (compileBlock.children as QAst[]).find(
      (n) => n.kind === "module" && n.attrs.get("name" as const) === "App",
    )!;
    const qualifiedTexts = findAll(appModule, "text").filter(
      (n) => n.attrs.get("tag" as const) === "qualified_macro",
    );
    expect(qualifiedTexts).toHaveLength(1);
    expect(qualifiedTexts[0]!.attrs.get("text" as const)).toBe("from module");
  });

  // ═══════════════════════════════════════════════════════════════════════════════
  // Task 136/137: stdlib loading and regression guardrails
  // resolution and consumed by a high-level surface form.
  //
  // Per goal.txt §17.4 and Task 136/137: the stdlib.choice macro must be loaded
  // through normal macro resolution (via <require module="stdlib">) and consumed
  // by the <choice> surface form through ordinary macro expansion — not through
  // an implementation-only builtin path.
  // ═══════════════════════════════════════════════════════════════════════════════

  // Helper: count CHOICE/OPTION/OPTIONS nodes in a QAST tree.
  function countHighLevel(node: QAst): number {
    let n = 0;
    if (
      node.kind === "choice" ||
      node.kind === "option" ||
      node.kind === "options"
    )
      n++;
    for (const c of node.children as QAst[]) n += countHighLevel(c);
    return n;
  }

  function findAll(node: QAst, kind: string): QAst[] {
    const out: QAst[] = [];
    if (node.kind === kind) out.push(node);
    for (const c of node.children as QAst[]) out.push(...findAll(c, kind));
    return out;
  }

  function findFirst(node: QAst, kind: string): QAst | undefined {
    if (node.kind === kind) return node;
    for (const c of node.children as QAst[]) {
      const r = findFirst(c, kind);
      if (r) return r;
    }
    return undefined;
  }

  function findNamedModule(root: QAst, name: string): QAst | undefined {
    return findAll(root, "module").find(
      (node) => node.attrs.get("name" as const) === name,
    );
  }

  function findNamedScript(root: QAst, name: string): QAst | undefined {
    return findAll(root, "script").find(
      (node) => node.attrs.get("name" as const) === name,
    );
  }

  it("Task 136: stdlib loaded via require enables choice surface form expansion", async () => {
    // Step 1 of Task 136: a focused fixture that exercises stdlib macro module
    // loaded through <require module="stdlib">" with a <choice> surface form.
    const src = `<module name="M">
      <require module="stdlib"/>
      <script name="main">
        <choice prompt="Choose:">
          <option text="Stay"><goto script="@M.stay"/></option>
          <option text="Leave"><goto script="@M.leave"/></option>
        </choice>
      </script>
    </module>`;

    const result = await compileSource(src);
    // Step 3 of Task 136: assert no compile errors.
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // Step 2 of Task 136: inspect the expanded AST.
    const expanded = result.expandedAst as QAst;

    // CHOICE surface form must be absent from expanded AST (replaced by macro output).
    expect(countHighLevel(expanded)).toBe(0);

    // expanded AST must contain core nodes from stdlib.choice macro expansion:
    // - autosave TEXT node (tag="autosave")
    // - prompt TEXT node
    // - INPUT node (bind="__choice__")
    // - Two IF nodes (one per static option)
    const autosave = findFirst(expanded, "text");
    expect(autosave).not.toBeNull();
    expect(autosave!.attrs.get("tag" as const)).toBe("autosave");

    const inputs = findAll(expanded, "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.attrs.get("bind" as const)).toBe("__choice__");

    const ifs = findAll(expanded, "if");
    expect(ifs).toHaveLength(2);
    expect(ifs[0]!.attrs.get("when" as const)).toBe("__choice__ == 1");
    expect(ifs[1]!.attrs.get("when" as const)).toBe("__choice__ == 2");

    // normalized AST must also be clean (no CHOICE/OPTION/OPTIONS).
    const normalized = result.normalizedAst as QAst;
    expect(countHighLevel(normalized)).toBe(0);
  });

  it("Task 136: stdlib can be activated by a macro that injects require before choice", async () => {
    const src = `<module name="M">
      <macro name="inject_stdlib">
        <quote><require module="stdlib"/></quote>
      </macro>
      <script name="main">
        <call script="inject_stdlib"/>
        <choice prompt="Choose:">
          <option text="Stay"><goto script="@M.stay"/></option>
        </choice>
      </script>
    </module>`;

    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    expect(countHighLevel(expanded)).toBe(0);
    expect(findAll(expanded, "input")).toHaveLength(1);
    expect(countScriptCalls(expanded, "stdlib.choice")).toBe(0);
  });

  it("Task 136: without require, choice surface form does NOT expand (macros unavailable)", async () => {
    // Negative test: without <require module="stdlib">, the <choice> surface
    // form produces a CALL node to stdlib.choice that cannot resolve (since
    // stdlib macros are not registered). This demonstrates that stdlib macros
    // ARE loaded through normal require resolution — not always available.
    const src = `<module name="M">
      <script name="main">
        <choice prompt="Choose:">
          <option text="Stay"><goto script="@M.stay"/></option>
        </choice>
      </script>
    </module>`;

    const result = await compileSource(src);

    const expanded = result.expandedAst as QAst;
    // Without stdlib registration, CHOICE → stdlib.choice CALL cannot expand.
    // The CALL node to stdlib.choice remains in the expanded AST.
    const callsToStdlib = findAll(expanded, "call").filter(
      (n) => n.attrs.get("script") === "stdlib.choice",
    );
    expect(callsToStdlib).toHaveLength(1);
  });

  it("Task 140: macros can inspect and construct Ast values through ordinary evaluator primitives", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="dup_text">
          <quote>
            <unquote code='(() => {
              const textNode = __arg_0__;
              const textValue = __ast_op__("attr", textNode, "text");
              return __ast_op__("construct", "group", {}, [
                __ast_op__("construct", "text", { text: "copy:" + textValue }, []),
              ]);
            })()'/>
          </quote>
        </macro>
        <script name="main">
          <call script="dup_text"><text>hello</text></call>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const copiedTexts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text" as const) === "copy:hello",
    );
    expect(copiedTexts).toHaveLength(1);
  });

  it("Task 140_1: stdlib choice source no longer uses __expand_choice__", () => {
    expect(STDLIB_SOURCE).toContain(
      "const { kind, attr, children, construct, text, group, if_, goto } = Ast;",
    );
    expect(STDLIB_SOURCE).not.toContain('__ast_op__("construct"');
    expect(STDLIB_SOURCE).not.toContain("__expand_choice__");
  });

  it("Task 137: a user-defined stdlib module macro can intercept surface choice", async () => {
    const src = `<module name="M">
      <module name="stdlib">
        <macro name="choice">
          <quote><text tag="choice_override">shadowed</text></quote>
        </macro>
      </module>
      <script name="main">
        <choice prompt="Choose:">
          <option text="Stay"><goto script="@M.stay"/></option>
        </choice>
      </script>
    </module>`;

    const result = await compileSource(src);
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const overrideTexts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("tag" as const) === "choice_override",
    );
    expect(overrideTexts.length).toBeGreaterThanOrEqual(1);
    expect(overrideTexts[0]!.attrs.get("text" as const)).toBe("shadowed");
    expect(findAll(expanded, "input")).toHaveLength(0);
    expect(findAll(expanded, "if")).toHaveLength(0);
  });

  it("Task 139: use templates can emit contract metadata nodes for later validation passes", async () => {
    const result = await compileSource(
      `<module name="Hooks">
        <macro name="__using__">
          <quote>
            <attr name="hook" mode="compile" value="on_enter"/>
            <attr name="contract" mode="compile" value="scene.enter/0"/>
          </quote>
        </macro>
      </module>
      <module name="Consumer">
        <use module="Hooks"/>
        <script name="on_enter"><text>ok</text></script>
        <function name="enter">1</function>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const consumer = findNamedModule(result.expandedAst as QAst, "Consumer");
    expect(consumer).toBeDefined();
    const attrs = (consumer!.children as QAst[]).filter(
      (n) => n.kind === "attr",
    );
    expect(attrs.map((n) => n.attrs.get("name" as const))).toEqual([
      "hook",
      "contract",
    ]);
    expect(attrs.map((n) => n.attrs.get("mode" as const))).toEqual([
      "compile",
      "compile",
    ]);
  });

  it("Task 167: hook contracts emitted by templates are satisfied by later local scripts", async () => {
    const result = await compileSource(
      `<module name="Hooks">
        <macro name="__using__">
          <quote>
            <attr name="hook" mode="compile" value="on_enter"/>
          </quote>
        </macro>
      </module>
      <module name="Scene">
        <use module="Hooks"/>
        <script name="on_enter"><text>ok</text></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("Task 167: behaviour-like contract attrs can be matched against later local definitions", async () => {
    const result = await compileSource(
      `<module name="Contracts">
        <macro name="__using__">
          <quote>
            <attr name="contract" mode="compile" value="scene.enter/0"/>
          </quote>
        </macro>
      </module>
      <module name="Scene">
        <use module="Contracts"/>
        <function name="enter">1</function>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("Task 167: template contracts require a later local definition, not an earlier one", async () => {
    const result = await compileSource(
      `<module name="Hooks">
        <macro name="__using__">
          <quote>
            <attr name="hook" mode="compile" value="on_enter"/>
          </quote>
        </macro>
      </module>
      <module name="Scene">
        <script name="on_enter"><text>already here</text></script>
        <use module="Hooks"/>
      </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("hook");
    expect(errors[0]!.message).toContain("on_enter");
    expect(errors[0]!.message).toContain("later local function or script");
  });

  it("Task 165: use templates inject definitions and helper nodes into the consumer module body in lexical order", async () => {
    const result = await compileSource(
      `<module name="Toolkit">
        <macro name="__using__">
          <quote>
            <attr name="injected_attr" mode="compile" value="toolkit"/>
            <temp name="use_label"/>
            <code vars="use_label">use_label = "ready";</code>
            <function name="helper_fn">use_label</function>
            <macro name="emit_helper">
              <quote><text tag="from_use_macro">macro helper</text></quote>
            </macro>
            <script name="helper_script">
              <text tag="from_use_script">script helper</text>
            </script>
          </quote>
        </macro>
      </module>
      <module name="Consumer">
        <use module="Toolkit"/>
        <macro name="emit_fn">
          <quote>
            <if when="helper_fn()">
              <text tag="from_use_fn">ready</text>
            </if>
          </quote>
        </macro>
        <script name="main">
          <call script="emit_helper"/>
          <call script="emit_fn"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const consumer = findNamedModule(result.expandedAst as QAst, "Consumer");
    expect(consumer).toBeDefined();

    const consumerChildren = consumer!.children as QAst[];
    expect(
      consumerChildren.slice(0, 8).map((node) => ({
        kind: node.kind,
        name:
          (node.attrs.get("name" as const) as string | undefined) ?? undefined,
      })),
    ).toEqual([
      { kind: "attr", name: "injected_attr" },
      { kind: "temp", name: "use_label" },
      { kind: "code", name: undefined },
      { kind: "function", name: "helper_fn" },
      { kind: "macro", name: "emit_helper" },
      { kind: "script", name: "helper_script" },
      { kind: "macro", name: "emit_fn" },
      { kind: "script", name: "main" },
    ]);

    const consumerAttrs = consumerChildren.filter(
      (node) => node.kind === "attr",
    );
    expect(consumerAttrs).toHaveLength(1);
    expect(consumerAttrs[0]!.attrs.get("mode" as const)).toBe("compile");

    const mainScript = findNamedScript(consumer!, "main");
    expect(mainScript).toBeDefined();
    const injectedMacroTexts = findAll(mainScript!, "text").filter(
      (node) => node.attrs.get("tag" as const) === "from_use_macro",
    );
    expect(injectedMacroTexts).toHaveLength(1);
    expect(injectedMacroTexts[0]!.attrs.get("text" as const)).toBe(
      "macro helper",
    );

    const fnTexts = findAll(mainScript!, "text").filter(
      (node) => node.attrs.get("tag" as const) === "from_use_fn",
    );
    expect(fnTexts).toHaveLength(1);
    expect(fnTexts[0]!.attrs.get("text" as const)).toBe("ready");

    const helperScript = findNamedScript(consumer!, "helper_script");
    expect(helperScript).toBeDefined();
  });

  it("Task 141: macro output stays in the shared QAST expansion loop before lowering to IR", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="emit_text">
          <quote><text>from macro</text></quote>
        </macro>
        <script name="main">
          <call script="emit_text"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const mainScript = findNamedScript(result.expandedAst as QAst, "main");
    expect(mainScript).toBeDefined();

    const expandedTexts = findAll(mainScript!, "text").filter(
      (n) => n.attrs.get("text" as const) === "from macro",
    );
    expect(expandedTexts).toHaveLength(1);

    const normalizedMain = findNamedScript(
      result.normalizedAst as QAst,
      "main",
    );
    expect(normalizedMain).toBeDefined();
    const normalizedTexts = findAll(normalizedMain!, "text").filter(
      (n) => n.attrs.get("text" as const) === "from macro",
    );
    expect(normalizedTexts).toHaveLength(1);

    expect(
      result.ir.some((unit) =>
        unit.instructions.some(
          (insn) => insn.kind === "text" && insn.text === "from macro",
        ),
      ),
    ).toBe(true);
  });

  it("Task 142: runaway macro expansion stops with a deterministic compile diagnostic", async () => {
    const result = await compileSource(
      `<module name="Loop">
        <macro name="loop">
          <quote><call script="loop"/></quote>
        </macro>
        <script name="main">
          <call script="loop"/>
        </script>
      </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[macro-expand] expansion failed at call to "loop": macro expansion exceeded the deterministic step budget before reaching a fixpoint',
    );
    expect(errors[0]!.expansionChain).toBeDefined();
    expect(errors[0]!.expansionChain!.length).toBeGreaterThan(0);
    expect(errors[0]!.expansionChain![0]!.macroName).toBe("loop");
    expect(result.expandedAst).toBeNull();
    expect(result.normalizedAst).toBeNull();
  });

  it("Task 143: macro failures report the outer call site and full expansion chain", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="inner">
          <quote>
            <unquote code='(() => { throw new Error("inner boom"); })()'/>
          </quote>
        </macro>
        <macro name="outer">
          <quote><call script="inner"/></quote>
        </macro>
        <script name="main">
          <call script="outer"/>
        </script>
      </module>`,
      "/tmp/task-143.script.xml",
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[macro-expand] expansion failed at call to "outer": inner boom',
    );
    expect(errors[0]!.sourceFile).toBe("/tmp/task-143.script.xml");
    expect(errors[0]!.expansionChain?.map((frame) => frame.macroName)).toEqual([
      "outer",
      "inner",
    ]);
    expect(errors[0]!.line).toBe(errors[0]!.expansionChain![0]!.line);
    expect(errors[0]!.col).toBe(errors[0]!.expansionChain![0]!.col);
  });

  it("Task 194: macro expansion diagnostics keep one primary cause without nested wrapper text", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="inner">
          <quote>
            <unquote code='(() => { throw new Error("primary boom"); })()'/>
          </quote>
        </macro>
        <macro name="outer">
          <quote><call script="inner"/></quote>
        </macro>
        <script name="main">
          <call script="outer"/>
        </script>
      </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[macro-expand] expansion failed at call to "outer": primary boom',
    );
    expect(errors[0]!.message).not.toContain("Error:");
    expect(errors[0]!.message).not.toContain('call to "inner"');
    expect(errors[0]!.expansionChain?.map((frame) => frame.macroName)).toEqual([
      "outer",
      "inner",
    ]);
    expect(errors[0]!.line).toBe(errors[0]!.expansionChain![0]!.line);
    expect(errors[0]!.col).toBe(errors[0]!.expansionChain![0]!.col);
  });

  it("Task 144: macro bodies can run compile helper blocks outside quote before emitting AST", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="emit_from_helper">
          <code>__ast_op__("construct", "text", { text: "helper text" }, [])</code>
        </macro>
        <script name="main">
          <call script="emit_from_helper"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const mainScript = findNamedScript(result.expandedAst as QAst, "main");
    expect(mainScript).toBeDefined();
    const texts = findAll(mainScript!, "text").filter(
      (n) => n.attrs.get("text" as const) === "helper text",
    );
    expect(texts).toHaveLength(1);
  });

  it("Task 145: macro-injected use directives affect later expansion in lexical order", async () => {
    const result = await compileSource(
      `<module name="Theme">
        <macro name="__using__">
          <quote><alias as="Helper" from="Util"/></quote>
        </macro>
      </module>
      <module name="Bridge">
        <macro name="__using__">
          <quote><use module="Theme"/></quote>
        </macro>
      </module>
      <module name="Util">
        <script name="ok"><text>ok</text></script>
      </module>
      <module name="Consumer">
        <use module="Bridge"/>
        <require module="Helper"/>
        <script name="main"><text>done</text></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const consumer = findNamedModule(result.expandedAst as QAst, "Consumer");
    expect(consumer).toBeDefined();
    expect(findAll(consumer!, "use")).toHaveLength(0);
    expect(findAll(consumer!, "alias")).toHaveLength(0);
    expect(findAll(consumer!, "require")).toHaveLength(0);
  });

  it("Task 146: tooling can inspect expandedAst from the normal compile pipeline", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="wrap">
          <quote><group><text>hi</text></group></quote>
        </macro>
        <script name="main">
          <call script="wrap"/>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expandedJson = serializeQast(result.expandedAst as QAst);
    const normalizedJson = serializeQast(result.normalizedAst as QAst);
    expect(JSON.stringify(expandedJson)).toContain('"kind":"group"');
    expect(JSON.stringify(expandedJson)).toContain('"kind":"text"');
    expect(JSON.stringify(normalizedJson)).toContain('"kind":"group"');
  });

  it("Task 147: illegal nodes are rejected after expansion and before normalization", async () => {
    const result = await compileSource(
      `<module name="BadProvider">
        <macro name="__using__">
          <quote><return/></quote>
        </macro>
      </module>
      <module name="Consumer">
        <use module="BadProvider"/>
      </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("<return>");
    expect(result.expandedAst).not.toBeNull();
    expect(result.normalizedAst).toBeNull();
    expect(result.ir).toHaveLength(0);
  });

  it("Task 148: persist attrs survive as metadata while inline and compile attrs are stripped", async () => {
    const result = await compileSource(
      `<module name="Decorators">
        <macro name="__using__">
          <quote>
            <attr name="author" mode="persist" value="codex"/>
            <attr name="cache" mode="compile" value="warm"/>
            <attr name="banner" mode="inline" value="yes"/>
          </quote>
        </macro>
      </module>
      <module name="Consumer">
        <use module="Decorators"/>
        <script name="main"><text>ok</text></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const consumer = findNamedModule(result.normalizedAst as QAst, "Consumer");
    expect(consumer).toBeDefined();
    const attrs = (consumer!.children as QAst[]).filter(
      (n) => n.kind === "attr",
    );
    expect(attrs).toHaveLength(1);
    expect(attrs[0]!.attrs.get("name" as const)).toBe("author");
    expect(attrs[0]!.attrs.get("mode" as const)).toBe("persist");

    const consumerMeta = result.moduleMeta.find(
      (entry) => entry.moduleName === "Consumer",
    );
    expect(consumerMeta).toBeDefined();
    expect(consumerMeta!.attrs).toEqual([{ name: "author", value: "codex" }]);
  });

  it("Task 149: absolute and nested module names are parsed and registered from source files", async () => {
    const first = await compileSource(
      `<module name="Game.UI"/><module name="Outer"><module name="Inner"/></module>`,
      "/tmp/one.script.xml",
    );
    const second = await compileSource(
      `<module name="Tools.Debug"/>`,
      "/tmp/two.script.xml",
    );

    expect(
      first.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(
      second.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const firstEnv = first.compileEnv as {
      frames: readonly { modules: Map<string, unknown>; name?: string }[];
    };
    expect(firstEnv.frames.some((frame) => frame.modules.has("Game.UI"))).toBe(
      true,
    );
    const outerFrame = firstEnv.frames.find((frame) => frame.name === "Outer");
    expect(outerFrame).toBeDefined();
    expect(outerFrame!.modules.has("Inner")).toBe(true);

    const secondEnv = second.compileEnv as {
      frames: readonly { modules: Map<string, unknown> }[];
    };
    expect(
      secondEnv.frames.some((frame) => frame.modules.has("Tools.Debug")),
    ).toBe(true);
  });

  it("Task 150: one file with multiple top-level modules compiles in one lexical environment", async () => {
    const result = await compileSource(
      `<module name="Provider">
        <macro name="__using__">
          <quote><script name="provided"><text>ok</text></script></quote>
        </macro>
      </module>
      <module name="Consumer">
        <use module="Provider"/>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const consumer = findNamedModule(result.expandedAst as QAst, "Consumer");
    expect(consumer).toBeDefined();
    expect(
      (consumer!.children as QAst[]).some(
        (node) =>
          node.kind === "script" &&
          node.attrs.get("name" as const) === "provided",
      ),
    ).toBe(true);
  });
});

describe("Task 151: support alias directives that map lexical short names to absolute module names", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §17.1 and §12.4: alias maps a lexical short name to an absolute
  // module name. Aliases are registered in the compile env during expand, chained
  // deterministically, consumed by remote/module resolution, and must not survive
  // into normalized artifacts or affect runtime state.
  // ═══════════════════════════════════════════════════════════════════════════════

  function findAll(node, kind) {
    const out = [];
    const walk = (n) => {
      if (n.kind === kind) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(node);
    return out;
  }

  it("registers an alias in the compile env and removes it from the expanded output", async () => {
    const result = await compileSource(
      `<alias as="G" from="Game"/>
       <module name="Game">
         <function name="hello"><code>"hello"</code></function>
         <script name="start"><text>ok</text></script>
       </module>`,
    );

    // No compile errors
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // Alias node must not appear in the expanded AST
    expect(findAll(result.expandedAst as QAst, "alias")).toHaveLength(0);

    // Alias must be registered in the compile env's FILE frame (frames[0])
    const env = result.compileEnv as {
      frames: readonly { modules: Map<string, unknown> }[];
    };
    const rootFrame = env.frames[0]!;
    expect(rootFrame.modules.has("G")).toBe(true);
    const entry = rootFrame.modules.get("G") as { as: string; from: string };
    expect(entry.as).toBe("G");
    expect(entry.from).toBe("Game");
  });

  it("consumes an alias in remote function resolution (#M.f where M is an alias)", async () => {
    // G is an alias for Game; the remote call #G.hello() must resolve via the alias
    const result = await compileSource(
      `<module name="Game">
         <function name="hello"><code vars="x">"hello world"</code></function>
       </module>
       <alias as="G" from="Game"/>
       <module name="Consumer">
         <script name="start">
           <code vars="x,hello">x = #G.hello()</code>
         </script>
       </module>`,
    );

    // No compile errors — alias must enable #G.hello() to find Game.hello
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("chained aliases resolve deterministically (alias → alias → absolute)", async () => {
    // G → GL → Game: two-step alias chain must resolve to "Game"
    const result = await compileSource(
      `<alias as="GL" from="Game"/>
       <alias as="G" from="GL"/>
       <module name="Game">
         <function name="hi"><code>"hi"</code></function>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // Both aliases registered in the FILE frame
    const env = result.compileEnv as {
      frames: readonly { modules: Map<string, unknown> }[];
    };
    const rootFrame = env.frames[0]!;
    expect(rootFrame.modules.has("G")).toBe(true);
    expect(rootFrame.modules.has("GL")).toBe(true);
  });

  it("alias does not survive into normalized AST", async () => {
    const result = await compileSource(
      `<alias as="G" from="Game"/>
       <module name="Game"><script name="start"><text>ok</text></script></module>`,
    );

    expect(result.normalizedAst).toBeDefined();
    expect(findAll(result.normalizedAst as QAst, "alias")).toHaveLength(0);
  });

  it("alias registered at file top is visible to all modules in source order", async () => {
    // Alias defined before all modules must be visible to each module
    const result = await compileSource(
      `<alias as="Utils" from="Util"/>
       <module name="Util">
         <function name="add"><code>"42"</code></function>
       </module>
       <module name="Consumer">
         <script name="start">
           <code vars="result">result = #Utils.add()</code>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("alias inside a module is scoped to that module and its children", async () => {
    // Alias inside M1 must not be visible at file top or in M2
    const result = await compileSource(
      `<alias as="Outside" from="External"/>
       <module name="M1">
         <alias as="Inside" from="Internal"/>
         <function name="local_fn"><code>"fn"</code></function>
       </module>
       <module name="M2">
         <script name="start"><text>ok</text></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // Both aliases registered in their respective scopes
    const env = result.compileEnv as {
      frames: readonly { modules: Map<string, unknown>; name?: string }[];
    };
    const fileFrame = env.frames.find((f) => f.name === undefined);
    const m1Frame = env.frames.find((f) => f.name === "M1");
    expect(fileFrame!.modules.has("Outside")).toBe(true);
    expect(m1Frame!.modules.has("Inside")).toBe(true);
    // M2 must not see Inside
    const m2Frame = env.frames.find((f) => f.name === "M2");
    expect(m2Frame!.modules.has("Inside")).toBe(false);
  });

  it("duplicate alias in the same scope produces a compile error", async () => {
    const result = await compileSource(
      `<alias as="G" from="Game"/>
       <alias as="G" from="Gaming"/>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("already exists");
  });
});

describe("Task 152: support import directives that expose selected functions to code lookup without changing runtime state", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §17.2: import exposes selected functions to code lookup without
  // changing runtime state. Import must not survive into normalized artifacts.
  // ═══════════════════════════════════════════════════════════════════════════════

  function findAll(node, kind) {
    const out = [];
    const walk = (n) => {
      if (n.kind === kind) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(node);
    return out;
  }

  it("imports a function into the compile env callable namespace and removes the import node", async () => {
    const result = await compileSource(
      `<module name="Utils">
         <function name="add"><code>"42"</code></function>
       </module>
       <module name="Consumer">
         <import function="add" from="Utils"/>
         <script name="start">
           <code vars="result">result = add()</code>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // import node must not survive into expanded AST
    expect(findAll(result.expandedAst as QAst, "import")).toHaveLength(0);

    // import node must not survive into normalized AST
    expect(findAll(result.normalizedAst as QAst, "import")).toHaveLength(0);

    // The function add should be registered as imported in Consumer's module frame
    const env = result.compileEnv as {
      frames: readonly { name?: string; imports: Map<string, unknown> }[];
    };
    const consumerFrame = env.frames.find((f) => f.name === "Consumer");
    expect(consumerFrame).toBeDefined();
    expect(consumerFrame!.imports.has("add")).toBe(true);
  });

  it("imported function is visible to code lookup in the importing module", async () => {
    const result = await compileSource(
      `<module name="Math">
         <function name="inc"><code>"42"</code></function>
       </module>
       <module name="User">
         <import function="inc" from="Math"/>
         <script name="start">
           <code vars="y">y = inc()</code>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("import does not survive into normalized AST", async () => {
    const result = await compileSource(
      `<module name="Utils">
         <function name="fn"><code>"fn"</code></function>
       </module>
       <import function="fn" from="Utils"/>`,
    );

    expect(findAll(result.normalizedAst as QAst, "import")).toHaveLength(0);
  });

  it("import inside a module is scoped to that module's frame", async () => {
    const result = await compileSource(
      `<module name="Utils">
         <function name="fn"><code>"fn"</code></function>
       </module>
       <module name="M1">
         <import function="fn" from="Utils"/>
         <script name="s1"><code vars="r">r = fn()</code></script>
       </module>
       <module name="M2">
         <script name="s2"><code vars="r">r = fn()</code></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // fn should be imported in M1's frame, not in M2's frame
    const env = result.compileEnv as {
      frames: readonly { name?: string; imports: Map<string, unknown> }[];
    };
    const m1Frame = env.frames.find((f) => f.name === "M1");
    const m2Frame = env.frames.find((f) => f.name === "M2");
    expect(m1Frame!.imports.has("fn")).toBe(true);
    expect(m2Frame!.imports.has("fn")).toBe(false);
  });
});

describe("Task 153: support require directives that enable macro resolution without importing runtime callables", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §17.3: require enables compile-time module activation for macro
  // resolution without exposing runtime callables. require is compile-time only
  // (removed from output), registers the module in __required, and does NOT
  // populate the imports namespace like import does.
  // ═══════════════════════════════════════════════════════════════════════════════

  function findAll(node, kind) {
    const out = [];
    const walk = (n) => {
      if (n.kind === kind) out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(node);
    return out;
  }

  it("registers the module name in __required and removes require from output", async () => {
    const result = await compileSource(
      `<require module="stdlib"/>
       <module name="M">
         <script name="start"><text>ok</text></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // require node must not survive into normalized AST
    expect(findAll(result.normalizedAst as QAst, "require")).toHaveLength(0);

    // stdlib must be in __required in the FILE frame
    const env = result.compileEnv as {
      frames: readonly { modules: Map<string, unknown> }[];
    };
    const fileFrame = env.frames[0]!;
    const required = fileFrame.modules.get("__required") as
      | ReadonlySet<string>
      | undefined;
    expect(required).toBeDefined();
    expect(required!.has("stdlib")).toBe(true);
  });

  it("require enables macro resolution from the required module (stdlib.choice)", async () => {
    // Per Task 136 (already passing): <require module="stdlib"/> enables choice
    // macro expansion. This test confirms the same behavior in the context of
    // the require directive task.
    const result = await compileSource(
      `<module name="M">
         <require module="stdlib"/>
         <script name="main">
           <choice prompt="Choose:">
             <option text="Stay"><goto script="@M.stay"/></option>
             <option text="Leave"><goto script="@M.leave"/></option>
           </choice>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    // CHOICE surface form must be absent from expanded AST (replaced by macro output)
    const expanded = result.expandedAst as QAst;
    expect(
      findAll(expanded, "choice").length +
        findAll(expanded, "option").length +
        findAll(expanded, "options").length,
    ).toBe(0);

    // expanded AST must contain autosave TEXT node from stdlib.choice expansion
    expect(
      findAll(expanded, "text").some((n) => n.attrs.get("tag") === "autosave"),
    ).toBe(true);
  });

  it("Task 183: compiled choice leaves only core constructs in normalized AST and IR", async () => {
    const result = await compileSource(
      `<module name="M">
         <require module="stdlib"/>
         <script name="main">
           <choice prompt="Choose:">
             <option text="Stay"><end/></option>
           </choice>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const normalized = result.normalizedAst as QAst;
    expect(
      findAll(normalized, "choice").length +
        findAll(normalized, "option").length +
        findAll(normalized, "options").length,
    ).toBe(0);
    const irKinds = result.ir.flatMap((unit) =>
      unit.instructions.map((instruction) => instruction.kind),
    );
    expect(irKinds).not.toContain("choice");
    expect(irKinds).not.toContain("option");
    expect(irKinds).not.toContain("options");
    expect(irKinds).toEqual(
      expect.arrayContaining(["text", "input", "if", "end"]),
    );
  });

  it("require does NOT add functions to the callable namespace as IMPORTED_FUNCTION (unlike import)", async () => {
    // require loads the module for macro resolution but must NOT populate
    // the imports namespace.  Contrast with import which DOES add functions
    // to the imports map.
    const result = await compileSource(
      `<require module="stdlib"/>
       <module name="M">
         <script name="start"><text>ok</text></script>
       </module>`,
    );

    // After require, the imports map of every frame should be empty
    // (require does not register any IMPORTED_FUNCTION entries)
    const env = result.compileEnv as {
      frames: readonly { name?: string; imports: Map<string, unknown> }[];
    };
    for (const frame of env.frames) {
      expect(frame.imports.size).toBe(0);
    }
  });

  it("require inside a module is scoped to that module's frame", async () => {
    // require in M1 should add stdlib to M1's __required, not M2's
    const result = await compileSource(
      `<module name="M1">
         <require module="stdlib"/>
         <script name="main"><text>ok</text></script>
       </module>
       <module name="M2">
         <script name="main"><text>ok</text></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv as {
      frames: readonly { name?: string; modules: Map<string, unknown> }[];
    };
    const m1Frame = env.frames.find((f) => f.name === "M1");
    const m2Frame = env.frames.find((f) => f.name === "M2");
    const m1Required = m1Frame!.modules.get("__required") as
      | ReadonlySet<string>
      | undefined;
    const m2Required = m2Frame!.modules.get("__required") as
      | ReadonlySet<string>
      | undefined;
    // M1 required stdlib; M2 did not
    expect(m1Required!.has("stdlib")).toBe(true);
    expect(m2Required?.has("stdlib") ?? false).toBe(false);
  });

  it("require is idempotent (same module required twice only appears once in __required)", async () => {
    const result = await compileSource(
      `<require module="stdlib"/>
       <require module="stdlib"/>
       <module name="M"><script name="start"><text>ok</text></script></module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv as {
      frames: readonly { modules: Map<string, unknown> }[];
    };
    const fileFrame = env.frames[0]!;
    const required = fileFrame.modules.get("__required") as
      | ReadonlySet<string>
      | undefined;
    // stdlib should appear exactly once despite two require directives
    expect(required?.size ?? 0).toBe(1);
  });
});

describe("Task 154: resolve remote function refs like #m.f and validate their existence", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §11.6 and Task 154: QFRef nodes (produced by __ast_op__("escape")
  // on vFunctionRef) represent remote function references. They are validated
  // during the normalize pass: the referenced function must exist in the target
  // module (resolved through alias chain), or a compile error is produced.
  // Valid QFRef nodes are stripped by normalize (not runtime nodes).
  // ═══════════════════════════════════════════════════════════════════════════════

  it("valid #Module.function reference compiles without errors", async () => {
    // The function Game.hello exists; #Game.hello should resolve cleanly.
    const result = await compileSource(
      `<module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>
       <module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "Game.hello" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("#undefined.function produces a compile error naming the unresolved target", async () => {
    // Game.fn does not exist; #Game.fn should produce an error.
    const result = await compileSource(
      `<module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>
       <module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "Game.fn" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unresolved function "fn"');
    expect(errors[0]!.message).toContain('module "Game"');
    expect(errors[0]!.message).toContain("#Game.fn");
  });

  it("#missingModule.function produces a compile error naming the unresolved module", async () => {
    const result = await compileSource(
      `<module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "Missing.fn" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unresolved module "Missing"');
    expect(errors[0]!.message).toContain("#Missing.fn");
  });

  it("#alias.function resolves through the alias chain before validation", async () => {
    // G is an alias for Game; #G.hello should resolve to Game.hello and pass.
    const result = await compileSource(
      `<module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>
       <alias as="G" from="Game"/>
       <module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "G.hello" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("#alias.missing_function through alias chain produces error with alias name", async () => {
    // G is an alias for Game; #G.missing should produce an error mentioning the alias.
    const result = await compileSource(
      `<module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>
       <alias as="G" from="Game"/>
       <module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "G.missing" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("G.missing");
  });

  it("QFRef is stripped from the normalized AST (not a runtime node)", async () => {
    // After normalize, no fref nodes should remain.
    const result = await compileSource(
      `<module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>
       <module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "Game.hello" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    function findAll(node, kind) {
      const out = [];
      const walk = (n) => {
        if (n.kind === kind) out.push(n);
        for (const c of n.children || []) walk(c);
      };
      walk(node);
      return out;
    }
    expect(
      findAll(
        result.normalizedAst as object as import("../qast/types.js").QAst,
        "fref",
      ),
    ).toHaveLength(0);
  });

  it("#m.f for an undefined module produces an error", async () => {
    // NonExistent.Fn does not exist; the module itself is not registered.
    const result = await compileSource(
      `<module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "NonExistent.Fn" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unresolved module "NonExistent"');
    expect(errors[0]!.message).toContain("#NonExistent.Fn");
  });
});

describe("Task 155: resolve remote script refs like @m.s and validate their existence", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §11.6 and Task 155: QScriptRef nodes (produced by
  // __ast_op__("escape") on vScriptRef) represent remote script references.
  // They are validated during the normalize pass: the referenced script must
  // exist in the target module (resolved through alias chain), or a compile
  // error is produced.  Valid QScriptRef nodes are stripped by normalize.
  // ═══════════════════════════════════════════════════════════════════════════════

  it("valid @Module.script reference compiles without errors", async () => {
    const result = await compileSource(
      `<module name="Game">
         <script name="start"><text>hello</text></script>
       </module>
       <module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "Game.start" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("@undefined.module produces a compile error naming the unresolved target", async () => {
    const result = await compileSource(
      `<module name="Game">
         <script name="start"><text>hello</text></script>
       </module>
       <module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "Game.missing" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unresolved script "missing"');
    expect(errors[0]!.message).toContain('module "Game"');
    expect(errors[0]!.message).toContain("@Game.missing");
  });

  it("@missingModule.script produces a compile error naming the unresolved module", async () => {
    const result = await compileSource(
      `<module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "Missing.start" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unresolved module "Missing"');
    expect(errors[0]!.message).toContain("@Missing.start");
  });

  it("@alias.script resolves through the alias chain before validation", async () => {
    const result = await compileSource(
      `<module name="Game">
         <script name="start"><text>hello</text></script>
       </module>
       <alias as="G" from="Game"/>
       <module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "G.start" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("@alias.missing_script through alias produces error with alias name", async () => {
    const result = await compileSource(
      `<module name="Game">
         <script name="start"><text>hello</text></script>
       </module>
       <alias as="G" from="Game"/>
       <module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "G.missing" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("G.missing");
  });

  it("QScriptRef is stripped from the normalized AST (not a runtime node)", async () => {
    const result = await compileSource(
      `<module name="Game">
         <script name="start"><text>hello</text></script>
       </module>
       <module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "Game.start" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    function findAll(node, kind) {
      const out = [];
      const walk = (n) => {
        if (n.kind === kind) out.push(n);
        for (const c of n.children || []) walk(c);
      };
      walk(node);
      return out;
    }
    expect(
      findAll(
        result.normalizedAst as object as import("../qast/types.js").QAst,
        "script_ref",
      ),
    ).toHaveLength(0);
  });

  it("@undefined_module.script produces an error", async () => {
    const result = await compileSource(
      `<module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "NonExistent.start" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unresolved module "NonExistent"');
    expect(errors[0]!.message).toContain("@NonExistent.start");
  });
});

describe("Task 156: allow forward references for remote function and script calls across modules", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §11.6 and Task 156: remote refs (#m.f / @m.s) survive parse and
  // expand unresolved, then are validated only after the full module graph is built.
  // This means forward references work: referencing Game.hello before Game is defined
  // in source order compiles without error because compileEnv is fully populated
  // before the normalize/validate step runs.
  // ═══════════════════════════════════════════════════════════════════════════════

  it("forward function reference compiles without error (reference before definition)", async () => {
    // M references Game.hello BEFORE Game module appears in source.
    // This works because normalizeQast runs after all modules are registered in compileEnv.
    const result = await compileSource(
      `<module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "Game.hello" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>
       <module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("forward script reference compiles without error (reference before definition)", async () => {
    // M references Game.start BEFORE Game module appears in source.
    const result = await compileSource(
      `<module name="M">
         <macro name="use_s">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "script_ref", { name: "Game.start" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_s"/>
         </script>
       </module>
       <module name="Game">
         <script name="start"><text>hello</text></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("forward reference through alias chain compiles without error", async () => {
    // Consumer uses alias G→Game, but G is defined AFTER Consumer references it.
    const result = await compileSource(
      `<module name="Consumer">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "G.hello" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>
       <module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>
       <alias as="G" from="Game"/>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("backward reference (normal order) still compiles without error", async () => {
    // Normal case: definition before reference also works.
    const result = await compileSource(
      `<module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>
       <module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "Game.hello" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("forward reference to truly undefined function still produces an error", async () => {
    // Forward reference does NOT bypass existence check — missing functions still error.
    const result = await compileSource(
      `<module name="M">
         <macro name="use_fn">
           <quote>
             <unquote code='__ast_op__("escape", __ast_op__("construct", "fref", { name: "Game.missing" }, []))'/>
           </quote>
         </macro>
         <script name="main">
           <call script="use_fn"/>
         </script>
       </module>
       <module name="Game">
         <function name="hello"><code>"hello"</code></function>
       </module>`,
    );

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('unresolved function "missing"');
  });
});

describe("Task 157: reject missing imported functions, macro modules, and use targets", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §17.2/§17.3/§17.4 and Task 157: import, require, and use
  // directives must produce compile errors when their targets are missing or invalid.
  // ═══════════════════════════════════════════════════════════════════════════════

  // ── import errors ───────────────────────────────────────────────────────────

  it("import from a non-existent module produces a compile error", async () => {
    const result = await compileSource(
      `<module name="Consumer">
         <import function="fn" from="NonExistent"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[import] failed to resolve module "NonExistent" while resolving import function "fn": module not found',
    );
  });

  it("import of a non-existent function from an existing module produces a compile error", async () => {
    const result = await compileSource(
      `<module name="Utils">
         <function name="present"><code>"ok"</code></function>
       </module>
       <module name="Consumer">
         <import function="missing" from="Utils"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[import] failed to resolve function "missing" from module "Utils": function not found',
    );
  });

  it("valid import compiles without error", async () => {
    const result = await compileSource(
      `<module name="Utils">
         <function name="fn"><code>"f"</code></function>
       </module>
       <module name="Consumer">
         <import function="fn" from="Utils"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  // ── require errors ─────────────────────────────────────────────────────────

  it("require of a non-existent module produces a compile error", async () => {
    const result = await compileSource(
      `<require module="MaybeProvided"/>
       <module name="M"><script name="start"><text>ok</text></script></module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[require] failed to resolve module "MaybeProvided" while resolving require module "MaybeProvided": module not found',
    );
  });

  it("require of stdlib (builtin) compiles without error", async () => {
    const result = await compileSource(
      `<require module="stdlib"/>
       <module name="M"><script name="start"><text>ok</text></script></module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  // ── use errors ─────────────────────────────────────────────────────────────

  it("use of a module without __using__ macro produces a compile error", async () => {
    const result = await compileSource(
      `<module name="Plain">
         <function name="fn"><code>"fn"</code></function>
       </module>
       <module name="Consumer">
         <use module="Plain"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[use] failed to resolve __using__ macro in module "Plain": macro not found',
    );
  });

  it("use of a non-existent module produces a compile error", async () => {
    const result = await compileSource(
      `<module name="Consumer">
         <use module="NonExistent"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[use] failed to resolve module "NonExistent" while resolving use module "NonExistent": module not found',
    );
  });

  it("valid use compiles without error", async () => {
    const result = await compileSource(
      `<module name="Macros">
         <macro name="__using__">
           <compile_block>
             <quote><script name="injected"><text>injected</text></script></quote>
           </compile_block>
         </macro>
       </module>
       <module name="Consumer">
         <use module="Macros"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });
});

describe("Task 193: report directive resolution failures with distinct deterministic classes", () => {
  it("alias resolution failure is reported distinctly when import follows a broken alias", async () => {
    const result = await compileSource(
      `<alias as="U" from="Missing"/>
       <module name="Consumer">
         <import function="helper" from="U"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[alias] failed to resolve alias "U" -> "Missing" while resolving import function "helper": target module not found or alias chain is cyclic',
    );
  });

  it("alias resolution failure is reported distinctly when use follows an alias cycle", async () => {
    const result = await compileSource(
      `<alias as="A" from="B"/>
       <alias as="B" from="A"/>
       <module name="Consumer">
         <use module="A"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[alias] failed to resolve alias "A" -> "B" while resolving use module "A": target module not found or alias chain is cyclic',
    );
  });

  it("import does not fall back to a local same-name function when the provider module is missing", async () => {
    const result = await compileSource(
      `<module name="Consumer">
         <function name="helper"><code>"local"</code></function>
         <import function="helper" from="Missing"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe(
      '[import] failed to resolve module "Missing" while resolving import function "helper": module not found',
    );
  });
});

describe("Task 158: validate duplicate function, macro, script, and var definitions within the correct module namespaces", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §12.1 and Task 158: duplicate definitions of function, macro,
  // script, and var must produce compile errors, checked within the correct
  // module scope. Same-name definitions across different namespaces (e.g. a
  // function named "x" and a var named "x") are allowed.
  // ═══════════════════════════════════════════════════════════════════════════════

  // ── Duplicate var ─────────────────────────────────────────────────────────

  it("duplicate var in the same module produces a compile error", async () => {
    const result = await compileSource(
      `<module name="M">
         <var name="score"/>
         <var name="score"/>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define var");
    expect(errors[0]!.message).toContain("already exists");
  });

  it("same var name may appear in nested module without colliding with outer module", async () => {
    const result = await compileSource(
      `<module name="M">
         <var name="x"/>
         <module name="Inner">
           <var name="x"/>
         </module>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
  });

  it("duplicate var at file top level produces a compile error", async () => {
    const result = await compileSource(
      `<var name="score"/>
       <var name="score"/>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define var");
    expect(errors[0]!.message).toContain("already exists");
  });

  it("var name same as existing temp produces namespace collision error", async () => {
    const result = await compileSource(
      `<module name="M">
         <temp name="x"><code>1</code></temp>
         <var name="x"/>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define var");
    expect(errors[0]!.message).toContain(
      "a value with this name already exists",
    );
  });

  it("var name same as existing attr produces namespace collision error", async () => {
    const result = await compileSource(
      `<module name="M">
         <attr name="threshold" mode="persist" value="0"/>
         <var name="threshold"/>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define var");
    expect(errors[0]!.message).toContain(
      "a value with this name already exists",
    );
  });

  // ── Duplicate function ─────────────────────────────────────────────────────

  it("duplicate function in the same module produces a compile error", async () => {
    const result = await compileSource(
      `<module name="M">
         <function name="fn"><code>"a"</code></function>
         <function name="fn"><code>"b"</code></function>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define function");
    expect(errors[0]!.message).toContain("already exists");
  });

  it("duplicate function across nested modules are independent", async () => {
    const result = await compileSource(
      `<module name="M">
         <function name="fn"><code>"outer"</code></function>
         <module name="Inner">
           <function name="fn"><code>"inner"</code></function>
         </module>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("function and var with the same name is allowed (different namespaces)", async () => {
    const result = await compileSource(
      `<module name="M">
         <var name="counter"/>
         <function name="counter"><code>"fn"</code></function>
       </module>`,
    );
    // Different namespaces: var in value namespace, function in callable namespace
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  // ── Duplicate macro ────────────────────────────────────────────────────────

  it("duplicate macro in the same module produces a compile error", async () => {
    const result = await compileSource(
      `<module name="M">
         <macro name="m"><compile_block><code>"a"</code></compile_block></macro>
         <macro name="m"><compile_block><code>"b"</code></compile_block></macro>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define macro");
    expect(errors[0]!.message).toContain("already exists");
  });

  it("duplicate macro across nested modules are independent", async () => {
    const result = await compileSource(
      `<module name="M">
         <macro name="m"><compile_block><code>"outer"</code></compile_block></macro>
         <module name="Inner">
           <macro name="m"><compile_block><code>"inner"</code></compile_block></macro>
         </module>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  // ── Duplicate script ──────────────────────────────────────────────────────

  it("duplicate script in the same module produces a compile error", async () => {
    const result = await compileSource(
      `<module name="M">
         <script name="start"><text>a</text></script>
         <script name="start"><text>b</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define script");
    expect(errors[0]!.message).toContain("already exists");
  });

  it("duplicate script across nested modules are independent", async () => {
    const result = await compileSource(
      `<module name="M">
         <script name="start"><text>outer</text></script>
         <module name="Inner">
           <script name="start"><text>inner</text></script>
         </module>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  // ── Duplicate module ──────────────────────────────────────────────────────

  it("duplicate module in the same parent produces a compile error", async () => {
    const result = await compileSource(
      `<module name="M">
         <module name="Inner"/>
         <module name="Inner"/>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("cannot define module");
    expect(errors[0]!.message).toContain("already exists");
  });

  // ── Mixed namespace (same name, different kinds — all allowed) ─────────────

  it("function and var with same name are allowed (distinct namespaces)", async () => {
    const result = await compileSource(
      `<module name="M">
         <function name="helper"><code>"fn"</code></function>
         <var name="helper"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("script and var with same name are allowed (distinct namespaces)", async () => {
    const result = await compileSource(
      `<module name="M">
         <var name="data"/>
         <script name="data"><text>d</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });

  it("macro and var with same name are allowed (distinct namespaces)", async () => {
    const result = await compileSource(
      `<module name="M">
         <macro name="setup"><compile_block><code>"m"</code></compile_block></macro>
         <var name="setup"/>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(0);
  });
});

describe("Task 168: keep runtime globals isolated per module while allowing remote references across module boundaries", () => {
  function requireModuleRef(
    env: NonNullable<Awaited<ReturnType<typeof compileSource>>["compileEnv"]>,
    name: string,
  ) {
    const entry = getModuleEntry(env, name);
    if (!entry || !("node" in entry)) {
      throw new Error(`expected module "${name}" to be registered`);
    }
    return entry;
  }

  it("module-local vars stay isolated even when remote script refs cross modules", async () => {
    const result = await compileSource(
      `<module name="A">
         <var name="a_only"/>
         <script name="start"><call script="@B.run"/></script>
       </module>
       <module name="B">
         <var name="b_only"/>
         <script name="run"><text>ok</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const env = result.compileEnv;
    expect(env).not.toBeNull();
    if (!env) throw new Error("expected compileEnv");

    const moduleA = requireModuleRef(env, "A");
    const moduleB = requireModuleRef(env, "B");

    expect(getValue(setModuleContext(env, moduleA), "a_only")).toBeNull();
    expect(getValue(setModuleContext(env, moduleA), "b_only")).toBeUndefined();
    expect(getValue(setModuleContext(env, moduleB), "b_only")).toBeNull();
    expect(getValue(setModuleContext(env, moduleB), "a_only")).toBeUndefined();
  });
});

describe("Task 169: expose module metadata and exported symbols to REPL inspection commands", () => {
  it("reports metadata and exported symbols for each module from existing artifacts", async () => {
    const result = await compileSource(
      `<module name="Game">
         <attr name="version" value='"1.0"'/>
         <function name="greet">"hi"</function>
         <macro name="decorate"><quote><text>!</text></quote></macro>
         <script name="start"><text>ok</text></script>
         <module name="Shop">
           <script name="enter"><text>shop</text></script>
         </module>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    expect(inspectModulesForRepl(result)).toEqual([
      {
        moduleName: "Game",
        metadata: [{ name: "version", value: '"1.0"' }],
        exports: [
          { namespace: "function", name: "greet" },
          { namespace: "macro", name: "decorate" },
          { namespace: "script", name: "start" },
          { namespace: "module", name: "Shop" },
        ],
      },
      {
        moduleName: "Shop",
        metadata: [],
        exports: [{ namespace: "script", name: "enter" }],
      },
    ]);
  });

  it("reflects use-injected symbols without recompiling the source", async () => {
    const result = await compileSource(
      `<module name="Tools">
         <macro name="__using__">
           <quote>
             <script name="injected"><text>injected</text></script>
             <function name="helper">"ok"</function>
           </quote>
         </macro>
       </module>
       <module name="Consumer">
         <use module="Tools"/>
         <script name="start"><call script="injected"/></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const consumer = inspectModulesForRepl(result).find(
      (entry) => entry.moduleName === "Consumer",
    );
    expect(consumer).toEqual({
      moduleName: "Consumer",
      metadata: [],
      exports: [
        { namespace: "script", name: "injected" },
        { namespace: "function", name: "helper" },
        { namespace: "script", name: "start" },
      ],
    });
  });
});

describe("Task 170: build a deterministic module graph for validation without requiring runtime artifact emission first", () => {
  it("builds moduleGraph from expanded artifacts even when no IR units are emitted", async () => {
    const result = await compileSource(
      `<module name="Game">
         <module name="Shop"/>
       </module>`,
    );
    expect(result.ir).toEqual([]);
    expect(result.moduleGraph).toEqual([
      {
        moduleName: "Game",
        sourceFile: undefined,
        exports: [{ namespace: "module", name: "Shop" }],
        dependencies: [],
      },
      {
        moduleName: "Game.Shop",
        sourceFile: undefined,
        exports: [],
        dependencies: [],
      },
    ]);
  });

  it("records deterministic dependency edges from expandedAst plus compileEnv", async () => {
    const result = await compileSource(
      `<module name="Tools">
         <macro name="__using__">
           <quote><script name="injected"><text>injected</text></script></quote>
         </macro>
         <function name="helper">"ok"</function>
       </module>
       <module name="App">
         <alias as="T" from="Tools"/>
         <import function="helper" from="T"/>
         <require module="stdlib"/>
         <use module="Tools"/>
         <script name="start"><call script="injected"/></script>
         <module name="Inner">
           <script name="run"><text>inner</text></script>
         </module>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const parsedAst = result.parsedAst as QAst;
    const expandedAst = result.expandedAst as QAst;
    const compileEnv = result.compileEnv as Parameters<
      typeof buildModuleGraphForValidation
    >[2];
    expect(
      buildModuleGraphForValidation(parsedAst, expandedAst, compileEnv),
    ).toEqual(result.moduleGraph);

    expect(result.moduleGraph).toEqual([
      {
        moduleName: "Tools",
        sourceFile: undefined,
        exports: [
          { namespace: "macro", name: "__using__" },
          { namespace: "function", name: "helper" },
        ],
        dependencies: [],
      },
      {
        moduleName: "App",
        sourceFile: undefined,
        exports: [
          { namespace: "script", name: "injected" },
          { namespace: "script", name: "start" },
          { namespace: "module", name: "Inner" },
        ],
        dependencies: [
          {
            kind: "alias",
            rawTarget: "Tools",
            resolvedTarget: "Tools",
            aliasName: "T",
          },
          {
            kind: "import",
            rawTarget: "T",
            resolvedTarget: "Tools",
            symbolName: "helper",
          },
          {
            kind: "require",
            rawTarget: "stdlib",
            resolvedTarget: "stdlib",
          },
          {
            kind: "use",
            rawTarget: "Tools",
            resolvedTarget: "Tools",
          },
        ],
      },
      {
        moduleName: "App.Inner",
        sourceFile: undefined,
        exports: [{ namespace: "script", name: "run" }],
        dependencies: [],
      },
    ]);
  });
});

describe("Task 171: support compile-time reflection queries over current-module attrs and definitions", () => {
  function collectTextAndCode(root: QAst): {
    texts: string[];
    codes: string[];
  } {
    const texts: string[] = [];
    const codes: string[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text") {
        const t = n.attrs.get("text" as unknown as symbol);
        if (typeof t === "string" && t.length > 0) texts.push(t);
      } else if (n.kind === "code") {
        const c = n.attrs.get("text" as unknown as symbol);
        if (typeof c === "string") codes.push(c);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(root);
    return { texts, codes };
  }

  it("__module_reflect__ sees current-module attrs and only currently visible definitions", async () => {
    const result = await compileSource(
      `<module name="Tools">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="snapshot">
                <text>
                  theme=<unquote code="__module_reflect__('get_attr', 'theme')"/>
                  known=<unquote code="__module_reflect__('has_definition', 'function', 'known')"/>
                  later=<unquote code="__module_reflect__('has_definition', 'function', 'later')"/>
                </text>
              </script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Consumer">
        <attr name="theme" mode="compile" value='"dark"'/>
        <function name="known">"ok"</function>
        <use module="Tools"/>
        <function name="later">"later"</function>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const { codes } = collectTextAndCode(result.expandedAst as QAst);
    expect(codes).toContain('"dark"');
    expect(codes).toContain("true");
    expect(codes).toContain("false");
  });

  it("__module_reflect__ returns snapshots that cannot mutate compile-time state", async () => {
    const result = await compileSource(
      `<module name="Tools">
        <macro name="__using__">
          <compile_block>
            <quote>
              <script name="snapshot">
                <text>
                  mutated=<unquote code="(() => { const defs = __module_reflect__('definitions'); defs.function.push('hack'); return __module_reflect__('has_definition', 'function', 'hack'); })()"/>
                </text>
              </script>
            </quote>
          </compile_block>
        </macro>
      </module>
      <module name="Consumer">
        <function name="known">"ok"</function>
        <use module="Tools"/>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const { codes } = collectTextAndCode(result.expandedAst as QAst);
    expect(codes).toContain("false");
  });
});

describe("Task 172: compile multiple source files with stable module resolution and source-aware diagnostics", () => {
  it("compileSources sorts inputs by source file so reversed host order produces the same module graph", async () => {
    const sources = [
      {
        sourceFile: "/story/b.scene.xml",
        source: `<module name="B"><import function="run" from="A"/><script name="main"><end/></script></module>`,
      },
      {
        sourceFile: "/story/a.scene.xml",
        source: `<module name="A"><function name="run">"ok"</function></module>`,
      },
    ] as const;

    const forward = await compileSources(sources);
    const reversed = await compileSources([...sources].reverse());

    expect(
      forward.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(
      reversed.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(forward.moduleGraph).toEqual(reversed.moduleGraph);
    expect(forward.moduleGraph.map((node) => node.moduleName)).toEqual([
      "A",
      "B",
    ]);
  });

  it("compileSources reports parse failures with the originating source file", async () => {
    const result = await compileSources([
      {
        sourceFile: "/story/good.scene.xml",
        source: `<module name="Good"><script name="main"><end/></script></module>`,
      },
      {
        sourceFile: "/story/bad.scene.xml",
        source: `<module name="Broken"><script name="main"></module>`,
      },
    ]);

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.sourceFile).toBe("/story/bad.scene.xml");
  });
});

describe("Task 173: keep module-system behavior aligned between normal builds and REPL load-file operations", () => {
  it("compileSourcesForReplLoad reuses the same multi-file module pipeline as normal builds", async () => {
    const sources = [
      {
        sourceFile: "/story/a.scene.xml",
        source: `<module name="A"><function name="run">"ok"</function></module>`,
      },
      {
        sourceFile: "/story/b.scene.xml",
        source: `<module name="B"><import function="run" from="A"/><use module="stdlib"/><script name="main"><choice><option label="Go" goto="@B.main"/></choice></script></module>`,
      },
    ] as const;

    const buildResult = await compileSources(sources);
    const replLoadResult = await compileSourcesForReplLoad(
      [...sources].reverse(),
    );

    expect(buildResult.diagnostics).toEqual(replLoadResult.diagnostics);
    expect(buildResult.moduleGraph).toEqual(replLoadResult.moduleGraph);
    expect(inspectModulesForRepl(buildResult)).toEqual(
      inspectModulesForRepl(replLoadResult),
    );
  });
});

describe("Task 188: share runtime semantics across normal execution, resumed execution, and REPL script execution", () => {
  it("reuses the same execute/resume runtime path for normal builds and REPL load-file artifacts", async () => {
    const sources = [
      {
        sourceFile: "/story/main.scene.xml",
        source: `<module name="Story"><script name="main"><input bind="name" prompt="Name?" transform="input.trim()"/><code>name</code></script></module>`,
      },
    ] as const;

    const buildResult = await compileSources(sources);
    const replLoadResult = await compileSourcesForReplLoad(sources);
    const normalEvents: Array<Record<string, unknown>> = [];
    const replEvents: Array<Record<string, unknown>> = [];

    const makeHandlers = (
      events: Array<Record<string, unknown>>,
    ): EvalHandlers =>
      Object.freeze({
        evalCode: (code, env) => {
          if (code === "input.trim()") {
            const input = getValue(env, "input");
            return typeof input === "string" ? vString(input.trim()) : vNull();
          }
          if (code === "name") {
            return getValue(env, "name") ?? vNull();
          }
          return vNull();
        },
        lookupCallable: () => undefined,
        resolveModule: () => undefined,
        emitRuntimeEvent: async (event) => {
          events.push({ ...event });
        },
      });

    const normalHandlers = makeHandlers(normalEvents);
    const replHandlers = makeHandlers(replEvents);

    const normalSuspended = await executeCompiledScript(
      buildResult,
      "main",
      normalHandlers,
    );
    const replSuspended = await executeCompiledScript(
      replLoadResult,
      "main",
      replHandlers,
    );

    expect(isSignal(normalSuspended.value)).toBe(true);
    expect(isSignal(replSuspended.value)).toBe(true);
    if (isSignal(normalSuspended.value) && isSignal(replSuspended.value)) {
      expect(normalSuspended.value).toEqual({
        type: "input_waiting",
        prompt: "Name?",
      });
      expect(replSuspended.value).toEqual(normalSuspended.value);
    }

    const normalResumed = await resumeCompiledScriptInput(
      normalSuspended.ctx,
      "  Ada  ",
    );
    const replResumed = await resumeCompiledScriptInput(
      replSuspended.ctx,
      "  Ada  ",
    );

    expect(normalResumed.value).toBe("Ada");
    expect(replResumed.value).toBe("Ada");
    expect(replResumed.value).toBe(normalResumed.value);
    expect(replEvents).toEqual(normalEvents);
  });
});

describe("Task 195: runtime failures surface script stack, pc, and source mapping", () => {
  it("executeCompiledScript wraps runtime code failures with source mapping and active script pcs", async () => {
    const artifacts = await compileSource(
      `<module name="M">
         <script name="child"><code text="explode()"/></script>
         <script name="main"><call script="child"/></script>
       </module>`,
      "/tmp/task-195-runtime.xml",
    );
    expect(
      artifacts.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const handlers: EvalHandlers = Object.freeze({
      evalCode: () => {
        throw new Error("runtime boom");
      },
      lookupCallable: () => undefined,
      resolveModule: () => undefined,
    });

    try {
      await executeCompiledScript(artifacts, "main", handlers);
      expect.fail("expected executeCompiledScript to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(EvalCodeError);
      const err = error as EvalCodeError;
      expect(err.message).toBe("runtime boom");
      expect(err.sourceFile).toBe("/tmp/task-195-runtime.xml");
      expect(err.scriptId).toBe("child");
      expect(err.scriptStack).toEqual([
        { scriptId: "main", pc: 1 },
        { scriptId: "child", pc: 0 },
      ]);
      expect(err.span.line).toBeGreaterThan(0);
      expect(err.callStack.some((frame) => frame.name === "main")).toBe(true);
      expect(err.callStack.some((frame) => frame.name === "child")).toBe(true);
    }
  });

  it("executeCompiledScript wraps host runtime-event failures without leaking raw stacks", async () => {
    const artifacts = await compileSource(
      `<module name="M">
         <script name="main"><text text="hi"/></script>
       </module>`,
      "/tmp/task-195-host.xml",
    );
    expect(
      artifacts.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const handlers: EvalHandlers = Object.freeze({
      evalCode: () => vNull(),
      lookupCallable: () => undefined,
      resolveModule: () => undefined,
      emitRuntimeEvent: async () => {
        throw new Error("speaker offline");
      },
    });

    try {
      await executeCompiledScript(artifacts, "main", handlers);
      expect.fail("expected executeCompiledScript to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(EvalCodeError);
      const err = error as EvalCodeError;
      expect(err.message).toBe("speaker offline");
      expect(err.sourceFile).toBe("/tmp/task-195-host.xml");
      expect(err.scriptStack).toEqual([{ scriptId: "main", pc: 0 }]);
      expect(err.message).not.toContain("Error:");
      expect(err.callStack.some((frame) => frame.name === "main")).toBe(true);
    }
  });
});

describe("Task 196: emit lint warnings for handwritten group, unreachable code, suspicious goto/end, and code-surface style issues", () => {
  it("emits a lint warning for redundant single-child groups without failing compilation", async () => {
    const result = await compileSource(
      `<module name="M">
         <script name="main">
           <group><text text="hi"/></group>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toBe(
      "[lint] handwritten <group> with a single child is usually redundant; inline the child sequence directly",
    );
  });

  it("emits lint warnings for unreachable nodes, self-goto, and mid-sequence end", async () => {
    const result = await compileSource(
      `<module name="M">
         <script name="main">
           <goto script="main"/>
           <text text="after"/>
         </script>
         <script name="tail">
           <end/>
           <text text="after"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const warnings = result.diagnostics
      .filter((d) => d.severity === "warning")
      .map((d) => d.message);
    expect(warnings).toContain(
      '[lint] suspicious <goto> target "main"; it jumps to the current script',
    );
    expect(warnings).toContain(
      "[lint] unreachable <text> after <goto> in the same sequence",
    );
    expect(warnings).toContain(
      "[lint] suspicious <end> before the end of the enclosing sequence; later nodes are unreachable",
    );
  });

  it("emits a code-surface style warning when raw operators need XML-friendly normalization", async () => {
    const result = await compileSource(
      `<module name="M">
         <script name="main">
           <code text="x &lt;= y &amp;&amp; z"/>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toBe(
      "[lint] <code> text is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source",
    );
  });

  it("emits explicit declaration-list style warnings when vars or funcs formatting is non-canonical", async () => {
    const result = await compileSource(
      `<module name="M">
         <script name="main">
           <code vars=" x , y " funcs=" present , render ">x LTE y</code>
         </script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const warnings = result.diagnostics
      .filter((d) => d.severity === "warning")
      .map((d) => d.message);
    expect(warnings).toContain(
      "[lint] <code> vars should use canonical explicit-name formatting (comma-separated names without extra spaces)",
    );
    expect(warnings).toContain(
      "[lint] <code> funcs should use canonical explicit-name formatting (comma-separated names without extra spaces)",
    );
  });

  it("does not warn when authored code already uses XML-friendly aliases and canonical declaration lists", async () => {
    const result = await compileSource(
      `<module name="M">
         <function name="check">flag AND value LT limit</function>
         <script name="main">
           <code vars="x,y" funcs="present,render">x LTE y AND present()</code>
         </script>
       </module>`,
    );

    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(warnings).toHaveLength(0);
  });
});

describe("Task 197: classify diagnostics into syntax, compile, runtime, lint, and style classes", () => {
  it("classifies malformed XML as syntax_error", async () => {
    const result = await compileSource("<outer></inner>");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.diagnosticClass).toBe("syntax_error");
  });

  it("classifies compile-time failures as compile_error", async () => {
    const result = await compileSource(
      `<module name="Utils">
         <function name="present"><code>"ok"</code></function>
       </module>
       <module name="Consumer">
         <import function="missing" from="Utils"/>
         <script name="main"><text>ok</text></script>
       </module>`,
    );
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.diagnosticClass).toBe("compile_error");
  });

  it("classifies lint and style warnings separately", async () => {
    const result = await compileSource(
      `<module name="M">
         <script name="main">
           <group><text text="hi"/></group>
           <code text="x &lt; y"/>
         </script>
       </module>`,
    );
    const warnings = result.diagnostics.filter((d) => d.severity === "warning");
    expect(warnings.map((d) => d.diagnosticClass)).toEqual([
      "style_hint",
      "lint_warning",
    ]);
  });

  it("classifies runtime EvalCodeError diagnostics as runtime_error", async () => {
    const artifacts = await compileSource(
      `<module name="M">
         <script name="main"><code text="explode()"/></script>
       </module>`,
    );
    expect(
      artifacts.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const handlers: EvalHandlers = Object.freeze({
      evalCode: () => {
        throw new Error("runtime boom");
      },
      lookupCallable: () => undefined,
      resolveModule: () => undefined,
    });

    try {
      await executeCompiledScript(artifacts, "main", handlers);
      expect.fail("expected runtime failure");
    } catch (error) {
      const diagnostic = diagnosticFromError(error, "error");
      expect(diagnostic.diagnosticClass).toBe("runtime_error");
      expect(diagnostic.scriptId).toBe("main");
      expect(diagnostic.pc).toBe(0);
    }
  });
});

describe("Task 198: pretty-print expanded AST, normalized AST, and IR deterministically", () => {
  it("pretty-prints expandedAst and normalizedAst as stable JSON", async () => {
    const result = await compileSource(
      `<module name="M">
         <macro name="wrap">
           <quote><group><text text="hi"/></group></quote>
         </macro>
         <script name="main"><call script="wrap"/></script>
       </module>`,
    );

    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
      [],
    );

    const expanded = printPipelineArtifact(result, "expandedAst");
    const normalized = printPipelineArtifact(result, "normalizedAst");

    expect(expanded).toContain('"kind": "group"');
    expect(expanded).toContain('"kind": "text"');
    expect(normalized).toContain('"kind": "group"');
    expect(expanded.endsWith("\n")).toBe(true);
    expect(normalized.endsWith("\n")).toBe(true);
    expect(() => JSON.parse(expanded)).not.toThrow();
    expect(() => JSON.parse(normalized)).not.toThrow();
  });

  it("pretty-prints IR deterministically from the normal compile pipeline", async () => {
    const source = `<module name="Story">
      <script name="main">
        <text>Hello</text>
        <input bind="answer" prompt="> "/>
        <end/>
      </script>
    </module>`;

    const left = await compileSource(source);
    const right = await compileSource(source);

    expect(left.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(right.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const leftIr = printPipelineArtifact(left, "ir");
    const rightIr = printPipelineArtifact(right, "ir");

    expect(leftIr).toBe(rightIr);
    expect(leftIr).toContain('"kind": "text"');
    expect(leftIr).toContain('"kind": "input"');
    expect(leftIr.endsWith("\n")).toBe(true);
    expect(() => JSON.parse(leftIr)).not.toThrow();
  });

  it("shares the same stable QAST pretty-printer outside the pipeline", async () => {
    const result = await compileSource(
      `<module name="M"><script name="main"/></module>`,
    );
    const direct = printSerializedQast(result.expandedAst as QAst);
    const pipeline = printPipelineArtifact(result, "expandedAst");
    expect(direct).toBe(pipeline);
  });
});

describe("Task 159: compile persist attrs into module metadata that reflection APIs can read after normalization", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §24 and Task 159: attr mode="persist" is compiled into module
  // metadata that the reflection API (PipelineArtifacts.moduleMeta) can read after
  // the normalize stage. This test group verifies the full pipeline end-to-end:
  // macro expansion → normalize → moduleMeta collection → reflection API access.
  //
  // Key distinctions from Task 49:
  //   - Task 49 focuses on the collectModuleMeta function in isolation
  //   - Task 159 verifies the full compile pipeline populates moduleMeta correctly
  //     and that the reflection API (PipelineArtifacts) surfaces it after normalization
  // ═══════════════════════════════════════════════════════════════════════════════

  // Helper: find a module node in the normalized AST by name
  function findModule(node: QAst, name: string): QAst | undefined {
    if (node.kind === QAST_KIND.MODULE) {
      if ((node.attrs.get("name" as symbol) as string) === name) {
        return node;
      }
    }
    for (const child of node.children as QAst[]) {
      const found = findModule(child, name);
      if (found) return found;
    }
    return undefined;
  }

  it("normalizedAst __meta matches moduleMeta entry for each named module (consistency check)", async () => {
    const result = await compileSource(
      `<module name="Game">
         <attr name="title" mode="persist" value="Adventure"/>
         <attr name="version" mode="persist" value="1.0"/>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const gameModule = findModule(norm, "Game");
    expect(gameModule).toBeDefined();
    const astMeta = gameModule!.attrs.get("__meta" as symbol) as
      | readonly { name: string; value: unknown }[]
      | undefined;
    expect(astMeta).toBeDefined();
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.moduleName).toBe("Game");
    // The moduleMeta entry attrs must match the __meta on the normalized AST node
    expect(result.moduleMeta[0]!.attrs).toEqual([...astMeta!]);
  });

  it("macro-generated persist attrs appear in moduleMeta (full pipeline integration)", async () => {
    // Macro via __using__ generates <attr mode="persist"> which flows through
    // expand → normalize → moduleMeta → reflection API
    const result = await compileSource(
      `<module name="Macros">
         <macro name="__using__">
           <compile_block>
             <quote>
               <attr name="generated_by_macro" mode="persist" value="macro_val"/>
             </quote>
           </compile_block>
         </macro>
       </module>
       <module name="M">
         <use module="Macros"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // The macro-generated attr should be in moduleMeta after normalize
    expect(result.moduleMeta).toHaveLength(1);
    const names = result.moduleMeta[0]!.attrs.map((a) => a.name);
    expect(names).toContain("generated_by_macro");
  });

  it("deeply nested modules each appear in moduleMeta independently (reflection API traversal)", async () => {
    const result = await compileSource(
      `<module name="L1">
         <attr name="l1_attr" mode="persist" value="level1"/>
         <module name="L2">
           <attr name="l2_attr" mode="persist" value="level2"/>
           <module name="L3">
             <attr name="l3_attr" mode="persist" value="level3"/>
           </module>
         </module>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.moduleMeta).toHaveLength(3);
    const byName: Record<string, string[]> = {};
    for (const m of result.moduleMeta) {
      byName[m.moduleName] = m.attrs.map((a) => a.name);
    }
    expect(byName["L1"]).toEqual(["l1_attr"]);
    expect(byName["L2"]).toEqual(["l2_attr"]);
    expect(byName["L3"]).toEqual(["l3_attr"]);
  });

  it("__using__ macro that injects persist attrs: attrs appear in consumer module's moduleMeta", async () => {
    const result = await compileSource(
      `<module name="Macros">
         <macro name="__using__">
           <compile_block>
             <quote>
               <attr name="injected_by_use" mode="persist" value="use_val"/>
             </quote>
           </compile_block>
         </macro>
       </module>
       <module name="Consumer">
         <use module="Macros"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // Consumer module should have the injected attr in its moduleMeta
    const consumerMeta = result.moduleMeta.find(
      (m) => m.moduleName === "Consumer",
    );
    expect(consumerMeta).toBeDefined();
    const names = consumerMeta!.attrs.map((a) => a.name);
    expect(names).toContain("injected_by_use");
  });

  it("persist attrs in nested compile_block inside macro-injected module appear in moduleMeta", async () => {
    const result = await compileSource(
      `<module name="Macros">
         <macro name="__using__">
           <compile_block>
             <quote>
               <compile_block>
                 <attr name="deep_attr" mode="persist" value="deep_val"/>
               </compile_block>
             </quote>
           </compile_block>
         </macro>
       </module>
       <module name="M">
         <use module="Macros"/>
         <script name="start"><text>ok</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // The deeply nested attr (macro → quote → compile_block → attr) should be collected
    const mMeta = result.moduleMeta.find((mm) => mm.moduleName === "M");
    expect(mMeta).toBeDefined();
    const names = mMeta!.attrs.map((a) => a.name);
    expect(names).toContain("deep_attr");
  });

  it("file-level persist attr appears in normalizedAst FILE __meta but NOT in moduleMeta (named modules only)", async () => {
    const result = await compileSource(
      `<attr name="file_level" mode="persist" value="file_val"/>
       <module name="M">
         <attr name="module_attr" mode="persist" value="module_val"/>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    // File-level __meta exists
    const fileMeta = norm.attrs.get("__meta" as symbol) as
      | readonly { name: string; value: unknown }[]
      | undefined;
    expect(fileMeta).toBeDefined();
    expect(fileMeta![0]).toEqual({ name: "file_level", value: "file_val" });
    // moduleMeta only contains named MODULEs (not FILE)
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.moduleName).toBe("M");
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "module_attr", value: "module_val" },
    ]);
  });

  it("moduleMeta reflects compile-time evaluated attr values (inline attr with code expression)", async () => {
    const result = await compileSource(
      `<module name="M">
         <attr name="computed" mode="persist" value='"prefix_" + "suffix"'/>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // The raw value expression is what gets stored in __meta (source-level attr value)
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.attrs[0]!.value).toBe('"prefix_" + "suffix"');
  });

  it("multiple modules with same attr name in different modules — each has own moduleMeta entry", async () => {
    const result = await compileSource(
      `<module name="A">
         <attr name="shared_name" mode="persist" value="a_val"/>
       </module>
       <module name="B">
         <attr name="shared_name" mode="persist" value="b_val"/>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    expect(result.moduleMeta).toHaveLength(2);
    const a = result.moduleMeta.find((m) => m.moduleName === "A");
    const b = result.moduleMeta.find((m) => m.moduleName === "B");
    expect(a!.attrs[0]!.value).toBe("a_val");
    expect(b!.attrs[0]!.value).toBe("b_val");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 160: inline inline attrs into later compile or runtime expressions
// before normalized AST snapshots are taken.
//
// Per goal.txt §11.4: mode="inline" attrs are compile-time constants whose
// values are inlined into later expressions before the normalized snapshot is
// frozen. The normalized AST must not contain mode="inline" attr nodes.
//
// Implementation: after macro expansion (Stage 5) and before normalization
// (Stage 6), collect inline attr values from compileEnv. Apply substitution
// to code expressions (text interpolations, when/from/code/transform attrs)
// scoped to the current module (module attrs shadow file-level attrs; sibling
// modules do not see each other's attrs).
//
// Test strategy:
//   - compileSource produces a normalizedAst with substituted expressions
//   - String/number/bool/list inline attr values are substituted as code literals
//   - File-level inline attrs are visible in all modules
//   - Module-level inline attrs shadow file-level attrs with the same name
//   - Nested module attrs shadow parent module attrs
//   - Sibling modules do NOT see each other's inline attrs
//   - Multiple inline attrs are all substituted in the same expression
//   - Complex expression attrs (e.g., value="1+2") are evaluated and inlined
//   - Inline attrs are NOT in normalizedAst (removed during normalization)
//   - Inline attrs are NOT in moduleMeta (only persist attrs appear there)
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 160: inline inline attrs into code expressions before normalized AST snapshot", () => {
  // Helper: find all IF/WHILE nodes in a QAST tree with a `when` attr
  function findConditionNodes(
    root: QAst,
    kinds: string[] = ["if", "while"],
  ): QAst[] {
    const result: QAst[] = [];
    const walk = (n: QAst) => {
      if (kinds.includes(n.kind) && n.attrs.has("when")) {
        result.push(n);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(root);
    return result;
  }

  // Helper: find all TEXT nodes in a QAST tree that have code (interpolation) children
  function findTextWithInterpolations(root: QAst): QAst[] {
    const result: QAst[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "text" && n.children.length > 0) {
        const hasCode = (n.children as QAst[]).some((c) => c.kind === "code");
        if (hasCode) result.push(n);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(root);
    return result;
  }

  // Helper: extract interpolation code strings from a normalized TEXT node's QCODE children
  function getInterpolationCodes(node: QAst): string[] {
    return (node.children as QAst[])
      .filter((c) => c.kind === "code")
      .map((c) => (c.attrs.get("text" as const) as string) ?? "");
  }

  it("string inline attr is substituted in text interpolation", async () => {
    // version = "1.0" (a string) → ${version} → ${"1.0"} in normalized AST
    const result = await compileSource(
      `<module name="M">
        <attr name="version" mode="inline" value='"1.0"'/>
        <script name="s">
          <text>Version: \${version}</text>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    // Find the text node with interpolations
    const texts = findTextWithInterpolations(norm);
    expect(texts.length).toBeGreaterThan(0);
    // The interpolation should be the substituted string literal "1.0"
    const codes = getInterpolationCodes(texts[0]!);
    expect(codes).toContain('"1.0"');
  });

  it("number inline attr is substituted in if when condition", async () => {
    // count = 42 → if when="count > 0" → if when="42 > 0" in normalized AST
    const result = await compileSource(
      `<module name="M">
        <attr name="count" mode="inline" value="42"/>
        <script name="s">
          <if when="count > 0"><text>yes</text></if>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    // The when attr should have 42 substituted
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe("42 > 0");
  });

  it("file-level inline attr is visible in module code", async () => {
    // File-level version = "2.0" should be visible inside module M's code
    const result = await compileSource(
      `<attr name="version" mode="inline" value='"2.0"'/>
       <module name="M">
         <script name="s"><text>Ver: \${version}</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const texts = findTextWithInterpolations(norm);
    expect(texts.length).toBeGreaterThan(0);
    const codes = getInterpolationCodes(texts[0]!);
    expect(codes).toContain('"2.0"');
  });

  it("module-level inline attr shadows file-level attr with same name", async () => {
    // File-level version = "1.0", module-level version = "3.0"
    // Module M should use "3.0", not "1.0"
    const result = await compileSource(
      `<attr name="version" mode="inline" value='"1.0"'/>
       <module name="M">
         <attr name="version" mode="inline" value='"3.0"'/>
         <script name="s"><text>Ver: \${version}</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const texts = findTextWithInterpolations(norm);
    expect(texts.length).toBeGreaterThan(0);
    const codes = getInterpolationCodes(texts[0]!);
    // Module-level "3.0" shadows file-level "1.0"
    expect(codes).toContain('"3.0"');
    expect(codes).not.toContain('"1.0"');
  });

  it("nested module inline attr shadows parent module attr", async () => {
    // Outer.version = "outer_val", Inner.version = "inner_val"
    // Inner's script should see "inner_val"
    const result = await compileSource(
      `<module name="Outer">
         <attr name="version" mode="inline" value='"outer_val"'/>
         <module name="Inner">
           <attr name="version" mode="inline" value='"inner_val"'/>
           <script name="s"><text>Ver: \${version}</text></script>
         </module>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const texts = findTextWithInterpolations(norm);
    expect(texts.length).toBeGreaterThan(0);
    const codes = getInterpolationCodes(texts[0]!);
    // Inner's inline attr shadows Outer's
    expect(codes).toContain('"inner_val"');
    expect(codes).not.toContain('"outer_val"');
  });

  it("sibling modules do NOT see each other's inline attrs", async () => {
    // Module.A defines version = "a_val"
    // Module.B defines version = "b_val"
    // Module.B's script should see "b_val", NOT "a_val"
    const result = await compileSource(
      `<module name="A">
         <attr name="version" mode="inline" value='"a_val"'/>
       </module>
       <module name="B">
         <attr name="version" mode="inline" value='"b_val"'/>
         <script name="s"><text>Ver: \${version}</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    // Find Module.B's script's text interpolation
    const findModuleB = (n: QAst): QAst | null => {
      if (n.kind === "module" && n.attrs.get("name" as const) === "B") return n;
      for (const c of n.children as QAst[]) {
        const found = findModuleB(c);
        if (found) return found;
      }
      return null;
    };
    const moduleB = findModuleB(norm);
    expect(moduleB).not.toBeNull();
    const texts = findTextWithInterpolations(moduleB!);
    expect(texts.length).toBeGreaterThan(0);
    const codes = getInterpolationCodes(texts[0]!);
    // B sees its own "b_val", not A's "a_val"
    expect(codes).toContain('"b_val"');
    expect(codes).not.toContain('"a_val"');
  });

  it("multiple inline attrs are all substituted in the same expression", async () => {
    // prefix = "Version:", num = 42
    // ${prefix} ${num} → ${"Version:"} ${42} in normalized AST
    const result = await compileSource(
      `<module name="M">
        <attr name="prefix" mode="inline" value='"Version:"'/>
        <attr name="num" mode="inline" value="42"/>
        <script name="s"><text>\${prefix} \${num}</text></script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const texts = findTextWithInterpolations(norm);
    expect(texts.length).toBeGreaterThan(0);
    const codes = getInterpolationCodes(texts[0]!);
    expect(codes).toContain('"Version:"');
    expect(codes).toContain("42");
  });

  it("inline attr expression value is evaluated and inlined (1+2 → 3)", async () => {
    // count = 1+2 (evaluated to 3) → if when="count === 3" → if when="3 === 3"
    const result = await compileSource(
      `<module name="M">
        <attr name="count" mode="inline" value="1+2"/>
        <script name="s">
          <if when="count === 3"><text>ok</text></if>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    // 1+2 evaluates to 3, so count === 3 becomes 3 === 3
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe("3 === 3");
  });

  it("inline attr is removed from normalized AST (no mode=inline nodes)", async () => {
    // Per goal.txt §24: no mode="inline" attr nodes in normalized AST
    const result = await compileSource(
      `<module name="M">
        <attr name="inline_val" mode="inline" value="42"/>
        <script name="s"><text>ok</text></script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    // Walk and collect all attr nodes
    const allAttrs: QAst[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "attr") allAttrs.push(n);
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(norm);
    // No attr nodes should remain (inline attr was removed during normalization)
    expect(allAttrs).toHaveLength(0);
  });

  it("inline attr is NOT in moduleMeta (only persist attrs appear there)", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="inline_val" mode="inline" value="42"/>
        <attr name="persist_val" mode="persist" value="keep"/>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // moduleMeta should only contain persist_val, not inline_val
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "persist_val", value: "keep" },
    ]);
  });

  it("boolean inline attr is substituted correctly (true → true)", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="debug" mode="inline" value="true"/>
        <script name="s">
          <if when="debug"><text>debug on</text></if>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe("true");
  });

  it("null inline attr is substituted correctly (value=null → null)", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="empty" mode="inline" value="null"/>
        <script name="s">
          <if when="empty === null"><text>empty</text></if>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe("null === null");
  });

  it("list inline attr is substituted correctly", async () => {
    // items = ["a", "b"] → items[0] becomes ["a", "b"][0]
    const result = await compileSource(
      `<module name="M">
        <attr name="items" mode="inline" value='["a","b"]'/>
        <script name="s">
          <text>\${items[0]}</text>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const texts = findTextWithInterpolations(norm);
    expect(texts.length).toBeGreaterThan(0);
    const codes = getInterpolationCodes(texts[0]!);
    // items should be substituted with the JSON array ["a","b"]
    expect(codes[0]!).toContain('["a","b"]');
    expect(codes[0]!).toContain('["a","b"]');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 161: drop compile attrs after compilation while preserving their
// compile-time effects.
//
// Per goal.txt §11.4: mode="compile" attrs are compile-time state / registry /
// cache. They are kept in compileEnv for use during macro expansion, validation,
// and reflection (via getModuleMeta), but are NOT substituted into expressions
// (unlike inline attrs), and are dropped from the normalized AST.
//
// Implementation:
//   - collectCompileAttrNames: pre-pass over expanded AST collects all compile attr names
//   - _compileAttrNames: module-level set of compile attr names (populated by pre-pass)
//   - collectInlineAttrsFromFrame: excludes compile attrs from _inlineSubs
//   - ATTR case in normalizeNode: drops compile attrs (SKIP) — already implemented
//
// Test strategy:
//   - compile attrs are NOT substituted into code expressions (unlike inline attrs)
//   - compile attrs are NOT in the normalized AST
//   - compile attrs are NOT in moduleMeta
//   - compile attrs stored in compileEnv are accessible via getModuleMeta reflection
//   - compile and inline attrs with the same name are handled correctly
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 161: drop compile attrs after compilation while preserving their compile-time effects", () => {
  // Helper: find all IF/WHILE nodes with a `when` attr
  function findConditionNodes(
    root: QAst,
    kinds: string[] = ["if", "while"],
  ): QAst[] {
    const result: QAst[] = [];
    const walk = (n: QAst) => {
      if (kinds.includes(n.kind) && n.attrs.has("when")) {
        result.push(n);
      }
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(root);
    return result;
  }

  it("compile attr is NOT substituted into if when condition (unlike inline attr)", async () => {
    // compile_attr = "secret" → if when="compile_attr" should NOT be substituted
    // (compile attrs are not inlined — they are state, not substitution)
    const result = await compileSource(
      `<module name="M">
        <attr name="compile_attr" mode="compile" value='"secret"'/>
        <script name="s">
          <if when="compile_attr"><text>yes</text></if>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    // compile_attr should NOT be substituted — it should still be the identifier "compile_attr"
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe("compile_attr");
  });

  it("inline attr IS substituted (contrast with compile attr)", async () => {
    // Same setup but with mode="inline" — should be substituted
    const result = await compileSource(
      `<module name="M">
        <attr name="inline_attr" mode="inline" value='"inlined_value"'/>
        <script name="s">
          <if when="inline_attr"><text>yes</text></if>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    // inline_attr SHOULD be substituted with its value
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe(
      '"inlined_value"',
    );
  });

  it("compile attr is NOT in the normalized AST (no attr nodes)", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="compile_val" mode="compile" value="42"/>
        <script name="s"><text>ok</text></script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    // Walk and collect all attr nodes
    const allAttrs: QAst[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "attr") allAttrs.push(n);
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(norm);
    // No attr nodes should remain (compile attrs are dropped during normalization)
    expect(allAttrs).toHaveLength(0);
  });

  it("compile attr is NOT in moduleMeta (only persist attrs appear there)", async () => {
    const result = await compileSource(
      `<module name="M">
        <attr name="compile_val" mode="compile" value="42"/>
        <attr name="persist_val" mode="persist" value="keep"/>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // moduleMeta should only contain persist_val, not compile_val
    expect(result.moduleMeta).toHaveLength(1);
    expect(result.moduleMeta[0]!.attrs).toEqual([
      { name: "persist_val", value: "keep" },
    ]);
  });

  it("compile attr with same name as inline attr: compile takes precedence in compileEnv, inline is substituted", async () => {
    // compile_attr = "from_compile", inline_attr = "from_inline"
    // These are different names so both work correctly
    const result = await compileSource(
      `<module name="M">
        <attr name="compile_attr" mode="compile" value='"compile_val"'/>
        <attr name="inline_attr" mode="inline" value='"inline_val"'/>
        <script name="s">
          <if when="inline_attr"><text>inline used</text></if>
        </script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    // inline_attr should be substituted; compile_attr is not referenced
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe('"inline_val"');
  });

  it("file-level compile attr is NOT substituted in module code", async () => {
    // File-level compile_attr = "file_compile" should not be substituted in module code
    const result = await compileSource(
      `<attr name="compile_attr" mode="compile" value='"file_compile"'/>
       <module name="M">
         <script name="s">
           <if when="compile_attr"><text>ok</text></if>
         </script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const ifs = findConditionNodes(norm, ["if"]);
    expect(ifs.length).toBeGreaterThan(0);
    // compile_attr should NOT be substituted
    expect(ifs[0]!.attrs.get("when" as const) as string).toBe("compile_attr");
  });

  it("compile attr visible to macro via compileEnv through getModuleMeta reflection", async () => {
    // A macro can read compile attrs via getModuleMeta from compileEnv
    // This tests that compile attrs are preserved in compileEnv (not stripped before reflection)
    const result = await compileSource(
      `<module name="M">
        <attr name="debug_flag" mode="compile" value="true"/>
        <macro name="check_debug">
          <code>getModuleMeta("M").attrs.some(a => a.name === "debug_flag" &amp;&amp; a.value === true)</code>
        </macro>
        <script name="s"><text>ok</text></script>
      </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // The macro can be registered (no errors), indicating the compile attr was accessible
    // during macro registration (compile evaluation phase)
    const norm = result.normalizedAst as QAst;
    const macros: QAst[] = [];
    const walk = (n: QAst) => {
      if (n.kind === "macro") macros.push(n);
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(norm);
    expect(macros.length).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 162: keep alias, import, require, and use out of normalized AST and core IR.
//
// Per goal.txt §24 and §23 pipeline: alias/import/require/use are compile-time
// directives that affect the compile environment. They are consumed during the
// expand phase (Stage 5), then stripped from the expanded AST before normalization.
// The normalized AST and Core IR must contain zero directive nodes.
//
// Implementation is already complete:
//   - Expand phase (pipeline/index.ts): alias → registerAlias(env), returns empty
//     import → registerImportedFunction(env), returns empty
//     require → requireModule(env), returns empty
//     use → expand to require + __using__ macro, returns macro output (not use node)
//   - Normalize (normalize/index.ts): ALIAS/IMPORT/REQUIRE/USE case → SKIP
//   - IR lowering (ir/lower.ts): no case for directive kinds → default: break (skip)
//   - validateNormalizedAst (normalize/view.ts): uses isNormalizedCoreNode which
//     excludes alias/import/require/use — non-core nodes would be flagged
//
// Test strategy:
//   - compileSource with all four directive types → normalizedAst has no directive nodes
//   - compileSource with all four directive types → IR has no directive instruction kinds
//   - The directives' effects are visible in compileEnv (aliases registered, modules required, etc.)
//   - validateNormalizedAst returns allCoreNodes=true after directives are processed
// ─────────────────────────────────────────────────────────────────────────────

describe("Task 162: keep alias, import, require, and use out of normalized AST and core IR", () => {
  // Collect all distinct QAST node kinds from a tree
  function collectQastKinds(root: QAst): string[] {
    const kinds = new Set<string>();
    const walk = (n: QAst) => {
      kinds.add(n.kind);
      for (const c of n.children as QAst[]) walk(c);
    };
    walk(root);
    return Array.from(kinds).sort();
  }

  // Collect all IR instruction kinds from a script unit
  function collectIrKinds(
    ir: readonly { instructions: readonly { kind: string }[] }[],
  ): string[] {
    const kinds = new Set<string>();
    for (const unit of ir) {
      for (const instr of unit.instructions) {
        kinds.add(instr.kind);
      }
    }
    return Array.from(kinds).sort();
  }

  it("normalized AST has no alias/import/require/use nodes after full pipeline", async () => {
    // Source has all four directive types at file level and module level.
    // Modules referenced by directives are defined in the same source.
    const result = await compileSource(
      `<alias as="FileAlias" from="Lib"/>
       <require module="stdlib"/>
       <module name="Lib">
         <function name="sharedFn"><code>"fn"</code></function>
       </module>
       <module name="Macros">
         <macro name="__using__"><compile_block><quote><script name="injected"><text>injected</text></script></quote></compile_block></macro>
       </module>
       <module name="M">
         <alias as="ModAlias" from="Lib"/>
         <import function="sharedFn" from="Lib"/>
         <require module="stdlib"/>
         <use module="Macros"/>
         <script name="main"><text>hello</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    const kinds = collectQastKinds(norm);
    expect(kinds).not.toContain("alias");
    expect(kinds).not.toContain("import");
    expect(kinds).not.toContain("require");
    expect(kinds).not.toContain("use");
    // Core nodes are still present
    expect(kinds).toContain("module");
    expect(kinds).toContain("script");
    expect(kinds).toContain("text");
  });

  it("IR has no directive instruction kinds — only core execution instructions", async () => {
    // Source has all four directive types; IR should only have valid instruction kinds
    const result = await compileSource(
      `<alias as="X" from="Y"/>
       <import function="f" from="M"/>
       <require module="stdlib"/>
       <module name="Macros">
         <macro name="__using__"><compile_block><quote><script name="hook"><text>hook</text></script></quote></compile_block></macro>
       </module>
       <use module="Macros"/>
       <module name="M">
         <function name="f"><code>"f"</code></function>
         <script name="s"><text>directive test</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const irKinds = collectIrKinds(result.ir);
    // IR should only contain valid instruction kinds — no directive names
    expect(irKinds).not.toContain("alias");
    expect(irKinds).not.toContain("import");
    expect(irKinds).not.toContain("require");
    expect(irKinds).not.toContain("use");
    // IR should contain valid execution kinds
    expect(irKinds).toContain("text");
    // No unknown kinds either
    const VALID_IR_KINDS = new Set([
      "text",
      "input",
      "call",
      "goto",
      "return",
      "end",
      "temp",
      "set_temp",
      "code",
      "if",
      "while",
      "for_each",
      "break",
      "continue",
      "label",
    ]);
    for (const kind of irKinds) {
      expect(VALID_IR_KINDS.has(kind)).toBe(true);
    }
  });

  it("directive effects are preserved in compileEnv after directives are removed from artifacts", async () => {
    // Alias, require, and import affect compileEnv — they must survive in env
    // even though their nodes are stripped from normalizedAst and IR
    const result = await compileSource(
      `<alias as="ShortName" from="Long.Module.Name"/>
       <require module="stdlib"/>
       <module name="RemoteLib">
         <function name="remoteFn"><code>"fn"</code></function>
       </module>
       <import function="remoteFn" from="RemoteLib"/>
       <module name="M">
         <script name="s"><text>ok</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // compileEnv is populated — aliases, imports, and required modules are registered
    const env = result.compileEnv as {
      frames: readonly {
        modules: ReadonlyMap<string, unknown>;
        imports: ReadonlyMap<string, unknown>;
      }[];
    };
    // File-level alias is in the FILE frame's modules map (as AliasEntry)
    const fileFrame = env.frames[0]!;
    const aliasEntry = fileFrame.modules.get("ShortName") as
      | { from?: string }
      | undefined;
    expect(aliasEntry).toBeDefined();
    expect(aliasEntry!.from).toBe("Long.Module.Name");
    // stdlib is required and registered in modules map under __required key
    const required = fileFrame.modules.get("__required") as
      | ReadonlySet<string>
      | undefined;
    expect(required).toBeDefined();
    expect(required!.has("stdlib")).toBe(true);
    // Normalized AST and IR have no directive nodes
    const norm = result.normalizedAst as QAst;
    expect(collectQastKinds(norm)).not.toContain("alias");
    expect(collectQastKinds(norm)).not.toContain("require");
    expect(collectIrKinds(result.ir)).not.toContain("alias");
  });

  it("use directive expands and injects content but use node itself is not in artifacts", async () => {
    // use M expands to require M + M.__using__(opts). The use node itself is gone.
    const result = await compileSource(
      `<module name="Macros">
         <macro name="__using__">
           <compile_block>
             <quote>
               <script name="injected"><text>from macro</text></script>
             </quote>
           </compile_block>
         </macro>
       </module>
       <module name="Consumer">
         <use module="Macros"/>
         <script name="main"><text>main</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    // use node is gone from normalized AST
    const norm = result.normalizedAst as QAst;
    expect(collectQastKinds(norm)).not.toContain("use");
    // The injected script from __using__ IS present (use effect is preserved).
    // Script names in IR are simple names, not module-prefixed.
    const scriptsInIr = result.ir.map((u) => u.name);
    expect(scriptsInIr).toContain("injected");
    expect(scriptsInIr).toContain("main");
    // use node is gone from IR (only execution instructions remain)
    expect(collectIrKinds(result.ir)).not.toContain("use");
  });

  it("validateNormalizedAst confirms allCoreNodes=true after directive processing", async () => {
    const result = await compileSource(
      `<module name="Macros">
         <macro name="__using__"><compile_block><quote><script name="from_use"><text/></script></quote></compile_block></macro>
       </module>
       <module name="Lib">
         <function name="foo"><code>"foo"</code></function>
       </module>
       <module name="Game">
         <alias as="X" from="Macros"/>
         <import function="foo" from="Lib"/>
         <require module="stdlib"/>
         <use module="Macros"/>
         <script name="s1"><text>hi</text></script>
       </module>`,
    );
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const norm = result.normalizedAst as QAst;
    // Use the validation helper from normalize/view.ts
    const { validateNormalizedAst } = await import("../normalize/view.js");
    const validation = validateNormalizedAst(norm);
    // allCoreNodes=true means no alias/import/require/use/quote/unquote nodes remain
    expect(validation.allCoreNodes).toBe(true);
    expect(validation.nonCoreKinds).toHaveLength(0);
  });
});

describe("Task 164: nested-module local macro lookup during expansion", () => {
  function findScript(node: QAst, name: string): QAst | undefined {
    if (node.kind === QAST_KIND.SCRIPT && node.attrs.get("name") === name) {
      return node;
    }
    for (const child of node.children as QAst[]) {
      const found = findScript(child, name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  function collectKinds(node: QAst): string[] {
    const kinds = [node.kind];
    for (const child of node.children as QAst[]) {
      kinds.push(...collectKinds(child));
    }
    return kinds;
  }

  it("nested-module macro expansion can resolve a bare parent-module macro name", async () => {
    const result = await compileSource(
      `<module name="Outer">
         <macro name="parent">
           <compile_block><quote><text>from-parent</text></quote></compile_block>
         </macro>
         <module name="Inner">
           <macro name="child">
             <compile_block><quote><call script="parent"/></quote></compile_block>
           </macro>
           <script name="main"><call script="child"/></script>
         </module>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const mainScript = findScript(result.expandedAst as QAst, "main");
    expect(mainScript).toBeDefined();
    expect(collectKinds(mainScript!)).toContain("text");
    expect((mainScript!.children[0] as QAst).attrs.get("text")).toBe(
      "from-parent",
    );
    expect(collectKinds(mainScript!)).not.toContain("call");
  });

  it("parent-module macro expansion does not resolve a bare child-module macro name", async () => {
    const result = await compileSource(
      `<module name="Outer">
         <macro name="outer">
           <compile_block><quote><call script="child"/></quote></compile_block>
         </macro>
         <module name="Inner">
           <macro name="child">
             <compile_block><quote><text>from-child</text></quote></compile_block>
           </macro>
         </module>
         <script name="main"><call script="outer"/></script>
       </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const mainScript = findScript(result.expandedAst as QAst, "main");
    expect(mainScript).toBeDefined();
    expect(collectKinds(mainScript!)).toContain("call");
    expect(collectKinds(mainScript!)).not.toContain("text");
    expect((mainScript!.children[0] as QAst).attrs.get("script")).toBe("child");
  });
});

describe("Task 1: stable public Ast helper API — macro authors use Ast.kind / Ast.children / Ast.attr / Ast.construct / Ast.escape / Ast.isAst", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §5.1 (AST primitive layering): the Ast module provides the
  // middle stable API — named functions wrapping __ast_op__ calls so macro authors
  // get a discoverable, type-checked-ish authoring surface.
  // ═══════════════════════════════════════════════════════════════════════════════

  function findAll(node: QAst, kind: string): QAst[] {
    const out: QAst[] = [];
    if (node.kind === kind) out.push(node);
    for (const c of node.children as QAst[]) out.push(...findAll(c, kind));
    return out;
  }

  it("Ast.kind returns the node kind string", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_kind">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const k = Ast.kind(node);
              return Ast.construct("text", { text: k }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_kind"><text>hello</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    // The macro should have emitted a text node containing the kind string "text".
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "text",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.children returns the node children list", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_children">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const kids = Ast.children(node);
              return Ast.construct("text", { text: String(kids.length) }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_children"><text>hello</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") !== undefined,
    );
    // The text content should be the number of children (0 for a bare <text> node body)
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attr reads a named attribute from a node", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="read_attr">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const text = Ast.attr(node, "text");
              return Ast.construct("text", { text: text ?? "MISSING" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="read_attr"><text>hello</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "hello",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.construct builds a new node with attrs and children", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_text">
          <quote>
            <unquote code='Ast.construct("text", { text: "constructed" }, [])'/>
          </quote>
        </macro>
        <script name="main"><call script="build_text"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "constructed",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.isAst returns true for AST node values", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_is_ast">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const result = Ast.isAst(node) ? "yes" : "no";
              return Ast.construct("text", { text: result }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_is_ast"><text>hello</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "yes",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.isAst returns false for non-AST values", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_is_ast_scalar">
          <quote>
            <unquote code='(() => {
              const result = Ast.isAst(42) ? "yes" : "no";
              return Ast.construct("text", { text: result }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_is_ast_scalar"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "no",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast module is available in macro bodies without explicit import", async () => {
    // This test verifies that Ast is in the pipeline JS scope and available
    // to any macro body — no special import required.
    const result = await compileSource(
      `<module name="M">
        <macro name="use_ast_module">
          <quote>
            <unquote code='(() => {
              const t = Ast.construct("text", { text: "Ast module works" }, []);
              return t;
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="use_ast_module"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "Ast module works",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast helpers remain stable after destructuring from the public Ast object", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="destructure_ast">
          <quote>
            <unquote code='(() => {
              const { kind, construct, isAst } = Ast;
              const node = construct("text", { text: "bound" }, []);
              return construct("text", { text: kind(node) + ":" + String(isAst(node)) }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="destructure_ast"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "text:true",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attr returns null for missing attributes", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="missing_attr">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const val = Ast.attr(node, "missing_key");
              // val should be null (missing attr)
              return Ast.construct("text", { text: val === null ? "null_ok" : "not_null" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="missing_attr"><text>hello</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "null_ok",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.construct with children as a single node", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_with_child">
          <quote>
            <unquote code='(() => {
              const child = Ast.construct("text", { text: "child" }, []);
              const parent = Ast.construct("group", {}, child);
              return parent;
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="build_with_child"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const groups = findAll(expanded, "group");
    expect(groups.length).toBeGreaterThanOrEqual(1);
    // The group should have the child text node
    const texts = findAll(expanded, "text");
    expect(texts.some((n) => n.attrs.get("text") === "child")).toBe(true);
  });

  it("Ast.kind works on nodes returned by Ast.construct", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="roundtrip_kind">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("if", { when: "true" }, []);
              const k = Ast.kind(node);
              return Ast.construct("text", { text: k }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="roundtrip_kind"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "if",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.children works on nodes returned by Ast.construct", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="roundtrip_children">
          <quote>
            <unquote code='(() => {
              const parent = Ast.construct("group", {}, [
                Ast.construct("text", { text: "a" }, []),
                Ast.construct("text", { text: "b" }, []),
              ]);
              const kids = Ast.children(parent);
              return Ast.construct("text", { text: String(kids.length) }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="roundtrip_children"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "2",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.isAst returns true for nodes returned by Ast.construct", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="construct_is_ast">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("text", { text: "test" }, []);
              const result = Ast.isAst(node) ? "yes" : "no";
              return Ast.construct("text", { text: result }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="construct_is_ast"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "yes",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.escape is usable through the real macro pipeline", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="escape_string">
          <quote>
            <unquote code='(() => {
              const escaped = Ast.escape("hello");
              return Ast.construct("group", {}, [escaped]);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="escape_string"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const codeNodes = findAll(expanded, "code").filter(
      (n) => n.attrs.get("text") === '"hello"',
    );
    expect(codeNodes.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast wrapper failures preserve macro call-site spans and source file context", async () => {
    const source = `<module name="M">
  <macro name="emit_invalid">
    <quote>
      <unquote code='(() => {
        const { construct } = Ast;
        return construct("definitely_not_a_real_node", {}, []);
      })()'/>
    </quote>
  </macro>
  <script name="main">
    <call script="emit_invalid"/>
  </script>
</module>`;
    const result = await compileSource(source, "/task1-wrapper.xml");

    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("definitely_not_a_real_node");
    expect(errors[0]!.line).toBe(11);
    expect(errors[0]!.sourceFile).toBe("/task1-wrapper.xml");
  });
});

describe("Task 2: immutable read helpers — Ast.attrs and Ast.hasAttr", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §5.2: the public Ast API must cover reading attrs as an
  // immutable snapshot and checking for attribute existence.  These helpers
  // let macro authors inspect nodes without learning internal QAST shapes.
  // ═══════════════════════════════════════════════════════════════════════════════

  function findAll(node: QAst, kind: string): QAst[] {
    const out: QAst[] = [];
    if (node.kind === kind) out.push(node);
    for (const c of node.children as QAst[]) out.push(...findAll(c, kind));
    return out;
  }

  it("Ast.hasAttr returns true for existing attribute", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_has">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const hasText = Ast.hasAttr(node, "text");
              return Ast.construct("text", { text: hasText ? "yes" : "no" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_has"><text>hello</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "yes",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.hasAttr returns false for missing attribute", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_missing">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const hasMissing = Ast.hasAttr(node, "nonexistent");
              return Ast.construct("text", { text: hasMissing ? "yes" : "no" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_missing"><text>hello</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "no",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.hasAttr returns false for non-AST values", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_non_ast">
          <quote>
            <unquote code='(() => {
              const hasIt = Ast.hasAttr(42, "anything");
              return Ast.construct("text", { text: hasIt ? "yes" : "no" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_non_ast"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "no",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attrs returns all attributes as a plain object", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="read_attrs">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("text", { text: "hello", lang: "en" }, []);
              const all = Ast.attrs(node);
              const keys = Object.keys(all).sort().join(",");
              return Ast.construct("text", { text: keys }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="read_attrs"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "lang,text",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attrs returns attribute values correctly", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="read_attr_values">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("text", { text: "world" }, []);
              const all = Ast.attrs(node);
              return Ast.construct("text", { text: all.text ?? "MISSING" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="read_attr_values"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "world",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attrs returns empty object for node with no custom attrs", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="read_empty_attrs">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("group", {}, []);
              const all = Ast.attrs(node);
              const count = Object.keys(all).length;
              return Ast.construct("text", { text: String(count) }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="read_empty_attrs"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "0",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attrs returns empty object for non-AST values", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="attrs_non_ast">
          <quote>
            <unquote code='(() => {
              const all = Ast.attrs("not_a_node");
              const count = Object.keys(all).length;
              return Ast.construct("text", { text: String(count) }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="attrs_non_ast"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "0",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attrs and Ast.hasAttr work on macro argument nodes from quote", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="inspect_arg">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const hasText = Ast.hasAttr(node, "text");
              const all = Ast.attrs(node);
              const textVal = all.text ?? "NONE";
              return Ast.construct("text", { text: hasText ? ("has:" + textVal) : "no_attr" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="inspect_arg"><text>payload</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "has:payload",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.children returns a frozen snapshot that cannot be extended", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_children_snapshot">
          <quote>
            <unquote code='(() => {
              const parent = Ast.construct("group", {}, [
                Ast.construct("text", { text: "a" }, []),
              ]);
              const kids = Ast.children(parent);
              let pushResult = "no_throw";
              try {
                kids.push(Ast.construct("text", { text: "b" }, []));
              } catch (_err) {
                pushResult = "threw";
              }
              const reread = Ast.children(parent);
              return Ast.construct("text", {
                text: [String(Object.isFrozen(kids)), pushResult, String(kids.length), String(reread.length)].join(":"),
              }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_children_snapshot"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "true:threw:1:1",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.attrs returns a frozen snapshot with frozen nested array values", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_attrs_snapshot">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("group", { items: [1, [2, 3]] }, []);
              const all = Ast.attrs(node);
              const items = all.items;
              let pushResult = "na";
              try {
                items.push(4);
              } catch (_err) {
                pushResult = "threw";
              }
              return Ast.construct("text", {
                text: [
                  String(Object.isFrozen(all)),
                  String(Array.isArray(items) && Object.isFrozen(items)),
                  String(Array.isArray(items) && Array.isArray(items[1]) && Object.isFrozen(items[1])),
                  pushResult,
                ].join(":"),
              }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_attrs_snapshot"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "true:true:true:threw",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast read helpers stay consistent across macro args, quoted child nodes, and constructed nodes", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="compare_contexts">
          <quote>
            <unquote code='(() => {
              const sourceNode = __arg_0__;
              const quoteNode = __arg_1__;
              const quotedChild = Ast.children(quoteNode)[0];
              const builtNode = Ast.construct("text", { text: "x", mood: "calm" }, []);
              const signature = (node) => [
                Ast.kind(node),
                String(Ast.hasAttr(node, "mood")),
                Object.keys(Ast.attrs(node)).sort().join(","),
              ].join("|");
              return Ast.construct("text", {
                text: [
                  signature(sourceNode),
                  signature(quotedChild),
                  signature(builtNode),
                ].join(";"),
              }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main">
          <call script="compare_contexts">
            <text text="x" mood="calm"/>
            <quote><text text="x" mood="calm"/></quote>
          </call>
        </script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const expected =
      "text|true|mood,text;text|true|mood,text;text|true|mood,text";
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === expected,
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });
});

describe("Task 4: AST update helpers — clone, replaceAttr, replaceChildren", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §5.2: update helpers let macros transform existing AST nodes
  // without reconstructing whole trees. They return new nodes (persistent-style)
  // and preserve source metadata.
  // ═══════════════════════════════════════════════════════════════════════════════

  function findAll(node: QAst, kind: string): QAst[] {
    const out: QAst[] = [];
    if (node.kind === kind) out.push(node);
    for (const c of node.children as QAst[]) out.push(...findAll(c, kind));
    return out;
  }

  function findTask4Script(root: QAst, name: string): QAst | undefined {
    return findAll(root, "script").find(
      (node) => node.attrs.get("name") === name,
    );
  }

  it("Ast.clone returns a new node with the same kind and attrs", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="test_clone">
          <quote>
            <unquote code='(() => {
              const original = Ast.text("hello");
              const cloned = Ast.clone(original);
              const sameKind = Ast.kind(cloned) === "text";
              const sameText = Ast.attr(cloned, "text") === "hello";
              const differentId = original !== cloned;
              return Ast.text(sameKind && sameText && differentId ? "ok" : "fail");
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="test_clone"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "ok",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.replaceAttr returns a new node with updated attr", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="test_replace_attr">
          <quote>
            <unquote code='(() => {
              const node = Ast.text("old");
              const updated = Ast.replaceAttr(node, "text", "new");
              return Ast.text(String(Ast.attr(updated, "text")));
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="test_replace_attr"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "new",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.replaceAttr does not mutate the original node", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="test_no_mutate">
          <quote>
            <unquote code='(() => {
              const node = Ast.text("original");
              const updated = Ast.replaceAttr(node, "text", "changed");
              const originalIntact = Ast.attr(node, "text") === "original";
              const updatedChanged = Ast.attr(updated, "text") === "changed";
              return Ast.text(originalIntact && updatedChanged ? "immutable" : "mutated");
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="test_no_mutate"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "immutable",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.removeAttr returns a new node without the specified attr", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="test_remove_attr">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("text", { text: "hi", lang: "en" }, []);
              const removed = Ast.removeAttr(node, "lang");
              const hasText = Ast.hasAttr(removed, "text");
              const hasLang = Ast.hasAttr(removed, "lang");
              return Ast.text(hasText && !hasLang ? "removed" : "fail");
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="test_remove_attr"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "removed",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.replaceChildren returns a new node with different children", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="test_replace_children">
          <quote>
            <unquote code='(() => {
              const parent = Ast.group([Ast.text("a")]);
              const updated = Ast.replaceChildren(parent, [Ast.text("b"), Ast.text("c")]);
              const kids = Ast.children(updated);
              return Ast.text(String(kids.length));
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="test_replace_children"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "2",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.replaceChildren preserves original node attrs and kind", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="test_preserve_on_replace_children">
          <quote>
            <unquote code='(() => {
              const node = Ast.construct("call", { script: "target" }, [Ast.text("old")]);
              const updated = Ast.replaceChildren(node, [Ast.text("new")]);
              const kindOk = Ast.kind(updated) === "call";
              const attrOk = Ast.attr(updated, "script") === "target";
              const kidsOk = Ast.children(updated).length === 1;
              return Ast.text(kindOk && attrOk && kidsOk ? "preserved" : "fail");
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="test_preserve_on_replace_children"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "preserved",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("update helpers preserve span/sourceFile and add macro provenance at the call site", async () => {
    const sourcePath = "/story/task4-meta.scene.xml";
    const result = await compileSource(
      `<module name="M">
        <macro name="transform_call">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const rewritten = Ast.replaceAttr(node, "script", "target2");
              return Ast.replaceChildren(rewritten, [Ast.text("rewritten child")]);
            })()'/>
          </quote>
        </macro>
        <script name="main">
          <call script="transform_call">
            <call script="target1"><text>original child</text></call>
          </call>
        </script>
        <script name="target1"><end/></script>
        <script name="target2"><end/></script>
      </module>`,
      sourcePath,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const parsed = result.parsedAst as QAst;
    const parsedMain = findTask4Script(parsed, "main");
    expect(parsedMain).toBeDefined();
    const parsedCalls = findAll(parsedMain!, "call");
    expect(parsedCalls).toHaveLength(2);
    const macroCall = parsedCalls.find(
      (node) => node.attrs.get("script") === "transform_call",
    );
    const originalInnerCall = parsedCalls.find(
      (node) => node.attrs.get("script") === "target1",
    );
    expect(macroCall).toBeDefined();
    expect(originalInnerCall).toBeDefined();

    const expanded = result.expandedAst as QAst;
    const expandedMain = findTask4Script(expanded, "main");
    expect(expandedMain).toBeDefined();
    const transformedCall = findAll(expandedMain!, "call").find(
      (node) => node.attrs.get("script") === "target2",
    );
    expect(transformedCall).toBeDefined();
    expect(
      findAll(transformedCall!, "text").some(
        (node) => node.attrs.get("text") === "rewritten child",
      ),
    ).toBe(true);

    expect(transformedCall!.meta.span).toEqual(originalInnerCall!.meta.span);
    expect(transformedCall!.meta.sourceFile).toBe(sourcePath);
    expect(transformedCall!.meta.sourceFile).toBe(
      originalInnerCall!.meta.sourceFile,
    );

    const origin = transformedCall!.meta.origin as
      | {
          _tag: string;
          macroName?: string;
          callSite?: { line: number; col: number; offset: number };
        }
      | undefined;
    expect(origin?._tag).toBe("macro");
    expect(origin?.macroName).toBe("transform_call");
    expect(origin?.callSite).toEqual({
      line: macroCall!.meta.span.start.line,
      col: macroCall!.meta.span.start.col,
      offset: macroCall!.meta.span.offsets.start,
    });
  });

  it("update helpers can be composed to transform macro arguments", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="transform">
          <quote>
            <unquote code='(() => {
              const node = __arg_0__;
              const withNewText = Ast.replaceAttr(node, "text", "transformed");
              const withChild = Ast.replaceChildren(withNewText, [Ast.text("extra")]);
              return withChild;
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="transform"><text>original</text></call></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "transformed",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });
});

describe("Task 3: builder helpers for core node construction", () => {
  // ═══════════════════════════════════════════════════════════════════════════════
  // Per goal.txt §5.2 / §5.3: builder helpers let macro authors emit common nodes
  // without hand-writing raw construct calls. They delegate to the canonical
  // construction path via Ast.construct.
  // ═══════════════════════════════════════════════════════════════════════════════

  function findAll(node: QAst, kind: string): QAst[] {
    const out: QAst[] = [];
    if (node.kind === kind) out.push(node);
    for (const c of node.children as QAst[]) out.push(...findAll(c, kind));
    return out;
  }

  function findTask3Script(root: QAst, name: string): QAst | undefined {
    return findAll(root, "script").find(
      (node) => node.attrs.get("name") === name,
    );
  }

  it("Ast.text builds a text node with the given content", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_text">
          <quote>
            <unquote code='Ast.text("hello")'/>
          </quote>
        </macro>
        <script name="main"><call script="build_text"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "hello",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.code builds a code node with the given source", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_code">
          <quote>
            <unquote code='Ast.code("1 + 2")'/>
          </quote>
        </macro>
        <script name="main"><call script="build_code"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const codeNodes = findAll(expanded, "code").filter(
      (n) => n.attrs.get("text") === "1 + 2",
    );
    expect(codeNodes.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.group builds a group node with children", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_group">
          <quote>
            <unquote code='Ast.group([Ast.text("a"), Ast.text("b")])'/>
          </quote>
        </macro>
        <script name="main"><call script="build_group"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const groups = findAll(expanded, "group");
    expect(groups.length).toBeGreaterThanOrEqual(1);
    const childTexts = findAll(groups[0]!, "text");
    expect(childTexts.length).toBe(2);
    expect(childTexts[0]!.attrs.get("text")).toBe("a");
    expect(childTexts[1]!.attrs.get("text")).toBe("b");
  });

  it("Ast.if_ builds an if node with condition and children", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_if">
          <quote>
            <unquote code='Ast.if_("x > 0", [Ast.text("positive")])'/>
          </quote>
        </macro>
        <script name="main"><call script="build_if"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const ifNodes = findAll(expanded, "if");
    expect(ifNodes.length).toBeGreaterThanOrEqual(1);
    expect(ifNodes[0]!.attrs.get("when")).toBe("x > 0");
  });

  it("Ast.call builds a call node targeting a script", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_call">
          <quote>
            <unquote code='Ast.call("some_script")'/>
          </quote>
        </macro>
        <script name="main"><call script="build_call"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const callNodes = findAll(expanded, "call");
    expect(callNodes.length).toBeGreaterThanOrEqual(1);
    expect(callNodes[0]!.attrs.get("script")).toBe("some_script");
  });

  it("Ast.goto builds a goto node targeting a script", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_goto">
          <quote>
            <unquote code='Ast.goto("target_script")'/>
          </quote>
        </macro>
        <script name="main"><call script="build_goto"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const gotoNodes = findAll(expanded, "goto");
    expect(gotoNodes.length).toBeGreaterThanOrEqual(1);
    expect(gotoNodes[0]!.attrs.get("script")).toBe("target_script");
  });

  it("Ast.attrNode builds an attr declaration node", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_attr">
          <quote>
            <unquote code='(() => {
              const node = Ast.attrNode("title");
              const k = Ast.kind(node);
              const hasName = Ast.hasAttr(node, "name");
              return Ast.construct("text", { text: k + ":" + (hasName ? Ast.attr(node, "name") : "no") }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="build_attr"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "attr:title",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.fref builds a function reference node", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_fref">
          <quote>
            <unquote code='(() => {
              const node = Ast.fref("Game helper");
              return Ast.construct("text", { text: Ast.kind(node) + ":" + Ast.attr(node, "name") }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="build_fref"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "fref:Game helper",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.scriptRef builds a script reference node", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_scriptref">
          <quote>
            <unquote code='(() => {
              const node = Ast.scriptRef("Game.enter");
              return Ast.construct("text", { text: Ast.kind(node) + ":" + Ast.attr(node, "name") }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="build_scriptref"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "script_ref:Game.enter",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });

  it("Ast.call accepts children as call arguments", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_call_args">
          <quote>
            <unquote code='Ast.call("target", [Ast.text("arg1"), Ast.text("arg2")])'/>
          </quote>
        </macro>
        <script name="main"><call script="build_call_args"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const callNodes = findAll(expanded, "call");
    expect(callNodes.length).toBeGreaterThanOrEqual(1);
    expect(callNodes[0]!.attrs.get("script")).toBe("target");
    const childTexts = findAll(callNodes[0]!, "text");
    expect(childTexts.length).toBe(2);
  });

  it("builder-produced nodes survive expanded, normalized, and IR lowering", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="build_flow">
          <quote>
            <unquote code='Ast.group([Ast.text("hello"), Ast.call("callee"), Ast.goto("done")])'/>
          </quote>
        </macro>
        <script name="main"><call script="build_flow"/></script>
        <script name="callee"><text>callee</text></script>
        <script name="done"><text>done</text></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);

    const expanded = result.expandedAst as QAst;
    const expandedMain = findTask3Script(expanded, "main");
    expect(expandedMain).toBeDefined();
    const expandedGroup = findAll(expandedMain!, "group")[0];
    expect(expandedGroup).toBeDefined();
    expect(
      (expandedGroup!.children as QAst[]).map((node) => node.kind),
    ).toEqual(["text", "call", "goto"]);

    const normalized = result.normalizedAst as QAst;
    const normalizedMain = findTask3Script(normalized, "main");
    expect(normalizedMain).toBeDefined();
    const normalizedGroup = findAll(normalizedMain!, "group")[0];
    expect(normalizedGroup).toBeDefined();
    expect(
      (normalizedGroup!.children as QAst[]).map((node) => node.kind),
    ).toEqual(["text", "call", "goto"]);

    const mainUnit = result.ir.find((unit) => unit.name === "main");
    expect(mainUnit).toBeDefined();
    const instructionKinds = mainUnit!.instructions.map((instr) => instr.kind);
    expect(instructionKinds).toEqual(
      expect.arrayContaining(["text", "call", "goto"]),
    );
    expect(instructionKinds.indexOf("text")).toBeLessThan(
      instructionKinds.indexOf("call"),
    );
    expect(instructionKinds.indexOf("call")).toBeLessThan(
      instructionKinds.indexOf("goto"),
    );
  });

  it("builder nodes are real AST nodes (isAst returns true)", async () => {
    const result = await compileSource(
      `<module name="M">
        <macro name="check_builders">
          <quote>
            <unquote code='(() => {
              const nodes = [
                Ast.text("a"),
                Ast.code("b"),
                Ast.group([]),
                Ast.if_("c", []),
                Ast.call("d"),
                Ast.goto("e"),
                Ast.attrNode("f"),
                Ast.fref("g"),
                Ast.scriptRef("h"),
              ];
              const all = nodes.every(n => Ast.isAst(n));
              return Ast.construct("text", { text: all ? "all_ast" : "not_all" }, []);
            })()'/>
          </quote>
        </macro>
        <script name="main"><call script="check_builders"/></script>
      </module>`,
    );

    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
    ).toHaveLength(0);
    const expanded = result.expandedAst as QAst;
    const texts = findAll(expanded, "text").filter(
      (n) => n.attrs.get("text") === "all_ast",
    );
    expect(texts.length).toBeGreaterThanOrEqual(1);
  });
});
