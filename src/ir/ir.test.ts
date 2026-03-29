/**
 * Tests for the QAST → Core IR lowering pass (src/ir/).
 *
 * Coverage:
 *   Positive:
 *     - Script with text → IrText instruction
 *     - Script with input → IrInput instruction
 *     - Script with call → IrCall instruction
 *     - Script with goto → IrGoto instruction
 *     - Script with return → IrReturn instruction
 *     - Script with end → IrEnd instruction
 *     - Script with temp → IrTemp instruction
 *     - Script with code → IrCode instruction
 *     - Script with if → IrIf + IrLabel sequence
 *     - Script with while → IrForEach + IrIf + IrLabel sequence
 *     - Script with break → IrBreak instruction
 *     - Script with continue → IrContinue instruction
 *     - Script with group → flattened (no IrGroup)
 *     - Multiple scripts → multiple ScriptUnits
 *     - ScriptUnit has name, instructions, varNames
 *   Negative:
 *     - Empty script → empty instructions
 *     - File with no scripts → empty ir
 *     - ScriptUnit.instructions is frozen
 *     - ScriptUnit.varNames is frozen
 *     - Instruction IDs are sequential
 *     - Instruction span has line/col/offset
 */

import { describe, expect, it } from "vitest";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import { normalizeQast } from "../normalize/index.js";
import { lowerToIr } from "./lower.js";
import type { ScriptUnit } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function compileIr(xml: string): readonly ScriptUnit[] {
  const cst = parseXml(xml);
  const qast = lowerFile(cst);
  const normalized = normalizeQast(qast);
  return lowerToIr(normalized);
}

function getScript(xml: string, name = "s1"): ScriptUnit {
  const units = compileIr(xml);
  const found = units.find((u) => u.name === name);
  return found ?? ({ name: "", instructions: [], varNames: [] } as ScriptUnit);
}

function kinds(units: readonly ScriptUnit[]): string[] {
  return units.flatMap((u) => u.instructions.map((i) => i.kind));
}

// ─────────────────────────────────────────────────────────────────────────────
// Positive: basic runtime nodes lower to instructions
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: basic runtime nodes", () => {
  it("text node → IrText", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>Hello</text></script></module>`,
    );
    expect(kinds([u])).toContain("text");
  });

  it("input node → IrInput", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><input bind="name" prompt="Name?"/></script></module>`,
    );
    expect(kinds([u])).toContain("input");
  });

  it("call node → IrCall", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><call script="@M.s2"/></script></module>`,
    );
    expect(kinds([u])).toContain("call");
  });

  it("goto node → IrGoto", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><goto script="@M.s2"/></script></module>`,
    );
    expect(kinds([u])).toContain("goto");
  });

  it("return node → IrReturn", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><return code="42"/></script></module>`,
    );
    expect(kinds([u])).toContain("return");
  });

  it("end node → IrEnd", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><end/></script></module>`,
    );
    expect(kinds([u])).toContain("end");
  });

  it("temp node → IrTemp", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><temp name="x"/></script></module>`,
    );
    expect(kinds([u])).toContain("temp");
  });

  it("code node → IrCode", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><code text="x = 1"/></script></module>`,
    );
    expect(kinds([u])).toContain("code");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: control flow
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: control flow", () => {
  it("if node → IrIf + exit label", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><if when="true"><text>yes</text></if></script></module>`,
    );
    expect(kinds([u])).toContain("if");
    expect(kinds([u])).toContain("label"); // exit label
  });

  it("while node → IrIf + body + exit label", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><while when="true"><text>loop</text></while></script></module>`,
    );
    expect(kinds([u])).toContain("if");
    expect(kinds([u])).toContain("goto"); // loop back
    expect(kinds([u])).toContain("text");
  });

  it("for_each node → IrForEach", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><for_each as="item" from="items"><text>hello</text></for_each></script></module>`,
    );
    expect(kinds([u])).toContain("for_each");
  });

  it("break node → IrBreak", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><while when="true"><break/></while></script></module>`,
    );
    expect(kinds([u])).toContain("break");
  });

  it("continue node → IrContinue", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><while when="true"><continue/></while></script></module>`,
    );
    expect(kinds([u])).toContain("continue");
  });

  it("group node → flattened (no IrGroup emitted)", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><group><text>hello</text></group></script></module>`,
    );
    expect(kinds([u])).not.toContain("group");
    expect(kinds([u])).toContain("text");
  });

  it("Task 174: if lowering emits a forward falseLabel that lands on the next instruction after the body", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><if when="flag"><text>yes</text></if><text>after</text></script></module>`,
    );
    expect(u.instructions.map((instr) => instr.kind)).toEqual([
      "if",
      "text",
      "label",
      "text",
    ]);
    const ifInstr = u.instructions[0] as { kind: "if"; falseLabel: number };
    const exitLabel = u.instructions[2] as { kind: "label"; id: number };
    expect(ifInstr.falseLabel).toBe(exitLabel.id);
  });

  it("Task 174: while lowering emits start label, condition, body, back-edge, and exit label in linear order", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><while when="flag"><text>loop</text></while><text>after</text></script></module>`,
    );
    expect(u.instructions.map((instr) => instr.kind)).toEqual([
      "label",
      "if",
      "text",
      "goto",
      "label",
      "text",
    ]);
    const startLabel = u.instructions[0] as { kind: "label"; id: number };
    const ifInstr = u.instructions[1] as { kind: "if"; falseLabel: number };
    const backEdge = u.instructions[3] as { kind: "goto"; script: string };
    const exitLabel = u.instructions[4] as { kind: "label"; id: number };
    expect(backEdge.script).toBe(`__ir_label_${startLabel.id}`);
    expect(ifInstr.falseLabel).toBe(exitLabel.id);
  });

  it("Task 174: for_each lowering keeps exitLabel at the first instruction after the loop body", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><for_each as="item" from="items"><text>loop</text></for_each><text>after</text></script></module>`,
    );
    expect(u.instructions.map((instr) => instr.kind)).toEqual([
      "for_each",
      "text",
      "label",
      "text",
    ]);
    const forEachInstr = u.instructions[0] as {
      kind: "for_each";
      exitLabel: number;
    };
    const exitLabel = u.instructions[2] as { kind: "label"; id: number };
    expect(forEachInstr.exitLabel).toBe(exitLabel.id);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: instruction structure
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: instruction structure", () => {
  it("IrText preserves empty literal text", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text></text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | { text: string }
      | undefined;
    expect(textInstr).toBeDefined();
    expect(textInstr?.text).toBe("");
  });

  it("IrText preserves pure-whitespace literal text without trimming", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>   </text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | { text: string }
      | undefined;
    expect(textInstr).toBeDefined();
    expect(textInstr?.text).toBe("   ");
  });

  it("IrText preserves literal text with tag string", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text tag="autosave">Welcome</text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | { text: string; tag: string | null }
      | undefined;
    expect(textInstr).toBeDefined();
    expect(textInstr?.text).toBe("Welcome");
    expect(textInstr?.tag).toBe("autosave");
  });

  it("IrText preserves literal segments in interpolation", () => {
    // Literal "Hello " is stored in a child TEXT node; the expression "name"
    // is stored in a CODE child. Both must reach the IR.
    const u = getScript(
      `<module name="M"><script name="s1"><text>Hello \${name}</text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | { text: string; interpolations: readonly string[] }
      | undefined;
    expect(textInstr).toBeDefined();
    expect(textInstr?.text).toBe("Hello ");
    expect(textInstr?.interpolations).toEqual(["name"]);
  });

  it("IrText preserves leading and trailing whitespace in interpolation segments", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>  > \${choice}  </text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | { text: string; interpolations: readonly string[] }
      | undefined;
    expect(textInstr).toBeDefined();
    // Leading literal "  > " + trailing literal "  " = "  >   "
    expect(textInstr?.text).toBe("  >   ");
    expect(textInstr?.interpolations).toEqual(["choice"]);
  });

  it("IrText preserves tag on interpolation", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text tag="choice">Select: \${n}</text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | { text: string; interpolations: readonly string[]; tag: string | null }
      | undefined;
    expect(textInstr).toBeDefined();
    expect(textInstr?.text).toBe("Select: ");
    expect(textInstr?.interpolations).toEqual(["n"]);
    expect(textInstr?.tag).toBe("choice");
  });

  it("Task 176: IrText preserves ordered literal and interpolation segments", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>Hello \${first}, \${last}!</text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | {
          segments: readonly (
            | { kind: "literal"; text: string; span: { offset: number } }
            | { kind: "interpolation"; code: string; span: { offset: number } }
          )[];
          text: string;
          interpolations: readonly string[];
        }
      | undefined;
    expect(textInstr).toBeDefined();
    expect(textInstr?.segments).toEqual([
      expect.objectContaining({ kind: "literal", text: "Hello " }),
      expect.objectContaining({ kind: "interpolation", code: "first" }),
      expect.objectContaining({ kind: "literal", text: ", " }),
      expect.objectContaining({ kind: "interpolation", code: "last" }),
      expect.objectContaining({ kind: "literal", text: "!" }),
    ]);
    expect(textInstr?.text).toBe("Hello , !");
    expect(textInstr?.interpolations).toEqual(["first", "last"]);
    const offsets = textInstr!.segments.map((segment) => segment.span.offset);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  });

  it("Task 176: pure literal text still lowers to one literal segment", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>tagged</text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | {
          segments: readonly { kind: "literal"; text: string }[];
          interpolations: readonly string[];
        }
      | undefined;
    expect(textInstr?.segments).toEqual([
      expect.objectContaining({ kind: "literal", text: "tagged" }),
    ]);
    expect(textInstr?.interpolations).toEqual([]);
  });

  it("IrInput has bind and prompt", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><input bind="name" prompt="Name?"/></script></module>`,
    );
    const inputInstr = u.instructions.find((i) => i.kind === "input") as
      | { bind: string; prompt: string }
      | undefined;
    expect(inputInstr).toBeDefined();
    expect(inputInstr?.bind).toBe("name");
    expect(inputInstr?.prompt).toBe("Name?");
  });

  it("IrInput with body: transform attr is wired through to IrInput.transform", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n.to_int()</input></script></module>`,
    );
    const inputInstr = u.instructions.find((i) => i.kind === "input") as
      | { bind: string; prompt: string; transform: string | null }
      | undefined;
    expect(inputInstr).toBeDefined();
    expect(inputInstr?.transform).toBe("n.to_int()");
  });

  it("IrInput with no body: transform is null", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><input bind="n" prompt=">"/></script></module>`,
    );
    const inputInstr = u.instructions.find((i) => i.kind === "input") as
      | { transform: string | null }
      | undefined;
    expect(inputInstr).toBeDefined();
    expect(inputInstr?.transform).toBeNull();
  });

  it("IrInput with transform attr: normalized body flows to IrInput.transform", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><input bind="n" prompt=">">n LT 10</input></script></module>`,
    );
    const inputInstr = u.instructions.find((i) => i.kind === "input") as
      | { transform: string | null }
      | undefined;
    expect(inputInstr).toBeDefined();
    // LT is normalized to < during the normalize pass
    expect(inputInstr?.transform).toBe("n < 10");
  });

  it("IrCall has script attribute", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><call script="@M.s2"/></script></module>`,
    );
    const callInstr = u.instructions.find((i) => i.kind === "call") as
      | { script: string }
      | undefined;
    expect(callInstr?.script).toBe("@M.s2");
  });

  it("IrGoto has script attribute", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><goto script="@M.end"/></script></module>`,
    );
    const gotoInstr = u.instructions.find((i) => i.kind === "goto") as
      | { script: string }
      | undefined;
    expect(gotoInstr?.script).toBe("@M.end");
  });

  it("IrReturn has code attribute", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><return code="42"/></script></module>`,
    );
    const retInstr = u.instructions.find((i) => i.kind === "return") as
      | { code: string | null }
      | undefined;
    expect(retInstr?.code).toBe("42");
  });

  it("IrCode has code text", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><code text="x = 1"/></script></module>`,
    );
    const codeInstr = u.instructions.find((i) => i.kind === "code") as
      | { code: string }
      | undefined;
    expect(codeInstr?.code).toBe("x = 1");
  });

  it("IrIf has when condition and falseLabel", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><if when="x > 0"><text>positive</text></if></script></module>`,
    );
    const ifInstr = u.instructions.find((i) => i.kind === "if") as
      | { when: string; falseLabel: number }
      | undefined;
    expect(ifInstr?.when).toBe("x > 0");
    expect(typeof ifInstr?.falseLabel).toBe("number");
  });

  it("IrForEach has as, from, and exitLabel", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><for_each as="item" from="items"><text>iterating</text></for_each></script></module>`,
    );
    const feInstr = u.instructions.find((i) => i.kind === "for_each") as
      | { as: string; from: string; exitLabel: number }
      | undefined;
    expect(feInstr?.as).toBe("item");
    expect(feInstr?.from).toBe("items");
    expect(typeof feInstr?.exitLabel).toBe("number");
  });

  it("IrBreak has label (null for unnamed)", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><while when="true"><break/></while></script></module>`,
    );
    const breakInstr = u.instructions.find((i) => i.kind === "break") as
      | { label: string | null }
      | undefined;
    expect(breakInstr?.label).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: script units
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: ScriptUnit structure", () => {
  it("ScriptUnit has name", () => {
    const units = compileIr(
      `<module name="M"><script name="my_script"><text>hello</text></script></module>`,
    );
    expect(units[0]?.name).toBe("my_script");
  });

  it("Multiple scripts produce multiple ScriptUnits", () => {
    const units = compileIr(
      `<module name="M">
        <script name="s1"><text>a</text></script>
        <script name="s2"><text>b</text></script>
      </module>`,
    );
    expect(units.length).toBe(2);
    expect(units.some((u) => u.name === "s1")).toBe(true);
    expect(units.some((u) => u.name === "s2")).toBe(true);
  });

  it("ScriptUnit.instructions is frozen", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    expect(Object.isFrozen(u.instructions)).toBe(true);
  });

  it("ScriptUnit.varNames is frozen", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    expect(Object.isFrozen(u.varNames)).toBe(true);
  });

  it("Empty script has empty instructions", () => {
    const u = getScript(
      `<module name="M"><script name="s1"></script></module>`,
    );
    expect(u.instructions.length).toBe(0);
  });

  it("File with no scripts → empty ir", () => {
    const units = compileIr(
      `<module name="M"><function name="f"><code text="1"/></function></module>`,
    );
    expect(units.length).toBe(0);
  });

  it("Instruction IDs are sequential starting at 0", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>a</text><text>b</text></script></module>`,
    );
    const ids = u.instructions.map((i) => i.id);
    const expected = ids.map((_, i) => i);
    expect(ids).toEqual(expected);
  });

  it("Instruction span has line, col, offset", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><text>hello</text></script></module>`,
    );
    const textInstr = u.instructions.find((i) => i.kind === "text") as
      | { span: { line: number; col: number; offset: number } }
      | undefined;
    expect(textInstr?.span.line).toBeGreaterThan(0);
    expect(textInstr?.span.col).toBeGreaterThanOrEqual(0);
    expect(textInstr?.span.offset).toBeGreaterThanOrEqual(0);
  });
});

describe("Task 175: emit deterministic instruction sequences for core runtime nodes", () => {
  function summarizeInstructions(unit: ScriptUnit) {
    return unit.instructions.map((instr) => {
      switch (instr.kind) {
        case "text":
          return {
            kind: instr.kind,
            text: instr.text,
            interpolations: [...instr.interpolations],
            tag: instr.tag,
          };
        case "input":
          return {
            kind: instr.kind,
            bind: instr.bind,
            prompt: instr.prompt,
            transform: instr.transform,
          };
        case "call":
        case "goto":
          return { kind: instr.kind, script: instr.script };
        case "return":
          return { kind: instr.kind, code: instr.code };
        case "end":
          return { kind: instr.kind };
        case "if":
          return {
            kind: instr.kind,
            when: instr.when,
            falseLabel: instr.falseLabel,
          };
        case "label":
          return { kind: instr.kind, id: instr.id };
        default:
          return { kind: instr.kind };
      }
    });
  }

  it("produces a stable flattened sequence for text, input, call, goto, return, end, and group", () => {
    const xml = `<module name="M">
      <script name="s1">
        <group>
          <text tag="intro">Hello</text>
          <input bind="name" prompt="Name?">name.trim()</input>
          <call script="@M.s2"/>
          <goto script="@M.s3"/>
          <return code="42"/>
          <end/>
        </group>
      </script>
    </module>`;

    const first = summarizeInstructions(getScript(xml));
    const second = summarizeInstructions(getScript(xml));

    expect(first).toEqual(second);
    expect(first).toEqual([
      { kind: "text", text: "Hello", interpolations: [], tag: "intro" },
      {
        kind: "input",
        bind: "name",
        prompt: "Name?",
        transform: "name.trim()",
      },
      { kind: "call", script: "@M.s2" },
      { kind: "goto", script: "@M.s3" },
      { kind: "return", code: "42" },
      { kind: "end" },
    ]);
  });

  it("produces a stable control-flow sequence for if and while lowering", () => {
    const xml = `<module name="M">
      <script name="s1">
        <if when="flag"><text>yes</text></if>
        <while when="keepGoing"><text>loop</text></while>
      </script>
    </module>`;

    const first = summarizeInstructions(getScript(xml));
    const second = summarizeInstructions(getScript(xml));

    expect(first).toEqual(second);
    expect(first).toEqual([
      { kind: "if", when: "flag", falseLabel: 2 },
      { kind: "text", text: "yes", interpolations: [], tag: null },
      { kind: "label", id: 2 },
      { kind: "label", id: 3 },
      { kind: "if", when: "keepGoing", falseLabel: 7 },
      { kind: "text", text: "loop", interpolations: [], tag: null },
      { kind: "goto", script: "__ir_label_3" },
      { kind: "label", id: 7 },
    ]);
  });
});

// lowerToIr: module-level var declarations are collected as ScriptUnit globals
// Per goal.txt §11.3: var is a module-level runtime global.
// var declarations appear at file/module level, not inside scripts.
// ScriptUnit.varNames must enumerate only the vars visible in that script's
// current file/module runtime-global scope.
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: var — module-scoped runtime globals", () => {
  it("module-level var appears in ScriptUnit.varNames", () => {
    const units = compileIr(
      `<module name="M">
        <var name="score"/>
        <script name="s1"><text>hello</text></script>
      </module>`,
    );
    expect(units[0]?.varNames).toContain("score");
  });

  it("multiple var declarations appear in varNames in declaration order", () => {
    const units = compileIr(
      `<module name="M">
        <var name="a"/>
        <var name="b"/>
        <var name="c"/>
        <script name="s1"><text>x</text></script>
      </module>`,
    );
    expect(units[0]?.varNames).toEqual(["a", "b", "c"]);
  });

  it("nested-module var does not appear in parent script varNames", () => {
    const units = compileIr(
      `<module name="M">
        <module name="Sub">
          <var name="inner_var"/>
        </module>
        <script name="s1"><text>x</text></script>
      </module>`,
    );
    expect(units[0]?.varNames).not.toContain("inner_var");
  });

  it("file-level var does not leak into module script varNames", () => {
    const units = compileIr(
      `<var name="file_var"/>
      <module name="M">
        <var name="global_counter"/>
        <script name="M.s1"><text>hello</text></script>
      </module>`,
    );
    expect(units[0]?.varNames).toContain("global_counter");
    expect(units[0]?.varNames).not.toContain("file_var");
  });

  it("var does NOT appear as instruction inside script body", () => {
    const units = compileIr(
      `<module name="M">
        <var name="my_var"/>
        <script name="s1"><text>hello</text></script>
      </module>`,
    );
    const instrKinds = units[0]?.instructions.map((i) => i.kind) ?? [];
    expect(instrKinds).not.toContain("var");
  });

  it("multiple scripts in the same module share that module's varNames", () => {
    const units = compileIr(
      `<module name="M">
        <var name="shared"/>
        <script name="s1"><text>a</text></script>
        <script name="s2"><text>b</text></script>
      </module>`,
    );
    expect(units.find((u) => u.name === "s1")?.varNames).toContain("shared");
    expect(units.find((u) => u.name === "s2")?.varNames).toContain("shared");
  });

  it("nested module scripts receive only their own module varNames", () => {
    const units = compileIr(
      `<module name="Outer">
        <var name="outer_var"/>
        <module name="Inner">
          <var name="inner_var"/>
          <script name="s1"><text>hello</text></script>
        </module>
      </module>`,
    );
    expect(units[0]?.varNames).toEqual(["inner_var"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: nested control flow
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: nested structures", () => {
  it("if inside while: both if and while control flow present", () => {
    const u = getScript(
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
    expect(kinds([u])).toContain("if");
    expect(kinds([u])).toContain("text");
  });

  it("multiple statements are emitted in order", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <temp name="x"/>
          <code text="x = 1"/>
          <text>hello</text>
          <return code="x"/>
        </script>
      </module>`,
    );
    const kinds_in_order = u.instructions.map((i) => i.kind);
    expect(kinds_in_order.indexOf("temp")).toBeLessThan(
      kinds_in_order.indexOf("code"),
    );
    expect(kinds_in_order.indexOf("code")).toBeLessThan(
      kinds_in_order.indexOf("text"),
    );
    expect(kinds_in_order.indexOf("text")).toBeLessThan(
      kinds_in_order.indexOf("return"),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Positive: instruction spans come from source QAST nodes
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: instruction spans", () => {
  it("every instruction has a non-zero positive line number", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <text>hello</text>
          <input bind="x" prompt="?"/>
          <return code="42"/>
        </script>
      </module>`,
    );
    for (const instr of u.instructions) {
      expect(
        instr.span.line,
        `${instr.kind} instruction should have line >= 1, got ${instr.span.line}`,
      ).toBeGreaterThanOrEqual(1);
      expect(
        instr.span.col,
        `${instr.kind} instruction should have col >= 0`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        instr.span.offset,
        `${instr.kind} instruction should have offset >= 0`,
      ).toBeGreaterThanOrEqual(0);
    }
  });

  it("text instruction span offset is within source range", () => {
    const src = `<module name="M"><script name="s1"><text>hello</text></script></module>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    const ir = lowerToIr(normalized);
    const textInstr = ir[0]?.instructions.find((i) => i.kind === "text");
    expect(textInstr).toBeDefined();
    expect(
      textInstr!.span.offset,
      "text span offset should be within source bounds",
    ).toBeLessThan(src.length);
  });

  it("if instruction span is derived from QAST node", () => {
    const src = `<module name="M"><script name="s1"><if when="x"><text>yes</text></if></script></module>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    const ir = lowerToIr(normalized);
    const ifInstr = ir[0]?.instructions.find((i) => i.kind === "if");
    expect(ifInstr).toBeDefined();
    expect(
      ifInstr!.span.line,
      "if span should have valid line",
    ).toBeGreaterThanOrEqual(1);
  });

  it("while instruction span covers the while node source location", () => {
    const src = `<module name="M"><script name="s1"><while when="true"><text>loop</text></while></script></module>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    const ir = lowerToIr(normalized);
    const whileOrIf = ir[0]?.instructions.find(
      (i) => i.kind === "if" || i.kind === "while",
    );
    expect(whileOrIf).toBeDefined();
    // The span should have a non-zero offset within the source
    expect(whileOrIf!.span.offset).toBeGreaterThan(0);
  });

  it("label instructions now carry non-zero spans (not placeholder zeros)", () => {
    const src = `<module name="M"><script name="s1"><if when="x"><text>yes</text></if></script></module>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    const ir = lowerToIr(normalized);
    const labels = ir[0]?.instructions.filter((i) => i.kind === "label");
    expect(
      labels!.length,
      "if should produce at least one label",
    ).toBeGreaterThan(0);
    for (const label of labels!) {
      expect(
        label.span.line,
        `label instruction should have non-zero line, got ${label.span.line}`,
      ).toBeGreaterThanOrEqual(1);
    }
  });

  it("break instruction span is non-zero", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><while when="true"><break/></while></script></module>`,
    );
    const breakInstr = u.instructions.find((i) => i.kind === "break");
    expect(breakInstr).toBeDefined();
    expect(breakInstr!.span.line).toBeGreaterThanOrEqual(1);
  });

  it("continue instruction span is non-zero", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><while when="true"><continue/></while></script></module>`,
    );
    const continueInstr = u.instructions.find((i) => i.kind === "continue");
    expect(continueInstr).toBeDefined();
    expect(continueInstr!.span.line).toBeGreaterThanOrEqual(1);
  });

  it("all instructions in a complex script have valid spans", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <temp name="x"/>
          <text>Welcome</text>
          <input bind="name" prompt="Name?"/>
          <call script="@M.intro"/>
        </script>
      </module>`,
    );
    for (const instr of u.instructions) {
      expect(
        instr.span.line,
        `${instr.kind} span.line should be >= 1`,
      ).toBeGreaterThanOrEqual(1);
      expect(
        instr.span.col,
        `${instr.kind} span.col should be >= 0`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        instr.span.offset,
        `${instr.kind} span.offset should be >= 0`,
      ).toBeGreaterThanOrEqual(0);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 36: Lower if, while, group, break, and continue into consistent block
// forms in both compile and runtime contexts.
//
// Per goal.txt §6.4 and §22, the IR lowering must produce consistent block
// forms for if/while/group/break/continue regardless of whether they appear in:
//   - runtime script bodies
//   - compile blocks inside script bodies
//
// The tests below verify the IR instruction sequence is correct and consistent
// across both compile and runtime contexts for these control-flow nodes.
// ─────────────────────────────────────────────────────────────────────────────

describe("lowerToIr: consistent block forms in compile blocks inside scripts", () => {
  // A <compile_block> inside a <script> can contain control-flow nodes.
  // The IR lowering must handle them identically to script-body control flow.

  it("if inside compile_block inside script lowers to IrIf + exit label", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <if when="x">
              <text>yes</text>
            </if>
          </compile_block>
        </script>
      </module>`,
    );
    expect(kinds([u])).toContain("if");
    expect(kinds([u])).toContain("label");
  });

  it("while inside compile_block inside script lowers correctly", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <while when="true">
              <text>loop</text>
            </while>
          </compile_block>
        </script>
      </module>`,
    );
    expect(kinds([u])).toContain("if"); // while uses conditional jump
    expect(kinds([u])).toContain("goto"); // while uses goto for loop-back
    expect(kinds([u])).toContain("text");
  });

  it("group inside compile_block inside script is flattened (no IrGroup emitted)", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <group>
              <text>hello</text>
              <text>world</text>
            </group>
          </compile_block>
        </script>
      </module>`,
    );
    expect(kinds([u])).not.toContain("group");
    expect(kinds([u])).toContain("text");
  });

  it("break inside while inside compile_block inside script emits IrBreak", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <while when="true">
              <break/>
            </while>
          </compile_block>
        </script>
      </module>`,
    );
    expect(kinds([u])).toContain("break");
    // while lowers to if (conditional jump) + goto (loop-back) + labels
    const hasControlFlow = kinds([u]).some((k) => k === "while" || k === "if");
    expect(hasControlFlow).toBe(true);
  });

  it("continue inside while inside compile_block inside script emits IrContinue", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <while when="true">
              <continue/>
            </while>
          </compile_block>
        </script>
      </module>`,
    );
    expect(kinds([u])).toContain("continue");
    const hasControlFlow = kinds([u]).some((k) => k === "while" || k === "if");
    expect(hasControlFlow).toBe(true);
  });

  it("nested while with inner break: both loop and break instructions present", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <while when="true">
            <while when="true">
              <break/>
            </while>
          </while>
        </script>
      </module>`,
    );
    expect(kinds([u])).toContain("break");
    const hasControlFlow = kinds([u]).some((k) => k === "while" || k === "if");
    expect(hasControlFlow).toBe(true);
  });

  it("IrIf inside compile_block has when condition and falseLabel", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <if when="x > 0"><text>positive</text></if>
          </compile_block>
        </script>
      </module>`,
    );
    const ifInstr = u.instructions.find((i) => i.kind === "if") as
      | { when: string; falseLabel: number }
      | undefined;
    expect(ifInstr?.when).toBe("x > 0");
    expect(typeof ifInstr?.falseLabel).toBe("number");
  });

  it("IrBreak inside compile_block has null label", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <while when="true"><break/></while>
          </compile_block>
        </script>
      </module>`,
    );
    const breakInstr = u.instructions.find((i) => i.kind === "break") as
      | { label: string | null }
      | undefined;
    expect(breakInstr?.label).toBeNull();
  });

  it("IrContinue inside compile_block has null label", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <while when="true"><continue/></while>
          </compile_block>
        </script>
      </module>`,
    );
    const continueInstr = u.instructions.find((i) => i.kind === "continue") as
      | { label: string | null }
      | undefined;
    expect(continueInstr?.label).toBeNull();
  });
});

describe("lowerToIr: consistent block forms — compile vs runtime context equivalence", () => {
  // Verify that the IR instruction sequence for if/while/group/break/continue
  // is the same whether it appears directly in a script or inside a compile_block.

  function kindsWithoutLabels(units: readonly ScriptUnit[]): string[] {
    return units.flatMap((u) => u.instructions.map((i) => i.kind));
  }

  it("if directly in script vs in compile_block: both produce IrIf + label", () => {
    const direct = getScript(
      `<module name="M"><script name="s1"><if when="x"><text>a</text></if></script></module>`,
    );
    const inBlock = getScript(
      `<module name="M"><script name="s1"><compile_block><if when="x"><text>a</text></if></compile_block></script></module>`,
    );
    expect(kindsWithoutLabels([direct])).toContain("if");
    expect(kindsWithoutLabels([inBlock])).toContain("if");
    expect(kindsWithoutLabels([direct])).toContain("label");
    expect(kindsWithoutLabels([inBlock])).toContain("label");
  });

  it("group in script vs in compile_block: both are flattened (no IrGroup)", () => {
    const direct = getScript(
      `<module name="M"><script name="s1"><group><text>a</text></group></script></module>`,
    );
    const inBlock = getScript(
      `<module name="M"><script name="s1"><compile_block><group><text>a</text></group></compile_block></script></module>`,
    );
    expect(kindsWithoutLabels([direct])).not.toContain("group");
    expect(kindsWithoutLabels([inBlock])).not.toContain("group");
    expect(kindsWithoutLabels([direct])).toContain("text");
    expect(kindsWithoutLabels([inBlock])).toContain("text");
  });

  it("break inside script vs inside compile_block: both emit IrBreak", () => {
    const direct = getScript(
      `<module name="M"><script name="s1"><while when="true"><break/></while></script></module>`,
    );
    const inBlock = getScript(
      `<module name="M"><script name="s1"><compile_block><while when="true"><break/></while></compile_block></script></module>`,
    );
    expect(kindsWithoutLabels([direct])).toContain("break");
    expect(kindsWithoutLabels([inBlock])).toContain("break");
  });

  it("continue inside script vs inside compile_block: both emit IrContinue", () => {
    const direct = getScript(
      `<module name="M"><script name="s1"><while when="true"><continue/></while></script></module>`,
    );
    const inBlock = getScript(
      `<module name="M"><script name="s1"><compile_block><while when="true"><continue/></while></compile_block></script></module>`,
    );
    expect(kindsWithoutLabels([direct])).toContain("continue");
    expect(kindsWithoutLabels([inBlock])).toContain("continue");
  });

  it("while in script vs in compile_block: both produce if + goto + labels", () => {
    const direct = getScript(
      `<module name="M"><script name="s1"><while when="true"><text>x</text></while></script></module>`,
    );
    const inBlock = getScript(
      `<module name="M"><script name="s1"><compile_block><while when="true"><text>x</text></while></compile_block></script></module>`,
    );
    // Both: while → conditional jump (if) + goto (loop-back) + body + exit label
    expect(kindsWithoutLabels([direct])).toContain("if");
    expect(kindsWithoutLabels([inBlock])).toContain("if");
    expect(kindsWithoutLabels([direct])).toContain("goto");
    expect(kindsWithoutLabels([inBlock])).toContain("goto");
  });
});

describe("lowerToIr: control flow instruction spans in compile block contexts", () => {
  it("IrIf instruction inside compile_block has non-zero span", () => {
    const src = `<module name="M"><script name="s1"><compile_block><if when="x"><text>yes</text></if></compile_block></script></module>`;
    const cst = parseXml(src);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast);
    const ir = lowerToIr(normalized);
    const ifInstr = ir[0]?.instructions.find((i) => i.kind === "if");
    expect(ifInstr).toBeDefined();
    expect(ifInstr!.span.line).toBeGreaterThanOrEqual(1);
    expect(ifInstr!.span.col).toBeGreaterThanOrEqual(0);
    expect(ifInstr!.span.offset).toBeGreaterThanOrEqual(0);
  });

  it("IrBreak instruction inside compile_block has non-zero span", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><compile_block><while when="true"><break/></while></compile_block></script></module>`,
    );
    const breakInstr = u.instructions.find((i) => i.kind === "break");
    expect(breakInstr).toBeDefined();
    expect(breakInstr!.span.line).toBeGreaterThanOrEqual(1);
    expect(breakInstr!.span.col).toBeGreaterThanOrEqual(0);
    expect(breakInstr!.span.offset).toBeGreaterThanOrEqual(0);
  });

  it("IrContinue instruction inside compile_block has non-zero span", () => {
    const u = getScript(
      `<module name="M"><script name="s1"><compile_block><while when="true"><continue/></while></compile_block></script></module>`,
    );
    const continueInstr = u.instructions.find((i) => i.kind === "continue");
    expect(continueInstr).toBeDefined();
    expect(continueInstr!.span.line).toBeGreaterThanOrEqual(1);
    expect(continueInstr!.span.col).toBeGreaterThanOrEqual(0);
    expect(continueInstr!.span.offset).toBeGreaterThanOrEqual(0);
  });

  it("all instructions in compile_block inside script have valid spans", () => {
    const u = getScript(
      `<module name="M">
        <script name="s1">
          <compile_block>
            <while when="true">
              <if when="x">
                <break/>
              </if>
              <continue/>
            </while>
          </compile_block>
        </script>
      </module>`,
    );
    for (const instr of u.instructions) {
      expect(
        instr.span.line,
        `${instr.kind} span.line should be >= 1`,
      ).toBeGreaterThanOrEqual(1);
      expect(
        instr.span.col,
        `${instr.kind} span.col should be >= 0`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        instr.span.offset,
        `${instr.kind} span.offset should be >= 0`,
      ).toBeGreaterThanOrEqual(0);
    }
  });
});
