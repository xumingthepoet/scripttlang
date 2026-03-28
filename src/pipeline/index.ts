/**
 * Compile pipeline — produces stable artifacts from source text.
 *
 * Per goal.txt §23, the standard compile pipeline is:
 *
 *   XML source
 *   → parse CST
 *   → lower to QAST           ← parsed AST artifact
 *   → validate
 *   → compile evaluation        ← executes file top-level as compile block
 *   → macro expansion           ← expanded AST artifact (stubbed at this stage)
 *   → normalize                ← normalized AST artifact
 *   → lower to IR              ← Core IR artifact
 *
 * This module exposes a single `compileSource()` function that runs the full
 * pipeline and returns all five artifacts.  Each artifact is stable and
 * reproducible for the same source input.
 *
 * Macro expansion (§20) is not yet implemented; the expanded AST is
 * currently a structural copy of the parsed AST.  The pipeline still
 * produces all artifacts, just with macro expansion as a no-op pass.
 *
 * Design decisions:
 *   - The pipeline is pure: no mutation of input, deterministic output.
 *   - Diagnostics are accumulated at each stage and returned in the result.
 *   - Validation errors are returned as diagnostics (not thrown) so that
 *     callers can inspect partial artifacts even when validation fails.
 *   - Compile evaluation uses the canonical evaluate() core in compile phase.
 */

import { QAST_KIND, type QAst, type Symbol, isModule } from "../qast/types.js";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import { validateQast } from "../validate/index.js";
import { normalizeQast } from "../normalize/index.js";
import { lowerToIr } from "../ir/lower.js";
import type { ModuleMeta } from "../ir/types.js";
import type { PipelineArtifacts, PipelineDiagnostic } from "../ir/types.js";
import { emptyEnv, type Env } from "../env/index.js";
import {
  evaluate,
  makeCompileCtx,
  lowerQuote,
  EvalCodeError,
} from "../eval/index.js";
import type { EvalCtx } from "../eval/types.js";
import { vNull } from "../value/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Macro expansion — quote/unquote evaluation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Expand quote/unquote nodes in a QAST.
 *
 * Per goal.txt §20.4 and Task 26:
 *   - `<quote>` captures its body as AST nodes (quote children become quoted content)
 *   - `<unquote>` inside a quote evaluates its code expression and splices the
 *     result into the quoted AST child list in source order
 *
 * This produces the `expandedAst` artifact: a QAST where `quote` nodes have been
 * replaced by their children (with `unquote` results spliced in at the correct
 * positions in source order).
 *
 * The expand phase uses a compile-capable context with no-op code evaluation
 * (unquote results are escaped as null/code nodes in the no-op case).
 */
async function expandAst(root: QAst): Promise<QAst> {
  const ctx = makeExpandCtx();
  // expandNode returns QAst[] to support quote splice-in.
  // For the root (a FILE), we expect exactly one child (the compile block).
  const result = await expandNode(root, ctx);
  // The root is always a FILE, so result should be a single-element array.
  if (result.length === 1) {
    return result[0]!;
  }
  // Fallback: wrap in a synthetic file node (should not happen in practice).
  return Object.freeze({
    id: root.id,
    kind: QAST_KIND.FILE,
    head: QAST_KIND.FILE,
    attrs: Object.freeze(new Map()),
    children: Object.freeze(result) as readonly QAst[],
    meta: root.meta,
  }) as unknown as QAst;
}

/**
 * Create the evaluation context used during the expand phase.
 * Uses compile capabilities (quote/unquote allowed) with no-op handlers
 * (evalCode returns null, so unquote results are null/code nodes).
 */
function makeExpandCtx(): EvalCtx {
  return makeCompileCtx(emptyEnv(), {
    evalCode: () => vNull(),
    lookupCallable: () => undefined,
    resolveModule: () => undefined,
  });
}

/**
 * Recursively expand a QAST node:
 *   - `quote` node → call lowerQuote, return its children as an array
 *     (unquote results are spliced in at correct source positions)
 *   - Other nodes  → recursively expand children, return single-element array
 *
 * Returns an array to support the splice-in effect: when a quote expands
 * to N children, those N children replace the single quote node in the
 * parent's child list.
 */
async function expandNode(node: QAst, ctx: EvalCtx): Promise<QAst[]> {
  if (node.kind === QAST_KIND.QUOTE) {
    // Evaluate the quote: lowerQuote processes children and splices unquote results.
    // lowerQuote returns a GROUP node whose children are the quoted content.
    // Task 41: pass node.meta so callSite is preserved for diagnostics.
    const expanded = await lowerQuote(node.children, ctx, node.meta);
    // Return the children as an array (quote → multiple nodes splice-in).
    return expandChildren(expanded.children, ctx);
  }

  if (node.kind === QAST_KIND.FILE) {
    // File: expand the compile block child; return as single-element array.
    // The FILE's children is always [compile_block]. We must return a new FILE
    // (with the same id/attrs/meta) containing the expanded compile block.
    const [cb] = node.children as readonly [QAst];
    const expandedCbArr = await expandNode(cb, ctx);
    // expandedCbArr is always a single-element array [expandedCompileBlock].
    // Spread it directly into children (not [...[expandedCb]]).
    const expandedCb = expandedCbArr[0]!;
    return [
      Object.freeze({
        ...node,
        children: Object.freeze([expandedCb]),
      }) as QAst,
    ];
  }

  // All other node kinds: recursively expand children, return as single element.
  const expandedChildren = await expandChildren(node.children, ctx);
  return [
    Object.freeze({
      ...node,
      children: Object.freeze(expandedChildren),
    }) as QAst,
  ];
}

/** Expand children, flattening any quote-splice results (quote → N children). */
async function expandChildren(
  children: readonly QAst[],
  ctx: EvalCtx,
): Promise<QAst[]> {
  const result: QAst[] = [];
  for (const child of children) {
    // expandNode returns QAst[] to support quote splice-in.
    // Flatten the result directly into our parent's children list.
    result.push(...(await expandNode(child, ctx)));
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Module metadata extraction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract module metadata (persist attrs) from a normalized QAST tree.
 *
 * Per goal.txt §24: "attr mode="persist" 以模块元数据形式保留" (persist attrs are
 * retained as module metadata).  This function walks the normalized AST and collects
 * the __meta attribute from every MODULE node, returning a flat array of ModuleMeta
 * records in source-file traversal order.
 *
 * The __meta attribute on each module node was populated by normalizeQast() via
 * collectPersistAttrs(), which accumulates all persist attrs from the module's
 * subtree (including nested modules and compile_blocks) in pre-order traversal order.
 *
 * What is included:
 *   - All modules with at least one persist attr (moduleName + attrs)
 *   - Modules with no persist attrs are excluded (empty array for that module)
 *
 * What is NOT included:
 *   - File-level persist attrs (they are stored in the FILE node's __meta, not a module)
 *   - Modules with no persist attrs anywhere in their subtree
 */
function collectModuleMeta(root: QAst): readonly ModuleMeta[] {
  const result: ModuleMeta[] = [];
  collectModuleMetaImpl(root, result);
  return Object.freeze(result);
}

function collectModuleMetaImpl(node: QAst, out: ModuleMeta[]): void {
  if (isModule(node)) {
    const moduleName =
      (node.attrs.get("name" as Symbol) as string | undefined) ?? "";
    const rawMeta = node.attrs.get("__meta" as Symbol);
    const attrs =
      (rawMeta as readonly { name: string; value: unknown }[] | undefined) ??
      [];
    // Only include modules that actually have persist attrs.
    if (attrs.length > 0) {
      out.push(
        Object.freeze({
          moduleName,
          attrs: Object.freeze([...attrs]),
        }),
      );
    }
    // Recurse into module children to find nested modules.
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  } else if (node.kind === QAST_KIND.FILE) {
    // FILE.__meta is populated by normalizeQast (collectPersistAttrs) and contains
    // the FILE's file-level attrs. We intentionally skip FILE entries here:
    // - File-level metadata is accessible via normalizedAst FILE node's __meta.
    // - Only named MODULEs are included in moduleMeta.
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  } else {
    // For all other node types (compile_block, script, function, etc.): recurse.
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run the full compile pipeline on source text and return all five artifacts.
 *
 * @param source     The XML source text to compile.
 * @param sourcePath Optional source file path (for metadata only).
 * @returns All five pipeline artifacts (parsed AST, expanded AST, compile Env,
 *          normalized AST, IR).
 *
 * The function never throws; all errors are accumulated as diagnostics.
 * If any stage fails, the artifacts up to that point are still returned
 * (with the error recorded in diagnostics).
 */
export async function compileSource(
  source: string,
  sourcePath?: string,
): Promise<PipelineArtifacts> {
  const diagnostics: PipelineDiagnostic[] = [];

  // ── Stage 1: Parse XML → CST ────────────────────────────────────────────
  let cst: ReturnType<typeof parseXml>;
  try {
    cst = parseXml(source);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    // Cannot produce any artifacts without a valid CST.
    return emptyArtifacts(diagnostics, sourcePath);
  }

  // ── Stage 2: Lower CST → QAST (parsed AST) ─────────────────────────────
  let parsedAst: QAst;
  try {
    parsedAst = lowerFile(cst, sourcePath);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst: null,
      expandedAst: null,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 3: Validate QAST ──────────────────────────────────────────────
  const validationErrors = validateQast(parsedAst);
  for (const ve of validationErrors) {
    diagnostics.push({
      message: ve.message,
      severity: ve.severity ?? "error",
      line: ve.span.line,
      col: ve.span.col,
      offset: ve.span.offset,
    });
  }

  // ── Stage 4: Macro expansion (quote/unquote evaluation) ──────────────────
  // Per goal.txt §20.4: <quote> captures its body as AST nodes.
  // Inside a <quote>, <unquote> evaluates its code expression and splices the
  // result into the quoted AST child list in source order.
  // This implements the expand phase of the pipeline, replacing quote nodes
  // with their expanded children (unquote results spliced in source order).
  let expandedAst: QAst;
  try {
    expandedAst = await expandAst(parsedAst);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst: null,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 5: Compile evaluation (execute file top-level as compile block) ─
  // Per goal.txt §7.3 and §10.1: the file top-level is a compile block.
  // Evaluating it registers module/function/macro/script definitions, aliases,
  // imports, requires, and executes compile-time code (temp/attr/code) in
  // sequential visibility order.
  let compileEnv: Env;
  try {
    compileEnv = await runCompileEvaluation(parsedAst);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 6: Normalize AST ──────────────────────────────────────────────
  let normalizedAst: QAst;
  try {
    normalizedAst = normalizeQast(expandedAst);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  // ── Stage 7: Lower to Core IR ──────────────────────────────────────────
  let ir: ReturnType<typeof lowerToIr>;
  try {
    ir = lowerToIr(normalizedAst, sourcePath);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst,
      ir: [],
      moduleMeta: collectModuleMeta(normalizedAst),
      diagnostics,
    };
  }

  const moduleMeta = collectModuleMeta(normalizedAst);

  return {
    sourceFile: sourcePath,
    parsedAst,
    expandedAst,
    compileEnv,
    normalizedAst,
    ir,
    moduleMeta,
    diagnostics: Object.freeze(diagnostics),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Create an empty artifacts object for early-error cases. */
function emptyArtifacts(
  diagnostics: PipelineDiagnostic[],
  sourceFile?: string,
): PipelineArtifacts {
  return {
    sourceFile,
    parsedAst: null,
    expandedAst: null,
    compileEnv: null,
    normalizedAst: null,
    ir: [],
    moduleMeta: Object.freeze([]),
    diagnostics: Object.freeze(diagnostics),
  };
}

/**
 * Execute the file top-level as a compile-time lexical block.
 *
 * Per goal.txt §7.3 and §10.1: the file top-level is a compile block.
 * This step evaluates it using the canonical evaluate() core in compile phase,
 * which:
 *   - Registers module/function/macro/script definitions in the Env
 *   - Registers alias/import/require directives in the Env
 *   - Executes compile-time code (temp/attr/code) in sequential order
 *   - Makes effects of earlier items visible to later items
 *
 * The returned Env carries all compile-time state for use by subsequent passes.
 */
async function runCompileEvaluation(parsedAst: QAst): Promise<Env> {
  const env = emptyEnv();
  const handlers = Object.freeze({
    evalCode: () => vNull(),
    lookupCallable: () => undefined,
    resolveModule: () => undefined,
  });
  const ctx = makeCompileCtx(env, handlers);
  const { ctx: finalCtx } = await evaluate(parsedAst, ctx);
  return finalCtx.env;
}

/** Convert a caught error into a PipelineDiagnostic.
 *  The error may be a CompileError { message, span } plain object (from lower.ts)
 *  or a standard JS Error.  For EvalCodeError (Task 104), also surface the
 *  script id, source file, and call stack for full runtime context. */
function diagFromError(
  err: unknown,
  severity: "error" | "warning" | "info",
): PipelineDiagnostic {
  // Handle EvalCodeError with full script/span/callStack context (Task 104).
  if (err instanceof EvalCodeError) {
    return {
      message: err.message,
      severity,
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
      sourceFile: err.sourceFile,
      scriptId: err.scriptId,
      callStack: err.callStack,
    };
  }
  // Handle CompileError plain objects (thrown by lower.ts)
  if (err !== null && typeof err === "object" && "span" in err) {
    const span = err.span as { line?: number; col?: number; offset?: number };
    const msg = "message" in err ? String(err.message) : "unknown error";
    return {
      message: msg,
      severity,
      line: span?.line ?? 1,
      col: span?.col ?? 1,
      offset: span?.offset ?? 0,
    };
  }
  // Handle standard Error objects
  if (err instanceof Error) {
    return {
      message: err.message,
      severity,
      line: 1,
      col: 1,
      offset: 0,
    };
  }
  // Fallback: stringify the unknown
  return {
    message: String(err),
    severity,
    line: 1,
    col: 1,
    offset: 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Re-exports for convenience
// ─────────────────────────────────────────────────────────────────────────────

export { parseXml } from "../parser/index.js";
export { lowerFile } from "../qast/lower.js";
export { validateQast } from "../validate/index.js";
export { normalizeQast } from "../normalize/index.js";
export { lowerToIr } from "../ir/lower.js";
