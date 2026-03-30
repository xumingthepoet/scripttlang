import type {
  AttrValue,
  OriginCompiler,
  QAst,
  QMeta,
  Symbol,
} from "../qast/types.js";
import {
  QAST_KIND,
  isUnquote,
  makeQFRef,
  makeQScriptRef,
} from "../qast/types.js";
import {
  callerRefName,
  getCallerContext,
  getValue,
  moduleRefName,
} from "../env/index.js";
import type { Value } from "../value/types.js";
import { vNull, vString } from "../value/types.js";
import { evalCodeWithSpan } from "./code-resolution.js";
import { hasRegisteredJsHelperCall, invokeJsHelper } from "./js-helpers.js";
import type { EvalCtx } from "./types.js";

function extractCallSite(meta: QMeta):
  | {
      line: number;
      col: number;
      offset: number;
    }
  | undefined {
  const offsets = (meta.span as { offsets?: { start: number } }).offsets;
  if (!offsets) return undefined;
  return {
    line: meta.span.start.line,
    col: meta.span.start.col,
    offset: offsets.start,
  };
}

export async function lowerQuote(
  children: readonly QAst[],
  ctx: EvalCtx,
  quoteMeta: QMeta,
): Promise<QAst> {
  const result: QAst[] = [];
  let nextId = 0;
  const callSite = extractCallSite(quoteMeta);

  for (const child of children) {
    const processed = await lowerQuoteNode(child, ctx, nextId, callSite);
    nextId = processed.nextId;
    result.push(...processed.nodes);
  }

  const quoteSpan =
    children.length > 0
      ? children[0]!.meta.span
      : {
          start: { line: 0, col: 0 },
          end: { line: 0, col: 0 },
          offsets: { start: 0, end: 0 },
        };

  return Object.freeze({
    id: nextId,
    kind: QAST_KIND.GROUP,
    head: QAST_KIND.GROUP,
    attrs: Object.freeze(new Map()) as ReadonlyMap<Symbol, AttrValue>,
    children: Object.freeze(result) as readonly QAst[],
    meta: Object.freeze({
      span: quoteSpan,
      sourceFile: quoteMeta.sourceFile,
      origin: { _tag: "compiler" as const, reason: "quote", callSite },
    }),
  }) as QAst;
}

async function lowerQuoteNode(
  node: QAst,
  ctx: EvalCtx,
  startId: number,
  callSite: { line: number; col: number; offset: number } | undefined,
): Promise<{ nodes: readonly QAst[]; nextId: number }> {
  if (isUnquote(node)) {
    const code = (node.attrs.get("code") as string | undefined) ?? "null";
    let value: Value;
    const argMatch = code.match(/^__arg_(\d+)__$/);
    if (argMatch !== null) {
      const argName = code as string;
      const bound = getValue(ctx.env, argName);
      value = bound !== undefined && bound !== null ? bound : vNull();
    } else if (code === "__CALLER__") {
      const caller = getCallerContext(ctx.env);
      const callerName = callerRefName(caller);
      value = vString(callerName ?? "null");
    } else if (code === "__MODULE__") {
      const moduleName = moduleRefName(ctx.env.currentModule);
      value = vString(moduleName ?? "null");
    } else {
      if (
        code.startsWith("__") &&
        !code.startsWith("__ast_op__(") &&
        hasRegisteredJsHelperCall(code)
      ) {
        value = await invokeJsHelper(code, ctx, node.meta, evalCodeWithSpan);
      } else {
        value = await evalCodeWithSpan(code, ctx, node);
      }
    }
    const astNodes = escapeToAst(value, node.meta, startId, callSite);
    return {
      nodes: Object.freeze(astNodes as QAst[]),
      nextId: startId + astNodes.length,
    };
  }

  const newId = startId + 1;
  const childResults: QAst[] = [];
  let nextId = newId + 1;
  for (const child of node.children) {
    const childProcessed = await lowerQuoteNode(child, ctx, nextId, callSite);
    childResults.push(...childProcessed.nodes);
    nextId = childProcessed.nextId;
  }

  return {
    nodes: Object.freeze([
      Object.freeze({
        id: newId,
        kind: node.kind,
        head: node.head,
        attrs: node.attrs,
        children: Object.freeze(childResults),
        meta: Object.freeze({
          span: node.meta.span,
          sourceFile: node.meta.sourceFile,
          origin: { _tag: "compiler" as const, reason: "quote", callSite },
        }),
      }) as QAst,
    ]),
    nextId,
  };
}

export function escapeToAst(
  value: Value,
  meta: {
    span: {
      start: { line: number; col: number };
      end: { line: number; col: number };
      offsets: { start: number; end: number };
    };
    sourceFile?: string;
  },
  startId: number,
  callSite?: { line: number; col: number; offset: number },
): QAst[] {
  if (value === null) {
    return [_makeEscapeNode(startId, "null", meta, callSite)];
  }
  if (typeof value === "boolean") {
    return [_makeEscapeNode(startId, String(value), meta, callSite)];
  }
  if (typeof value === "number") {
    return [_makeEscapeNode(startId, String(value), meta, callSite)];
  }
  if (typeof value === "string") {
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return [_makeEscapeNode(startId, `"${escaped}"`, meta, callSite)];
  }

  if (typeof value === "object" && "type" in value) {
    const obj = value as { type: string };
    if (obj.type === "list") {
      const lst = value as { elements: readonly Value[] };
      const items = lst.elements.map((v) => {
        const nodes = escapeToAst(v, meta, 0, callSite);
        return (nodes[0]!.attrs.get("text" as Symbol) as string) ?? "null";
      });
      return [
        _makeEscapeNode(startId, `[${items.join(", ")}]`, meta, callSite),
      ];
    }
    if (obj.type === "map") {
      const mp = value as { keys: readonly Value[]; values: readonly Value[] };
      const entries: string[] = [];
      for (let i = 0; i < mp.keys.length; i++) {
        const keyNodes = escapeToAst(mp.keys[i]!, meta, 0, callSite);
        const valNodes = escapeToAst(mp.values[i]!, meta, 0, callSite);
        const keyText =
          (keyNodes[0]!.attrs.get("text" as Symbol) as string) ?? "null";
        const valText =
          (valNodes[0]!.attrs.get("text" as Symbol) as string) ?? "null";
        entries.push(`[${keyText}, ${valText}]`);
      }
      return [
        _makeEscapeNode(
          startId,
          `new Map([${entries.join(", ")}])`,
          meta,
          callSite,
        ),
      ];
    }
    if (obj.type === "function_ref") {
      const fn = value as { module: string; name: string };
      const origin: OriginCompiler = {
        _tag: "compiler",
        reason: "escape",
        callSite,
      };
      return [
        makeQFRef(
          startId,
          `${fn.module}.${fn.name}`,
          meta.span,
          meta.sourceFile,
          origin,
        ),
      ];
    }
    if (obj.type === "script_ref") {
      const sr = value as { module: string; name: string };
      const origin: OriginCompiler = {
        _tag: "compiler",
        reason: "escape",
        callSite,
      };
      return [
        makeQScriptRef(
          startId,
          `${sr.module}.${sr.name}`,
          meta.span,
          meta.sourceFile,
          origin,
        ),
      ];
    }
  }

  if (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "kind" in value
  ) {
    return [value as QAst];
  }

  return [_makeEscapeNode(startId, "null", meta, callSite)];
}

function _makeEscapeNode(
  id: number,
  text: string,
  meta: {
    span: {
      start: { line: number; col: number };
      end: { line: number; col: number };
      offsets: { start: number; end: number };
    };
    sourceFile?: string;
  },
  callSite: { line: number; col: number; offset: number } | undefined,
): QAst {
  const textAttrs: Record<Symbol, AttrValue> = { text };
  return Object.freeze({
    id,
    kind: QAST_KIND.CODE,
    head: QAST_KIND.CODE,
    attrs: Object.freeze(
      Object.freeze(
        new Map(Object.entries(textAttrs) as [Symbol, AttrValue][]),
      ),
    ) as ReadonlyMap<Symbol, AttrValue> & {
      get(k: "text"): string | undefined;
    },
    children: Object.freeze([]) as readonly QAst[],
    meta: Object.freeze({
      span: meta.span,
      sourceFile: meta.sourceFile,
      origin: { _tag: "compiler" as const, reason: "escape", callSite },
    }),
  }) as QAst;
}
