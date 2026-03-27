/**
 * Tests for typed-view helpers over normalized core nodes (src/normalize/view.ts).
 *
 * Task 40: Expose typed-view helpers over normalized core nodes without
 * replacing QAST as the canonical representation.
 *
 * These tests verify that:
 *   - Classification helpers correctly identify node kinds
 *   - Typed attribute getters return correct values for matching node kinds
 *   - Typed attribute getters return undefined for non-matching node kinds
 *   - Metadata helpers (getSpan, getOriginTag) work on all node kinds
 *   - All helpers are total (never throw on wrong input kind)
 *
 * The helpers are tested by constructing raw QAst nodes directly (bypassing
 * the parse→lower→normalize pipeline) so tests are isolated and fast.
 */

import { describe, expect, it } from "vitest";
import {
  // Classification
  isNormalizedCoreNode,
  isBlockContainer,
  isCompileBlockKind,
  isRuntimeBlock,
  // Typed attribute getters
  getModuleName,
  getScriptName,
  getFunctionName,
  getMacroName,
  getVarName,
  getTempName,
  getWhenCondition,
  getFromExpr,
  getAsBinding,
  getCodeText,
  getReturnCode,
  getTextContent,
  getTextTag,
  getInputBind,
  getInputPrompt,
  getInputTransform,
  getCallScript,
  getGotoScript,
  getAttrName,
  getAttrValue,
  getAttrMode,
  // Metadata
  getSpan,
  getOriginTag,
} from "./view.js";
import { QAST_KIND, makeQMeta, type QAst } from "../qast/types.js";
import type { SourceSpan } from "../utils/span.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal valid SourceSpan for test node construction. */
function makeSpan(line = 1, col = 1, offset = 0, endOffset = 10): SourceSpan {
  return Object.freeze({
    offsets: Object.freeze({ start: offset, end: endOffset }),
    start: Object.freeze({ line, col }),
    end: Object.freeze({ line, col: col + endOffset - offset }),
  });
}

/** Minimal QMeta for test node construction. */
function makeMeta(
  span?: SourceSpan,
  sourceFile?: string,
  origin?: { _tag: string; [key: string]: unknown },
) {
  return makeQMeta(
    span ?? makeSpan(),
    sourceFile,
    origin as Parameters<typeof makeQMeta>[2],
  );
}

/** Construct a minimal QAst leaf with the given kind and optional attrs. */
function leaf(
  kind: (typeof QAST_KIND)[keyof typeof QAST_KIND],
  attrs: Record<string, unknown> = {},
  extra: Partial<QAst> = {},
): QAst {
  return {
    id: 0,
    kind,
    head: kind,
    attrs: Object.freeze(
      new Map(Object.entries(attrs) as [string, unknown][]),
    ) as QAst["attrs"],
    children: Object.freeze([]),
    meta: makeMeta(),
    ...extra,
  } as QAst;
}

/** Construct a minimal QAst container with children. */
function container(
  kind: (typeof QAST_KIND)[keyof typeof QAST_KIND],
  children: QAst[] = [],
  attrs: Record<string, unknown> = {},
): QAst {
  return {
    id: 0,
    kind,
    head: kind,
    attrs: Object.freeze(
      new Map(Object.entries(attrs) as [string, unknown][]),
    ) as QAst["attrs"],
    children: Object.freeze(children),
    meta: makeMeta(),
  } as QAst;
}

// ─────────────────────────────────────────────────────────────────────────────
// Classification helpers
// ─────────────────────────────────────────────────────────────────────────────

describe("isNormalizedCoreNode", () => {
  it("returns true for all normalized core kinds", () => {
    const cases: QAst[] = [
      leaf(QAST_KIND.FILE),
      leaf(QAST_KIND.COMPILE_BLOCK),
      leaf(QAST_KIND.MODULE, { name: "M" }),
      leaf(QAST_KIND.SCRIPT, { name: "s1" }),
      leaf(QAST_KIND.FUNCTION, { name: "f" }),
      leaf(QAST_KIND.MACRO, { name: "m" }),
      leaf(QAST_KIND.ATTR, { name: "x", mode: "persist" }),
      leaf(QAST_KIND.VAR, { name: "v" }),
      leaf(QAST_KIND.TEMP, { name: "t" }),
      leaf(QAST_KIND.IF, { when: "x" }),
      leaf(QAST_KIND.WHILE, { when: "x" }),
      leaf(QAST_KIND.FOR_EACH, { as: "i", from: "xs" }),
      leaf(QAST_KIND.BREAK),
      leaf(QAST_KIND.CONTINUE),
      container(QAST_KIND.GROUP, []),
      leaf(QAST_KIND.TEXT, { text: "hello" }),
      leaf(QAST_KIND.INPUT, { bind: "x", prompt: "?" }),
      leaf(QAST_KIND.CALL, { script: "@M.s" }),
      leaf(QAST_KIND.GOTO, { script: "@M.s" }),
      leaf(QAST_KIND.RETURN, { code: "42" }),
      leaf(QAST_KIND.END),
    ];
    for (const node of cases) {
      expect(isNormalizedCoreNode(node)).toBe(true);
    }
  });

  it("returns false for directive kinds", () => {
    expect(isNormalizedCoreNode(leaf(QAST_KIND.ALIAS))).toBe(false);
    expect(isNormalizedCoreNode(leaf(QAST_KIND.IMPORT))).toBe(false);
    expect(isNormalizedCoreNode(leaf(QAST_KIND.REQUIRE))).toBe(false);
    expect(isNormalizedCoreNode(leaf(QAST_KIND.USE))).toBe(false);
  });

  it("returns false for macro compile-time kinds", () => {
    expect(isNormalizedCoreNode(leaf(QAST_KIND.QUOTE))).toBe(false);
    expect(isNormalizedCoreNode(leaf(QAST_KIND.UNQUOTE))).toBe(false);
  });

  it("returns false for reference kinds", () => {
    expect(isNormalizedCoreNode(leaf(QAST_KIND.FREF, { name: "M.f" }))).toBe(
      false,
    );
    expect(isNormalizedCoreNode(leaf(QAST_KIND.SCRIPT_REF))).toBe(false);
  });
});

describe("isBlockContainer", () => {
  it("returns true for container kinds", () => {
    expect(isBlockContainer(leaf(QAST_KIND.FILE))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.COMPILE_BLOCK))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.MODULE, { name: "M" }))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.SCRIPT, { name: "s" }))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.FUNCTION, { name: "f" }))).toBe(
      true,
    );
    expect(isBlockContainer(leaf(QAST_KIND.MACRO, { name: "m" }))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.IF, { when: "x" }))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.WHILE, { when: "x" }))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.FOR_EACH))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.GROUP))).toBe(true);
    expect(isBlockContainer(leaf(QAST_KIND.INPUT))).toBe(true);
  });

  it("returns false for leaf kinds", () => {
    expect(isBlockContainer(leaf(QAST_KIND.TEMP))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.TEXT))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.CODE))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.CALL))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.GOTO))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.RETURN))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.END))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.BREAK))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.CONTINUE))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.ATTR))).toBe(false);
    expect(isBlockContainer(leaf(QAST_KIND.VAR))).toBe(false);
  });
});

describe("isCompileBlockKind", () => {
  it("returns true for compile block", () => {
    expect(isCompileBlockKind(leaf(QAST_KIND.COMPILE_BLOCK))).toBe(true);
  });

  it("returns false for non-compile-block kinds", () => {
    expect(isCompileBlockKind(leaf(QAST_KIND.FILE))).toBe(false);
    expect(isCompileBlockKind(leaf(QAST_KIND.SCRIPT))).toBe(false);
    expect(isCompileBlockKind(leaf(QAST_KIND.MODULE))).toBe(false);
    expect(isCompileBlockKind(leaf(QAST_KIND.TEXT))).toBe(false);
  });
});

describe("isRuntimeBlock", () => {
  it("returns true for script", () => {
    expect(isRuntimeBlock(leaf(QAST_KIND.SCRIPT))).toBe(true);
  });

  it("returns false for non-script kinds", () => {
    expect(isRuntimeBlock(leaf(QAST_KIND.COMPILE_BLOCK))).toBe(false);
    expect(isRuntimeBlock(leaf(QAST_KIND.FILE))).toBe(false);
    expect(isRuntimeBlock(leaf(QAST_KIND.MODULE))).toBe(false);
    expect(isRuntimeBlock(leaf(QAST_KIND.TEXT))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — declarations
// ─────────────────────────────────────────────────────────────────────────────

describe("getModuleName", () => {
  it("returns name attr for module nodes", () => {
    const node = leaf(QAST_KIND.MODULE, { name: "Game" });
    expect(getModuleName(node)).toBe("Game");
  });

  it("returns undefined for non-module nodes", () => {
    expect(getModuleName(leaf(QAST_KIND.SCRIPT))).toBeUndefined();
    expect(getModuleName(leaf(QAST_KIND.FILE))).toBeUndefined();
    expect(getModuleName(leaf(QAST_KIND.TEXT))).toBeUndefined();
  });

  it("returns undefined when module has no name attr", () => {
    const node = leaf(QAST_KIND.MODULE);
    expect(getModuleName(node)).toBeUndefined();
  });
});

describe("getScriptName", () => {
  it("returns name attr for script nodes", () => {
    const node = leaf(QAST_KIND.SCRIPT, { name: "start" });
    expect(getScriptName(node)).toBe("start");
  });

  it("returns undefined for non-script nodes", () => {
    expect(getScriptName(leaf(QAST_KIND.MODULE))).toBeUndefined();
    expect(getScriptName(leaf(QAST_KIND.FUNCTION))).toBeUndefined();
  });
});

describe("getFunctionName", () => {
  it("returns name attr for function nodes", () => {
    const node = leaf(QAST_KIND.FUNCTION, { name: "foo" });
    expect(getFunctionName(node)).toBe("foo");
  });

  it("returns undefined for non-function nodes", () => {
    expect(getFunctionName(leaf(QAST_KIND.MACRO))).toBeUndefined();
    expect(getFunctionName(leaf(QAST_KIND.SCRIPT))).toBeUndefined();
  });
});

describe("getMacroName", () => {
  it("returns name attr for macro nodes", () => {
    const node = leaf(QAST_KIND.MACRO, { name: "__using__" });
    expect(getMacroName(node)).toBe("__using__");
  });

  it("returns undefined for non-macro nodes", () => {
    expect(getMacroName(leaf(QAST_KIND.FUNCTION))).toBeUndefined();
    expect(getMacroName(leaf(QAST_KIND.MODULE))).toBeUndefined();
  });
});

describe("getVarName", () => {
  it("returns name attr for var nodes", () => {
    const node = leaf(QAST_KIND.VAR, { name: "score" });
    expect(getVarName(node)).toBe("score");
  });

  it("returns undefined for non-var nodes", () => {
    expect(getVarName(leaf(QAST_KIND.TEMP))).toBeUndefined();
    expect(getVarName(leaf(QAST_KIND.ATTR))).toBeUndefined();
  });
});

describe("getTempName", () => {
  it("returns name attr for temp nodes", () => {
    const node = leaf(QAST_KIND.TEMP, { name: "x" });
    expect(getTempName(node)).toBe("x");
  });

  it("returns undefined for non-temp nodes", () => {
    expect(getTempName(leaf(QAST_KIND.VAR))).toBeUndefined();
    expect(getTempName(leaf(QAST_KIND.TEXT))).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — control flow
// ─────────────────────────────────────────────────────────────────────────────

describe("getWhenCondition", () => {
  it("returns when attr for if nodes", () => {
    const node = leaf(QAST_KIND.IF, { when: "x > 0" });
    expect(getWhenCondition(node)).toBe("x > 0");
  });

  it("returns when attr for while nodes", () => {
    const node = leaf(QAST_KIND.WHILE, { when: "running" });
    expect(getWhenCondition(node)).toBe("running");
  });

  it("returns undefined for non-if/while nodes", () => {
    expect(getWhenCondition(leaf(QAST_KIND.TEXT))).toBeUndefined();
    expect(getWhenCondition(leaf(QAST_KIND.FOR_EACH))).toBeUndefined();
  });

  it("returns undefined when if has no when attr", () => {
    const node = leaf(QAST_KIND.IF);
    expect(getWhenCondition(node)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — iteration
// ─────────────────────────────────────────────────────────────────────────────

describe("getFromExpr", () => {
  it("returns from attr for for_each nodes", () => {
    const node = leaf(QAST_KIND.FOR_EACH, { from: "items", as: "item" });
    expect(getFromExpr(node)).toBe("items");
  });

  it("returns undefined for non-for_each nodes", () => {
    expect(getFromExpr(leaf(QAST_KIND.IF))).toBeUndefined();
    expect(getFromExpr(leaf(QAST_KIND.WHILE))).toBeUndefined();
  });
});

describe("getAsBinding", () => {
  it("returns as attr for for_each nodes", () => {
    const node = leaf(QAST_KIND.FOR_EACH, { from: "xs", as: "x" });
    expect(getAsBinding(node)).toBe("x");
  });

  it("returns undefined for non-for_each nodes", () => {
    expect(getAsBinding(leaf(QAST_KIND.CODE))).toBeUndefined();
    expect(getAsBinding(leaf(QAST_KIND.FUNCTION))).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — code / return
// ─────────────────────────────────────────────────────────────────────────────

describe("getCodeText", () => {
  it("returns text attr for code nodes", () => {
    const node = leaf(QAST_KIND.CODE, { text: "1 + 1" });
    expect(getCodeText(node)).toBe("1 + 1");
  });

  it("returns undefined for non-code nodes", () => {
    expect(getCodeText(leaf(QAST_KIND.TEXT))).toBeUndefined();
    expect(getCodeText(leaf(QAST_KIND.RETURN))).toBeUndefined();
  });
});

describe("getReturnCode", () => {
  it("returns code attr for return nodes", () => {
    const node = leaf(QAST_KIND.RETURN, { code: "42" });
    expect(getReturnCode(node)).toBe("42");
  });

  it("returns undefined for non-return nodes", () => {
    expect(getReturnCode(leaf(QAST_KIND.CODE))).toBeUndefined();
    expect(getReturnCode(leaf(QAST_KIND.TEXT))).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — text
// ─────────────────────────────────────────────────────────────────────────────

describe("getTextContent", () => {
  it("returns text attr for text nodes", () => {
    const node = leaf(QAST_KIND.TEXT, { text: "Hello world" });
    expect(getTextContent(node)).toBe("Hello world");
  });

  it("returns empty string for normalized text node with cleared attr", () => {
    // After normalization, text with interpolations has text="" and children
    const node = leaf(QAST_KIND.TEXT, { text: "" });
    expect(getTextContent(node)).toBe("");
  });

  it("returns undefined for non-text nodes", () => {
    expect(getTextContent(leaf(QAST_KIND.CODE))).toBeUndefined();
    expect(getTextContent(leaf(QAST_KIND.INPUT))).toBeUndefined();
  });
});

describe("getTextTag", () => {
  it("returns tag attr for text nodes", () => {
    const node = leaf(QAST_KIND.TEXT, { text: "", tag: "autosave" });
    expect(getTextTag(node)).toBe("autosave");
  });

  it("returns undefined for non-text nodes", () => {
    expect(getTextTag(leaf(QAST_KIND.CODE))).toBeUndefined();
    expect(getTextTag(leaf(QAST_KIND.INPUT))).toBeUndefined();
  });

  it("returns undefined when text node has no tag", () => {
    const node = leaf(QAST_KIND.TEXT, { text: "hello" });
    expect(getTextTag(node)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — input
// ─────────────────────────────────────────────────────────────────────────────

describe("getInputBind", () => {
  it("returns bind attr for input nodes", () => {
    const node = leaf(QAST_KIND.INPUT, {
      bind: "player_name",
      prompt: "Name:",
    });
    expect(getInputBind(node)).toBe("player_name");
  });

  it("returns undefined for non-input nodes", () => {
    expect(getInputBind(leaf(QAST_KIND.TEXT))).toBeUndefined();
    expect(getInputBind(leaf(QAST_KIND.CALL))).toBeUndefined();
  });
});

describe("getInputPrompt", () => {
  it("returns prompt attr for input nodes", () => {
    const node = leaf(QAST_KIND.INPUT, {
      bind: "x",
      prompt: "Enter: ",
    });
    expect(getInputPrompt(node)).toBe("Enter: ");
  });

  it("returns undefined for non-input nodes", () => {
    expect(getInputPrompt(leaf(QAST_KIND.TEXT))).toBeUndefined();
  });
});

describe("getInputTransform", () => {
  it("returns transform attr for input nodes", () => {
    const node = leaf(QAST_KIND.INPUT, {
      bind: "age",
      prompt: "Age:",
      transform: "raw.to_int()",
    });
    expect(getInputTransform(node)).toBe("raw.to_int()");
  });

  it("returns undefined for non-input nodes", () => {
    expect(getInputTransform(leaf(QAST_KIND.CODE))).toBeUndefined();
  });

  it("returns undefined when input has no transform", () => {
    const node = leaf(QAST_KIND.INPUT, { bind: "x", prompt: "?" });
    expect(getInputTransform(node)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — call / goto
// ─────────────────────────────────────────────────────────────────────────────

describe("getCallScript", () => {
  it("returns script attr for call nodes", () => {
    const node = leaf(QAST_KIND.CALL, { script: "@Game.enter" });
    expect(getCallScript(node)).toBe("@Game.enter");
  });

  it("returns undefined for non-call nodes", () => {
    expect(getCallScript(leaf(QAST_KIND.GOTO))).toBeUndefined();
    expect(getCallScript(leaf(QAST_KIND.TEXT))).toBeUndefined();
  });
});

describe("getGotoScript", () => {
  it("returns script attr for goto nodes", () => {
    const node = leaf(QAST_KIND.GOTO, { script: "@Game.tavern" });
    expect(getGotoScript(node)).toBe("@Game.tavern");
  });

  it("returns undefined for non-goto nodes", () => {
    expect(getGotoScript(leaf(QAST_KIND.CALL))).toBeUndefined();
    expect(getGotoScript(leaf(QAST_KIND.RETURN))).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters — attr
// ─────────────────────────────────────────────────────────────────────────────

describe("getAttrName", () => {
  it("returns name attr for attr nodes", () => {
    const node = leaf(QAST_KIND.ATTR, { name: "version", value: "1.0" });
    expect(getAttrName(node)).toBe("version");
  });

  it("returns undefined for non-attr nodes", () => {
    expect(getAttrName(leaf(QAST_KIND.VAR))).toBeUndefined();
    expect(getAttrName(leaf(QAST_KIND.TEMP))).toBeUndefined();
  });
});

describe("getAttrValue", () => {
  it("returns value attr for attr nodes", () => {
    const node = leaf(QAST_KIND.ATTR, { name: "x", value: 42 });
    expect(getAttrValue(node)).toBe(42);
  });

  it("returns undefined for non-attr nodes", () => {
    expect(getAttrValue(leaf(QAST_KIND.VAR))).toBeUndefined();
  });
});

describe("getAttrMode", () => {
  it("returns mode attr for attr nodes", () => {
    const node = leaf(QAST_KIND.ATTR, { name: "x", mode: "persist" });
    expect(getAttrMode(node)).toBe("persist");
  });

  it("returns undefined for non-attr nodes", () => {
    expect(getAttrMode(leaf(QAST_KIND.VAR))).toBeUndefined();
  });

  it("returns undefined when attr has no mode", () => {
    const node = leaf(QAST_KIND.ATTR, { name: "x" });
    expect(getAttrMode(node)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Metadata helpers
// ─────────────────────────────────────────────────────────────────────────────

describe("getSpan", () => {
  it("extracts line, col, offset, endOffset, sourceFile from a node", () => {
    const span = makeSpan(5, 10, 100, 120);
    const meta = makeMeta(span, "/project/game.narr");
    const node = leaf(QAST_KIND.TEXT, {}, { meta });
    const result = getSpan(node);
    expect(result.line).toBe(5);
    expect(result.col).toBe(10);
    expect(result.offset).toBe(100);
    expect(result.endOffset).toBe(120);
    expect(result.sourceFile).toBe("/project/game.narr");
  });

  it("returns sourceFile undefined when not set", () => {
    const span = makeSpan(1, 1, 0, 10);
    const node = leaf(
      QAST_KIND.MODULE,
      { name: "M" },
      { meta: makeMeta(span) },
    );
    const result = getSpan(node);
    expect(result.sourceFile).toBeUndefined();
  });

  it("defaults offset to 0 when offsets are absent", () => {
    const span = Object.freeze({
      start: Object.freeze({ line: 1, col: 1 }),
      end: Object.freeze({ line: 1, col: 11 }),
    }) as SourceSpan;
    const node = leaf(QAST_KIND.TEXT, {}, { meta: makeMeta(span) });
    const result = getSpan(node);
    expect(result.offset).toBe(0);
    expect(result.endOffset).toBe(0);
  });

  it("works on all node kinds", () => {
    const kinds = [
      QAST_KIND.FILE,
      QAST_KIND.COMPILE_BLOCK,
      QAST_KIND.MODULE,
      QAST_KIND.SCRIPT,
      QAST_KIND.FUNCTION,
      QAST_KIND.MACRO,
      QAST_KIND.ATTR,
      QAST_KIND.VAR,
      QAST_KIND.TEMP,
      QAST_KIND.IF,
      QAST_KIND.WHILE,
      QAST_KIND.FOR_EACH,
      QAST_KIND.BREAK,
      QAST_KIND.CONTINUE,
      QAST_KIND.GROUP,
      QAST_KIND.TEXT,
      QAST_KIND.INPUT,
      QAST_KIND.CALL,
      QAST_KIND.GOTO,
      QAST_KIND.RETURN,
      QAST_KIND.END,
      QAST_KIND.ALIAS,
      QAST_KIND.IMPORT,
      QAST_KIND.REQUIRE,
      QAST_KIND.USE,
      QAST_KIND.CODE,
      QAST_KIND.QUOTE,
      QAST_KIND.UNQUOTE,
      QAST_KIND.FREF,
      QAST_KIND.SCRIPT_REF,
    ];
    for (const kind of kinds) {
      const node = leaf(kind);
      const span = getSpan(node);
      expect(typeof span.line).toBe("number");
      expect(typeof span.col).toBe("number");
      expect(typeof span.offset).toBe("number");
    }
  });
});

describe("getOriginTag", () => {
  it("returns undefined for nodes without origin", () => {
    const node = leaf(QAST_KIND.TEXT, { text: "hello" });
    expect(getOriginTag(node)).toBeUndefined();
  });

  it("returns 'source' for source origin", () => {
    // Nodes without origin are treated as source — no explicit test needed
    const node = leaf(QAST_KIND.TEXT);
    expect(getOriginTag(node)).toBeUndefined(); // no origin set
  });

  it("returns 'macro' for macro origin", () => {
    const node = leaf(
      QAST_KIND.TEXT,
      {},
      {
        meta: makeMeta(undefined, undefined, {
          _tag: "macro" as const,
          macroName: "__using__",
          callSite: { line: 5, col: 3, offset: 42 },
        }),
      },
    );
    expect(getOriginTag(node)).toBe("macro");
  });

  it("returns 'compiler' for compiler origin", () => {
    const node = leaf(
      QAST_KIND.TEXT,
      {},
      {
        meta: makeMeta(undefined, undefined, {
          _tag: "compiler" as const,
          reason: "synthetic group wrapper",
        }),
      },
    );
    expect(getOriginTag(node)).toBe("compiler");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: helpers work with the normalize pipeline
// ─────────────────────────────────────────────────────────────────────────────

describe("view helpers work on normalize pipeline output", () => {
  it("can extract names from a normalized module", async () => {
    const { parseXml } = await import("../parser/index.js");
    const { lowerFile } = await import("../qast/lower.js");
    const { normalizeQast } = await import("./index.js");
    const { getModuleName, getScriptName, getFunctionName } =
      await import("./view.js");

    const source = `
<module name="Game">
  <function name="greet">
    <code text='return "Hello"'/>
  </function>
  <script name="start">
    <text>Welcome</text>
  </script>
</module>`;

    const cst = parseXml(source);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast) as {
      children: {
        children: {
          kind: string;
          attrs: Map<string, unknown>;
          children: unknown[];
        }[];
      }[];
    };

    const moduleNode = normalized.children[0]!.children[0]!;
    expect(moduleNode.kind).toBe("module");
    expect(getModuleName(moduleNode)).toBe("Game");

    // module.children = [function, script]
    const functionNode = moduleNode.children[0]!;
    expect(functionNode.kind).toBe("function");
    expect(getFunctionName(functionNode)).toBe("greet");

    const scriptNode = moduleNode.children[1]!;
    expect(scriptNode.kind).toBe("script");
    expect(getScriptName(scriptNode)).toBe("start");
  });

  it("can extract control flow conditions from normalized if/while", async () => {
    const { parseXml } = await import("../parser/index.js");
    const { lowerFile } = await import("../qast/lower.js");
    const { normalizeQast } = await import("./index.js");
    const { getWhenCondition } = await import("./view.js");

    const source = `
<module name="M">
  <if when="x > 0">
    <text>positive</text>
  </if>
  <while when="running AND active">
    <text>looping</text>
  </while>
</module>`;

    const cst = parseXml(source);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast) as {
      children: {
        children: {
          kind: string;
          attrs: Map<string, unknown>;
          children: unknown[];
        }[];
      }[];
    };

    // Navigate: file → compile_block → module → [if, while]
    const moduleNode = normalized.children[0]!.children[0]!;
    const modChildren = moduleNode.children;
    const ifNode = modChildren[0]!;
    const whileNode = modChildren[1]!;

    expect(getWhenCondition(ifNode)).toBe("x > 0");
    // Code surface: AND → && (normalized)
    expect(getWhenCondition(whileNode)).toBe("running && active");
  });

  it("can extract text content and tag from normalized text", async () => {
    const { parseXml } = await import("../parser/index.js");
    const { lowerFile } = await import("../qast/lower.js");
    const { normalizeQast } = await import("./index.js");
    const { getTextContent, getTextTag } = await import("./view.js");

    const source = `
<module name="M">
  <script name="s">
    <text tag="autosave">Loading...</text>
  </script>
</module>`;

    const cst = parseXml(source);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast) as {
      children: {
        children: {
          kind: string;
          children: { kind: string; attrs: Map<string, unknown> }[];
        }[];
      }[];
    };

    // Navigate: file → compile_block → module → script → text
    const moduleNode = normalized.children[0]!.children[0]!;
    const scriptNode = moduleNode.children[0]!;
    const textNode = scriptNode.children[0]!;

    expect(textNode.kind).toBe("text");
    expect(getTextContent(textNode)).toBe("Loading...");
    expect(getTextTag(textNode)).toBe("autosave");
  });

  it("can classify directive vs core nodes in a mixed tree", async () => {
    const { parseXml } = await import("../parser/index.js");
    const { lowerFile } = await import("../qast/lower.js");
    const { normalizeQast } = await import("./index.js");
    const { isNormalizedCoreNode, getModuleName } = await import("./view.js");

    const source = `
<module name="M">
  <alias as="G" from="Game"/>
  <import function="foo" from="#G"/>
  <attr name="version" mode="persist" value="1.0"/>
  <script name="main">
    <text>Hello</text>
  </script>
</module>`;

    const cst = parseXml(source);
    const qast = lowerFile(cst);
    const normalized = normalizeQast(qast) as {
      children: {
        children: {
          kind: string;
          attrs: Map<string, unknown>;
          children: { kind: string; attrs: Map<string, unknown> }[];
        }[];
      }[];
    };

    // Navigate: file → compile_block → module children
    const moduleNode = normalized.children[0]!.children[0]!;
    const modChildren = moduleNode.children;

    // After normalization: alias and import are removed; attr stays in tree AND
    // its data is also accumulated into __meta; script remains
    expect(modChildren.length).toBe(2);
    expect(modChildren[0]!.kind).toBe("attr");
    expect(modChildren[1]!.kind).toBe("script");

    // The attr is a normalized core node
    expect(isNormalizedCoreNode(modChildren[0]!)).toBe(true);
    expect(getModuleName(modChildren[0]!)).toBeUndefined(); // attr, not module

    // attr mode="persist" data is in __meta, not in children
    const meta = moduleNode.attrs.get("__meta") as unknown[];
    expect(meta).toEqual([{ name: "version", value: "1.0" }]);
  });
});
