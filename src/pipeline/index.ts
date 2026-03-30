/**
 * Compile pipeline — produces stable artifacts from source text.
 *
 * Per goal.txt §23, the standard compile pipeline is:
 *
 *   XML source
 *   → parse CST
 *   → lower to QAST           ← parsed AST artifact
 *   → validate
 *   → compile evaluation        ← registers macros/functions/scripts (before expand)
 *   → macro expansion           ← expanded AST artifact (quote/unquote + macro fixpoint)
 *   → normalize                ← normalized AST artifact
 *   → lower to IR              ← Core IR artifact
 */

import {
  type AttrValue,
  QAST_KIND,
  type QAst,
  type Symbol,
} from "../qast/types.js";
import { isXmlSyntaxError, parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import { printSerializedQast } from "../qast/serialize.js";
import { validateQast } from "../validate/index.js";
import { normalizeQast } from "../normalize/index.js";
import { lowerToIr } from "../ir/lower.js";
import { printSerializedIrProgram } from "../ir/serialize.js";
import type {
  PipelineArtifacts,
  PipelineDiagnostic,
  PipelineDiagnosticClass,
  PipelineSourceInput,
} from "../ir/types.js";
import { EvalCodeError } from "../eval/index.js";
import { collectLintDiagnostics } from "./lint.js";
import {
  buildModuleGraphForValidation,
  collectModuleMeta,
  collectTemplateContractDiagnostics,
} from "./module-artifacts.js";
import { expandAst, isMacroExpansionError } from "./expand.js";
import { runCompileEvaluation } from "./compile-env.js";

export type PrintablePipelineArtifact = "expandedAst" | "normalizedAst" | "ir";

const SYNTHETIC_MULTI_FILE_SPAN = Object.freeze({
  offsets: Object.freeze({ start: 0, end: 0 }),
  start: Object.freeze({ line: 1, col: 0 }),
  end: Object.freeze({ line: 1, col: 0 }),
});

function cloneAstWithFreshIds(node: QAst, nextId: { value: number }): QAst {
  const clonedChildren = Object.freeze(
    node.children.map((child) => cloneAstWithFreshIds(child, nextId)),
  );
  return Object.freeze({
    ...node,
    id: nextId.value++,
    children: clonedChildren,
  }) as QAst;
}

function mergeParsedFiles(files: readonly QAst[]): QAst {
  const nextId = { value: 0 };
  const mergedChildren = Object.freeze(
    files.flatMap((file) =>
      ((file.children[0] as QAst | undefined)?.children ?? []).map((child) =>
        cloneAstWithFreshIds(child, nextId),
      ),
    ),
  );
  const emptyAttrs = Object.freeze(new Map<Symbol, AttrValue>());
  const compileBlock = Object.freeze({
    id: nextId.value++,
    kind: QAST_KIND.COMPILE_BLOCK,
    head: QAST_KIND.COMPILE_BLOCK,
    attrs: emptyAttrs,
    children: mergedChildren,
    meta: Object.freeze({
      span: SYNTHETIC_MULTI_FILE_SPAN,
    }),
  }) as QAst;
  return Object.freeze({
    id: nextId.value++,
    kind: QAST_KIND.FILE,
    head: QAST_KIND.FILE,
    attrs: emptyAttrs,
    children: Object.freeze([compileBlock]),
    meta: Object.freeze({
      span: SYNTHETIC_MULTI_FILE_SPAN,
    }),
  }) as QAst;
}

function sortSourceInputs(
  sources: readonly PipelineSourceInput[],
): readonly PipelineSourceInput[] {
  return Object.freeze(
    [...sources].sort((left, right) =>
      left.sourceFile.localeCompare(right.sourceFile),
    ),
  );
}

function attachSourceFile(
  diagnostic: PipelineDiagnostic,
  sourceFile?: string,
): PipelineDiagnostic {
  if (sourceFile === undefined || diagnostic.sourceFile !== undefined) {
    return diagnostic;
  }
  return {
    ...diagnostic,
    sourceFile,
  };
}

export async function compileSource(
  source: string,
  sourcePath?: string,
): Promise<PipelineArtifacts> {
  const diagnostics: PipelineDiagnostic[] = [];
  let cst: ReturnType<typeof parseXml>;
  try {
    cst = parseXml(source);
  } catch (err) {
    diagnostics.push(
      attachSourceFile(diagFromError(err, "error", "syntax_error"), sourcePath),
    );
    return emptyArtifacts(diagnostics, sourcePath);
  }

  let parsedAst: QAst;
  try {
    parsedAst = lowerFile(cst, sourcePath);
  } catch (err) {
    diagnostics.push(
      attachSourceFile(
        diagFromError(err, "error", "compile_error"),
        sourcePath,
      ),
    );
    return emptyArtifacts(diagnostics, sourcePath);
  }

  return compileParsedAst(parsedAst, diagnostics, sourcePath);
}

export async function compileSources(
  sources: readonly PipelineSourceInput[],
): Promise<PipelineArtifacts> {
  const diagnostics: PipelineDiagnostic[] = [];
  const loweredFiles: QAst[] = [];

  for (const input of sortSourceInputs(sources)) {
    let cst: ReturnType<typeof parseXml>;
    try {
      cst = parseXml(input.source);
    } catch (err) {
      diagnostics.push(
        attachSourceFile(
          diagFromError(err, "error", "syntax_error"),
          input.sourceFile,
        ),
      );
      continue;
    }

    try {
      loweredFiles.push(lowerFile(cst, input.sourceFile));
    } catch (err) {
      diagnostics.push(
        attachSourceFile(
          diagFromError(err, "error", "compile_error"),
          input.sourceFile,
        ),
      );
    }
  }

  if (diagnostics.some((diag) => diag.severity === "error")) {
    return emptyArtifacts(diagnostics);
  }

  const parsedAst = mergeParsedFiles(loweredFiles);
  return compileParsedAst(parsedAst, diagnostics);
}

export async function compileSourcesForReplLoad(
  sources: readonly PipelineSourceInput[],
): Promise<PipelineArtifacts> {
  return compileSources(sources);
}

export function printPipelineArtifact(
  artifacts: Pick<PipelineArtifacts, PrintablePipelineArtifact>,
  artifact: PrintablePipelineArtifact,
): string {
  switch (artifact) {
    case "expandedAst":
      if (!artifacts.expandedAst) {
        throw new Error(
          "expandedAst artifact is unavailable because compilation did not reach expansion",
        );
      }
      return printSerializedQast(artifacts.expandedAst as QAst);
    case "normalizedAst":
      if (!artifacts.normalizedAst) {
        throw new Error(
          "normalizedAst artifact is unavailable because compilation did not reach normalization",
        );
      }
      return printSerializedQast(artifacts.normalizedAst as QAst);
    case "ir":
      return printSerializedIrProgram(artifacts.ir);
  }
}

export function diagnosticFromError(
  err: unknown,
  severity: "error" | "warning" | "info",
  diagnosticClass?: PipelineDiagnosticClass,
): PipelineDiagnostic {
  return diagFromError(err, severity, diagnosticClass);
}

async function compileParsedAst(
  parsedAst: QAst,
  diagnostics: PipelineDiagnostic[],
  sourcePath?: string,
): Promise<PipelineArtifacts> {
  const validationErrors = validateQast(parsedAst);
  for (const ve of validationErrors) {
    diagnostics.push({
      message: ve.message,
      severity: ve.severity ?? "error",
      diagnosticClass:
        (ve.severity ?? "error") === "warning"
          ? "lint_warning"
          : "compile_error",
      line: ve.span.line,
      col: ve.span.col,
      offset: ve.span.offset,
      sourceFile: sourcePath,
    });
  }
  if (validationErrors.some((ve) => (ve.severity ?? "error") === "error")) {
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst: null,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleGraph: Object.freeze([]),
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  let compileEnv;
  try {
    compileEnv = await runCompileEvaluation(parsedAst);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst: null,
      compileEnv: null,
      normalizedAst: null,
      ir: [],
      moduleGraph: Object.freeze([]),
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  let expandedAst: QAst;
  try {
    expandedAst = await expandAst(parsedAst, compileEnv);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst: null,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleGraph: Object.freeze([]),
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  const moduleGraph = buildModuleGraphForValidation(
    parsedAst,
    expandedAst,
    compileEnv,
  );

  const expandedValidationErrors = validateQast(expandedAst);
  for (const ve of expandedValidationErrors) {
    diagnostics.push({
      message: ve.message,
      severity: ve.severity ?? "error",
      diagnosticClass:
        (ve.severity ?? "error") === "warning"
          ? "lint_warning"
          : "compile_error",
      line: ve.span.line,
      col: ve.span.col,
      offset: ve.span.offset,
      sourceFile: sourcePath,
    });
  }
  if (
    expandedValidationErrors.some((ve) => (ve.severity ?? "error") === "error")
  ) {
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleGraph,
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  const templateContractDiagnostics =
    collectTemplateContractDiagnostics(expandedAst);
  diagnostics.push(...templateContractDiagnostics);
  if (templateContractDiagnostics.some((diag) => diag.severity === "error")) {
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleGraph,
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  let normalizedAst: QAst;
  try {
    normalizedAst = normalizeQast(expandedAst, compileEnv);
  } catch (err) {
    diagnostics.push(diagFromError(err, "error"));
    return {
      sourceFile: sourcePath,
      parsedAst,
      expandedAst,
      compileEnv,
      normalizedAst: null,
      ir: [],
      moduleGraph,
      moduleMeta: Object.freeze([]),
      diagnostics,
    };
  }

  diagnostics.push(...collectLintDiagnostics(expandedAst, normalizedAst));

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
      moduleGraph,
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
    moduleGraph,
    moduleMeta,
    diagnostics: Object.freeze(diagnostics),
  };
}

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
    moduleGraph: Object.freeze([]),
    moduleMeta: Object.freeze([]),
    diagnostics: Object.freeze(diagnostics),
  };
}

function diagFromError(
  err: unknown,
  severity: "error" | "warning" | "info",
  diagnosticClass?: PipelineDiagnosticClass,
): PipelineDiagnostic {
  const warningClass =
    severity === "warning"
      ? ("lint_warning" as const)
      : ("compile_error" as const);
  if (isMacroExpansionError(err)) {
    return {
      message: err.message,
      severity,
      diagnosticClass: diagnosticClass ?? warningClass,
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
      sourceFile: err.sourceFile,
      expansionChain: err.expansionChain,
    };
  }
  if (err instanceof EvalCodeError) {
    const scriptStack =
      err.scriptStack.length > 0 ? err.scriptStack : undefined;
    return {
      message: err.message,
      severity,
      diagnosticClass:
        diagnosticClass ??
        (scriptStack !== undefined ? "runtime_error" : warningClass),
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
      sourceFile: err.sourceFile,
      scriptId: err.scriptId,
      pc: scriptStack?.at(-1)?.pc,
      callStack: err.callStack,
      scriptStack,
    };
  }
  if (isXmlSyntaxError(err)) {
    return {
      message: err.message,
      severity,
      diagnosticClass: diagnosticClass ?? "compile_error",
      line: err.span.line,
      col: err.span.col,
      offset: err.span.offset,
    };
  }
  if (err !== null && typeof err === "object" && "span" in err) {
    const span = err.span as { line?: number; col?: number; offset?: number };
    const msg = "message" in err ? String(err.message) : "unknown error";
    const sourceFile =
      "sourceFile" in err && typeof err.sourceFile === "string"
        ? err.sourceFile
        : undefined;
    return {
      message: msg,
      severity,
      diagnosticClass: diagnosticClass ?? warningClass,
      line: span?.line ?? 1,
      col: span?.col ?? 1,
      offset: span?.offset ?? 0,
      sourceFile,
    };
  }
  if (err instanceof Error) {
    return {
      message: err.message,
      severity,
      diagnosticClass: diagnosticClass ?? warningClass,
      line: 1,
      col: 1,
      offset: 0,
    };
  }
  return {
    message: String(err),
    severity,
    diagnosticClass: diagnosticClass ?? warningClass,
    line: 1,
    col: 1,
    offset: 0,
  };
}

export { buildModuleGraphForValidation } from "./module-artifacts.js";
export { inspectModulesForRepl } from "./module-artifacts.js";
export { executeCompiledScript } from "./module-artifacts.js";
export { resumeCompiledScriptInput } from "./module-artifacts.js";
export { parseXml } from "../parser/index.js";
export { lowerFile } from "../qast/lower.js";
export { validateQast } from "../validate/index.js";
export { normalizeQast } from "../normalize/index.js";
export { lowerToIr } from "../ir/lower.js";
