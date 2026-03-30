import type { SourceSpan } from "../utils/span.js";
import {
  type AttrValue,
  type QAst,
  type QAstKind,
  type QCompileBlock,
  type QMeta,
  type Symbol,
  makeQMeta,
} from "../qast/types.js";

export interface TextSegmentWithSpan {
  readonly kind: "literal" | "code";
  readonly value: string;
  readonly span: SourceSpan;
}

export function makeNode<K extends QAstKind>(
  id: number,
  kind: K,
  head: Symbol,
  attrs: ReadonlyMap<Symbol, AttrValue>,
  children: readonly QAst[],
  meta: QMeta,
): QAst {
  return {
    id,
    kind,
    head,
    attrs: freezeAttrs(attrs),
    children: Object.freeze([...children]),
    meta,
  } as QAst;
}

export function makeNormNode<K extends QAstKind>(
  id: number,
  kind: K,
  head: Symbol,
  attrs: Record<Symbol, AttrValue>,
  children: readonly QAst[],
  span: SourceSpan,
  sourceFile?: string,
): QAst {
  return {
    id,
    kind,
    head,
    attrs: freezeAttrs(
      Object.freeze(
        new Map(Object.entries(attrs) as [Symbol, AttrValue][]),
      ) as ReadonlyMap<Symbol, AttrValue>,
    ),
    children: Object.freeze([...children]),
    meta: makeQMeta(span, sourceFile),
  } as QAst;
}

let _normNextId = 0;

export function nextNormId(): number {
  return _normNextId++;
}

export function resetNormIds(): void {
  _normNextId = 0;
}

export function parseTextSegmentsWithSpans(
  text: string,
  parentSpan: SourceSpan,
): readonly TextSegmentWithSpan[] {
  const baseOffset = parentSpan.offsets?.start ?? 0;
  const start = parentSpan.start;
  const segments: TextSegmentWithSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const dollar = text.indexOf("${", i);
    if (dollar === -1) {
      const litEnd = baseOffset + text.length;
      const litStart = baseOffset + i;
      segments.push({
        kind: "literal",
        value: text.slice(i),
        span: makeSegmentSpan(litStart, litEnd, start, text, i),
      });
      break;
    }
    if (dollar > i) {
      const litEnd = baseOffset + dollar;
      const litStart = baseOffset + i;
      segments.push({
        kind: "literal",
        value: text.slice(i, dollar),
        span: makeSegmentSpan(litStart, litEnd, start, text, i),
      });
    }
    let j = dollar + 2;
    let parenDepth = 0;
    let bracketDepth = 0;
    let foundClosing = false;
    while (j < text.length) {
      const ch = text[j]!;
      if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth--;
      else if (ch === "[") bracketDepth++;
      else if (ch === "]") bracketDepth--;
      else if (ch === "}" && parenDepth === 0 && bracketDepth === 0) {
        foundClosing = true;
        const codeStart = baseOffset + dollar;
        const codeEnd = baseOffset + j + 1;
        segments.push({
          kind: "code",
          value: text.slice(dollar + 2, j),
          span: makeSegmentSpan(codeStart, codeEnd, start, text, dollar),
        });
        j++;
        break;
      }
      j++;
    }
    if (!foundClosing) {
      const litStart = baseOffset + dollar;
      const litEnd = baseOffset + text.length;
      segments.push({
        kind: "literal",
        value: text.slice(dollar),
        span: makeSegmentSpan(litStart, litEnd, start, text, dollar),
      });
      break;
    }
    i = j;
  }
  return Object.freeze(segments);
}

export function makeSegmentSpan(
  absStart: number,
  absEnd: number,
  parentLineColStart: { line: number; col: number },
  text: string,
  relOffset: number,
): SourceSpan {
  let line = parentLineColStart.line;
  let col = parentLineColStart.col;
  for (let k = 0; k < relOffset; k++) {
    if (text[k] === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
  }

  let endLine = line;
  let endCol = col;
  for (let k = relOffset; k < relOffset + (absEnd - absStart); k++) {
    if (text[k] === undefined) break;
    if (text[k] === "\n") {
      endLine++;
      endCol = 1;
    } else {
      endCol++;
    }
  }

  return Object.freeze({
    offsets: Object.freeze({ start: absStart, end: absEnd }),
    start: Object.freeze({ line, col }),
    end: Object.freeze({ line: endLine, col: endCol }),
  });
}

export function freezeAttrs(
  attrs: ReadonlyMap<Symbol, AttrValue>,
): ReadonlyMap<Symbol, AttrValue> {
  if (Object.isFrozen(attrs)) return attrs;
  return Object.freeze(new Map(attrs)) as ReadonlyMap<Symbol, AttrValue>;
}

export function mergeAttrs(
  existing: ReadonlyMap<Symbol, AttrValue>,
  extra: Record<Symbol, AttrValue>,
): ReadonlyMap<Symbol, AttrValue> {
  const merged = new Map(existing);
  for (const [k, v] of Object.entries(extra)) {
    merged.set(k as Symbol, v);
  }
  return Object.freeze(merged);
}

export function asCompileBlock(node: QAst): QCompileBlock {
  return node as QCompileBlock;
}
