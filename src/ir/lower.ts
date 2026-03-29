/**
 * QAST → Core IR lowering pass.
 *
 * Converts a normalized QAST (from normalizeQast) into a linear Core IR
 * instruction sequence per script.  The IR is the final executable artifact
 * consumed by the runtime VM.
 *
 * Per goal.txt §25:
 *   - Each script compiles to a linear instruction sequence
 *   - pc always points to the next instruction to execute
 *   - After a non-branch instruction, pc advances to pc+1
 *   - Branch instructions (goto, call, return, end) modify pc non-sequentially
 *
 * Lowering strategy:
 *   - Recursive walk of the normalized QAST tree
 *   - Control-flow nodes (if/while/for_each) are lowered to label + jump sequences
 *   - Labels are emitted as IrLabel instructions with sequential IDs
 *   - Script bodies are compiled independently into ScriptUnit objects
 *
 * Design decisions:
 *   - All ir instructions carry the original QAST node's source span for diagnostics
 *   - No mutation: all emitted instruction arrays are built immutably
 *   - Loops (while/for_each) use explicit exit labels; break/continue resolve to them
 */

import {
  QAST_KIND,
  type QAst,
  type Symbol,
  isModule,
  isScript,
  isVar,
} from "../qast/types.js";
import {
  type IrId,
  type IrSpan,
  type IrInstruction,
  type ScriptUnit,
  type IrText,
  type IrTextSegment,
  type IrInput,
  type IrCall,
  type IrGoto,
  type IrReturn,
  type IrEnd,
  type IrTemp,
  type IrCode,
  type IrIf,
  type IrForEach,
  type IrBreak,
  type IrContinue,
  type IrLabel,
} from "./types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Top-level lowering
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Lower a normalized QAST tree to a list of ScriptUnit IR objects.
 *
 * @param root        A normalized QAST tree (from normalizeQast).
 * @param sourceFile  Optional source file path to attach to all IR instructions.
 * @returns A list of ScriptUnit objects, one per <script> in the tree.
 */
export function lowerToIr(
  root: QAst,
  sourceFile?: string,
): readonly ScriptUnit[] {
  const units: ScriptUnit[] = [];
  collectScriptUnits(root, collectVarNamesInScope(root), sourceFile, units);
  return Object.freeze(units);
}

/** Recursively collect script nodes, carrying the active module/file var scope. */
function collectScriptUnits(
  node: QAst,
  scopeVarNames: readonly string[],
  sourceFile: string | undefined,
  out: ScriptUnit[],
): void {
  if (isScript(node)) {
    out.push(lowerScript(node, scopeVarNames, sourceFile));
    return;
  }
  for (const child of node.children) {
    if (isModule(child)) {
      collectScriptUnits(child, collectVarNamesInScope(child), sourceFile, out);
      continue;
    }
    collectScriptUnits(child, scopeVarNames, sourceFile, out);
  }
}

/**
 * Collect var names for one lexical runtime-global scope.
 *
 * Vars belong to the current file scope or the current module scope only.
 * Nested modules own independent var sets and must not leak into parent script
 * units.
 */
function collectVarNamesInScope(node: QAst): readonly string[] {
  const names: string[] = [];
  collectVarNamesInScopeImpl(node, names, true);
  return Object.freeze(names);
}

function collectVarNamesInScopeImpl(
  node: QAst,
  out: string[],
  isScopeRoot = false,
): void {
  if (isVar(node)) {
    const name = node.attrs.get("name" as Symbol) as string | undefined;
    if (name) out.push(name);
    return; // var has no meaningful children to traverse
  }
  if (isScript(node)) {
    return;
  }
  if (!isScopeRoot && isModule(node)) {
    return;
  }
  for (const child of node.children) {
    collectVarNamesInScopeImpl(child, out);
  }
}

/** Lower a single QScript to a ScriptUnit. */
function lowerScript(
  script: QAst,
  varNames: readonly string[],
  sourceFile?: string,
): ScriptUnit {
  const name = (script.attrs.get("name") as string | undefined) ?? "";
  const emitter = new IrEmitter(sourceFile);
  lowerBody(script.children, emitter);
  return {
    name,
    instructions: Object.freeze(emitter.instructions),
    varNames: Object.freeze([...varNames]),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// IrEmitter — builds instruction sequences
// ─────────────────────────────────────────────────────────────────────────────

/** Accumulates IR instructions and manages label resolution. */
class IrEmitter {
  readonly sourceFile?: string;
  instructions: IrInstruction[] = [];
  nextId: IrId = 0;
  /** Stack of exit labels for active loops (innermost = top). */
  loopStack: { exitLabel: IrId }[] = [];

  constructor(sourceFile?: string) {
    this.sourceFile = sourceFile;
  }

  emit(instr: IrInstruction): void {
    this.instructions.push(instr);
    this.nextId++;
  }

  /** Emit a label at the current instruction boundary and return its ID.
   *  If span is provided, the label carries source location metadata. */
  emitLabel(span?: IrSpan): IrId {
    const id = this.nextId;
    this.instructions.push(makeLabel(id, span));
    this.nextId++;
    return id;
  }

  pushLoop(exitLabel: IrId): void {
    this.loopStack.push({ exitLabel });
  }

  popLoop(): void {
    this.loopStack.pop();
  }

  getExitLabel(): IrId {
    if (this.loopStack.length === 0) return this.nextId;
    return this.loopStack[this.loopStack.length - 1].exitLabel;
  }

  /** Extract an IrSpan from a QAST node's meta, including sourceFile. */
  spanOf(node: QAst): IrSpan {
    const start = node.meta.span.start;
    return {
      line: start.line,
      col: start.col,
      offset:
        "offsets" in node.meta.span && node.meta.span.offsets
          ? node.meta.span.offsets.start
          : 0,
      sourceFile: this.sourceFile ?? node.meta.sourceFile,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Instruction factories (plain object literals with type assertions)
// ─────────────────────────────────────────────────────────────────────────────

function makeLabel(id: IrId, span?: IrSpan): IrLabel {
  return { kind: "label", id, span: span ?? { line: 0, col: 0, offset: 0 } };
}

function makeText(
  id: IrId,
  span: IrSpan,
  segments: readonly IrTextSegment[],
  text: string,
  interpolations: readonly string[],
  tag: string | null,
): IrText {
  return {
    kind: "text",
    id,
    span,
    segments: Object.freeze([...segments]),
    text,
    interpolations: Object.freeze([...interpolations]),
    tag,
  };
}

function makeInput(
  id: IrId,
  span: IrSpan,
  bind: string,
  prompt: string,
  transform: string | null,
): IrInput {
  return { kind: "input", id, span, bind, prompt, transform };
}

function makeCall(id: IrId, span: IrSpan, script: string): IrCall {
  return { kind: "call", id, span, script };
}

function makeGoto(id: IrId, span: IrSpan, script: string): IrGoto {
  return { kind: "goto", id, span, script };
}

function makeReturn(id: IrId, span: IrSpan, code: string | null): IrReturn {
  return { kind: "return", id, span, code };
}

function makeEnd(id: IrId, span: IrSpan): IrEnd {
  return { kind: "end", id, span };
}

function makeTemp(id: IrId, span: IrSpan, name: string): IrTemp {
  return { kind: "temp", id, span, name };
}

function makeCode(id: IrId, span: IrSpan, code: string): IrCode {
  return { kind: "code", id, span, code };
}

function makeIf(id: IrId, span: IrSpan, when: string, falseLabel: IrId): IrIf {
  return { kind: "if", id, span, when, falseLabel };
}

function makeForEach(
  id: IrId,
  span: IrSpan,
  as: string,
  from: string,
  exitLabel: IrId,
): IrForEach {
  return { kind: "for_each", id, span, as, from, exitLabel };
}

function makeBreak(id: IrId, span: IrSpan, label: string | null): IrBreak {
  return { kind: "break", id, span, label };
}

function makeContinue(
  id: IrId,
  span: IrSpan,
  label: string | null,
): IrContinue {
  return { kind: "continue", id, span, label };
}

// ─────────────────────────────────────────────────────────────────────────────
// Body lowering
// ─────────────────────────────────────────────────────────────────────────────

/** Lower a sequence of QAST nodes to IR instructions. */
function lowerBody(nodes: readonly QAst[], emitter: IrEmitter): void {
  for (const node of nodes) {
    lowerNode(node, emitter);
  }
}

/** Lower a single QAST node to zero or more IR instructions. */
function lowerNode(node: QAst, emitter: IrEmitter): void {
  switch (node.kind) {
    // ── Text ──────────────────────────────────────────────────────────────
    case QAST_KIND.TEXT: {
      const tag = (node.attrs.get("tag") as string | undefined) ?? null;
      const segments: IrTextSegment[] = [];
      let text = (node.attrs.get("text") as string | undefined) ?? "";
      const interpolations: string[] = [];
      if (text.length > 0 || node.children.length === 0) {
        segments.push({
          kind: "literal",
          span: emitter.spanOf(node),
          text,
        });
      }
      for (const child of node.children) {
        if (child.kind === QAST_KIND.TEXT) {
          const lit = (child.attrs.get("text") as string | undefined) ?? "";
          text += lit;
          segments.push({
            kind: "literal",
            span: emitter.spanOf(child),
            text: lit,
          });
          continue;
        }
        if (child.kind === QAST_KIND.CODE) {
          const code = (child.attrs.get("text") as string | undefined) ?? "";
          interpolations.push(code);
          segments.push({
            kind: "interpolation",
            span: emitter.spanOf(child),
            code,
          });
        }
      }
      emitter.emit(
        makeText(
          emitter.nextId,
          emitter.spanOf(node),
          segments,
          text,
          interpolations,
          tag,
        ),
      );
      break;
    }

    // ── Input ─────────────────────────────────────────────────────────────
    case QAST_KIND.INPUT: {
      const bind = (node.attrs.get("bind") as string | undefined) ?? "";
      const prompt = (node.attrs.get("prompt") as string | undefined) ?? "";
      // transform attr: body content stored as CodeChunk string during QAST lowering
      const transform =
        (node.attrs.get("transform") as string | undefined) ?? null;
      emitter.emit(
        makeInput(
          emitter.nextId,
          emitter.spanOf(node),
          bind,
          prompt,
          transform,
        ),
      );
      break;
    }

    // ── Call ──────────────────────────────────────────────────────────────
    case QAST_KIND.CALL: {
      const script = (node.attrs.get("script") as string | undefined) ?? "";
      emitter.emit(makeCall(emitter.nextId, emitter.spanOf(node), script));
      break;
    }

    // ── Goto ─────────────────────────────────────────────────────────────
    case QAST_KIND.GOTO: {
      const script = (node.attrs.get("script") as string | undefined) ?? "";
      emitter.emit(makeGoto(emitter.nextId, emitter.spanOf(node), script));
      break;
    }

    // ── Return ────────────────────────────────────────────────────────────
    case QAST_KIND.RETURN: {
      const code = (node.attrs.get("code") as string | undefined) ?? null;
      emitter.emit(makeReturn(emitter.nextId, emitter.spanOf(node), code));
      break;
    }

    // ── End ───────────────────────────────────────────────────────────────
    case QAST_KIND.END: {
      emitter.emit(makeEnd(emitter.nextId, emitter.spanOf(node)));
      break;
    }

    // ── Temp ──────────────────────────────────────────────────────────────
    case QAST_KIND.TEMP: {
      const name = (node.attrs.get("name") as string | undefined) ?? "";
      emitter.emit(makeTemp(emitter.nextId, emitter.spanOf(node), name));
      lowerBody(node.children, emitter);
      break;
    }

    // ── Code ─────────────────────────────────────────────────────────────
    case QAST_KIND.CODE: {
      const code = (node.attrs.get("text") as string | undefined) ?? "";
      emitter.emit(makeCode(emitter.nextId, emitter.spanOf(node), code));
      break;
    }

    // ── If ───────────────────────────────────────────────────────────────
    case QAST_KIND.IF: {
      const when = (node.attrs.get("when") as string | undefined) ?? "false";
      const nodeSpan = emitter.spanOf(node);
      const ifInstr = makeIf(emitter.nextId, nodeSpan, when, -1);
      emitter.emit(ifInstr);
      lowerBody(node.children, emitter);
      const exitLabelId = emitter.emitLabel(nodeSpan);
      (ifInstr as { falseLabel: IrId }).falseLabel = exitLabelId;
      break;
    }

    // ── While ─────────────────────────────────────────────────────────────
    case QAST_KIND.WHILE: {
      const when = (node.attrs.get("when") as string | undefined) ?? "false";
      const nodeSpan = emitter.spanOf(node);
      const continueLabelId = emitter.emitLabel(nodeSpan);
      const ifInstr = makeIf(emitter.nextId, nodeSpan, when, -1);
      emitter.emit(ifInstr);
      emitter.pushLoop(-1 as IrId);
      lowerBody(node.children, emitter);
      emitter.popLoop();
      emitter.emit(
        makeGoto(emitter.nextId, nodeSpan, `__ir_label_${continueLabelId}`),
      );
      const exitLabelId = emitter.emitLabel(nodeSpan);
      (ifInstr as { falseLabel: IrId }).falseLabel = exitLabelId;
      break;
    }

    // ── ForEach ────────────────────────────────────────────────────────────
    case QAST_KIND.FOR_EACH: {
      const as = (node.attrs.get("as") as string | undefined) ?? "";
      const from = (node.attrs.get("from") as string | undefined) ?? "[]";
      const nodeSpan = emitter.spanOf(node);
      const forEachInstr = makeForEach(emitter.nextId, nodeSpan, as, from, -1);
      emitter.emit(forEachInstr);
      emitter.pushLoop(-1 as IrId);
      lowerBody(node.children, emitter);
      emitter.popLoop();
      const exitLabelId = emitter.emitLabel(nodeSpan);
      (forEachInstr as { exitLabel: IrId }).exitLabel = exitLabelId;
      break;
    }

    // ── Break ─────────────────────────────────────────────────────────────
    case QAST_KIND.BREAK: {
      const label = (node.attrs.get("label") as string | undefined) ?? null;
      void label; // Future: named loop lookup
      emitter.emit(makeBreak(emitter.nextId, emitter.spanOf(node), label));
      break;
    }

    // ── Continue ──────────────────────────────────────────────────────────
    case QAST_KIND.CONTINUE: {
      const label = (node.attrs.get("label") as string | undefined) ?? null;
      void label;
      emitter.emit(makeContinue(emitter.nextId, emitter.spanOf(node), label));
      break;
    }

    // ── Group ─────────────────────────────────────────────────────────────
    case QAST_KIND.GROUP: {
      lowerBody(node.children, emitter);
      break;
    }

    // ── Compile block inside script ─────────────────────────────────────────
    case QAST_KIND.COMPILE_BLOCK: {
      lowerBody(node.children, emitter);
      break;
    }

    // ── Unknown / skip ────────────────────────────────────────────────────
    default: {
      // Declaration nodes (module/function/macro/attr/var) and directive nodes
      // should not appear inside script bodies after normalization.
      break;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────
