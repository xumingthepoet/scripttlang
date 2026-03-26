/**
 * Compile pipeline — produces stable artifacts from source text.
 *
 * Per goal.txt §23, the standard compile pipeline is:
 *
 *   XML source
 *   → parse CST
 *   → lower to QAST           ← parsed AST artifact
 *   → validate
 *   → expand pass              ← expanded AST artifact (stubbed at this stage)
 *   → normalize                ← normalized AST artifact
 *   → lower to IR              ← Core IR artifact
 *
 * This module exposes a single `compileSource()` function that runs the full
 * pipeline and returns all four artifacts.  Each artifact is stable and
 * reproducible for the same source input.
 *
 * Macro expansion (§20) is not yet implemented; the expanded AST is
 * currently a structural copy of the parsed AST.  The pipeline still
 * produces the four artifacts, just with macro expansion as a no-op pass.
 *
 * Design decisions:
 *   - The pipeline is pure: no mutation of input, deterministic output.
 *   - Diagnostics are accumulated at each stage and returned in the result.
 *   - Validation errors are returned as diagnostics (not thrown) so that
 *     callers can inspect partial artifacts even when validation fails.
 */

import type { QAst } from "../qast/types.js";
import { parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import { validateQast } from "../validate/index.js";
import { normalizeQast } from "../normalize/index.js";
import { lowerToIr } from "../ir/lower.js";
import type { PipelineArtifacts, PipelineDiagnostic } from "../ir/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run the full compile pipeline on source text and return all four artifacts.
 *
 * @param source     The XML source text to compile.
 * @param sourcePath Optional source file path (for metadata only).
 * @returns All four pipeline artifacts (parsed AST, expanded AST, normalized AST, IR).
 *
 * The function never throws; all errors are accumulated as diagnostics.
 * If any stage fails, the artifacts up to that point are still returned
 * (with the error recorded in diagnostics).
 */
export function compileSource(
  source: string,
  sourcePath?: string,
): PipelineArtifacts {
  const diagnostics: PipelineDiagnostic[] = [];
  void sourcePath; // Future: attach source path metadata to artifacts

  // ── Stage 1: Parse XML → CST ────────────────────────────────────────────
  let cst: ReturnType<typeof parseXml>;
  try {
    cst = parseXml(source);
  } catch (err) {
    diagnostics.push(
      diagFromError(
        err instanceof Error ? err : new Error(String(err)),
        "error",
      ),
    );
    // Cannot produce any artifacts without a valid CST.
    return emptyArtifacts(diagnostics);
  }

  // ── Stage 2: Lower CST → QAST (parsed AST) ─────────────────────────────
  let parsedAst: QAst;
  try {
    parsedAst = lowerFile(cst);
  } catch (err) {
    diagnostics.push(
      diagFromError(
        err instanceof Error ? err : new Error(String(err)),
        "error",
      ),
    );
    return {
      parsedAst: null,
      expandedAst: null,
      normalizedAst: null,
      ir: [],
      diagnostics,
    };
  }

  // ── Stage 3: Validate QAST ──────────────────────────────────────────────
  const validationErrors = validateQast(parsedAst);
  for (const ve of validationErrors) {
    diagnostics.push({
      message: ve.message,
      severity: "error",
      line: ve.span.line,
      col: ve.span.col,
      offset: ve.span.offset,
    });
  }

  // ── Stage 4: Macro expansion (stubbed) ─────────────────────────────────
  // At this stage, macro expansion is not yet implemented.
  // The expanded AST is a structural copy of the parsed AST.
  // Once macro expansion is implemented, this step will call the macro
  // expander and produce a genuinely transformed AST.
  const expandedAst = parsedAst;

  // ── Stage 5: Normalize AST ──────────────────────────────────────────────
  let normalizedAst: QAst;
  try {
    normalizedAst = normalizeQast(parsedAst);
  } catch (err) {
    diagnostics.push(
      diagFromError(
        err instanceof Error ? err : new Error(String(err)),
        "error",
      ),
    );
    return {
      parsedAst,
      expandedAst,
      normalizedAst: null,
      ir: [],
      diagnostics,
    };
  }

  // ── Stage 6: Lower to Core IR ──────────────────────────────────────────
  let ir: ReturnType<typeof lowerToIr>;
  try {
    ir = lowerToIr(normalizedAst);
  } catch (err) {
    diagnostics.push(
      diagFromError(
        err instanceof Error ? err : new Error(String(err)),
        "error",
      ),
    );
    return {
      parsedAst,
      expandedAst,
      normalizedAst,
      ir: [],
      diagnostics,
    };
  }

  return {
    parsedAst,
    expandedAst,
    normalizedAst,
    ir,
    diagnostics: Object.freeze(diagnostics),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Create an empty artifacts object for early-error cases. */
function emptyArtifacts(diagnostics: PipelineDiagnostic[]): PipelineArtifacts {
  return {
    parsedAst: null,
    expandedAst: null,
    normalizedAst: null,
    ir: [],
    diagnostics: Object.freeze(diagnostics),
  };
}

/** Convert a caught error into a PipelineDiagnostic.
 *  The error may be a CompileError { message, span } plain object (from lower.ts)
 *  or a standard JS Error. */
function diagFromError(
  err: unknown,
  severity: "error" | "warning" | "info",
): PipelineDiagnostic {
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
