import type { PipelineDiagnostic } from "../ir/types.js";

export function formatPipelineDiagnostic(
  diagnostic: PipelineDiagnostic,
  fallbackSourceFile?: string,
): string {
  const sourceFile = diagnostic.sourceFile ?? fallbackSourceFile ?? "<memory>";
  return `${sourceFile}:${diagnostic.line}:${diagnostic.col} [${diagnostic.diagnosticClass}] ${diagnostic.severity}: ${diagnostic.message}`;
}
