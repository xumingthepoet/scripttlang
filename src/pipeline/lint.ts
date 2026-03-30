import {
  QAST_KIND,
  type QAst,
  type QAstKind,
  isModule,
  isScript,
} from "../qast/types.js";
import {
  canonicalizeDeclaredNameList,
  canonicalizeXmlFriendlyCodeSurface,
} from "../normalize/index.js";
import type {
  PipelineDiagnostic,
  PipelineDiagnosticClass,
} from "../ir/types.js";

function isSourceAuthoredNode(node: QAst): boolean {
  return node.meta.origin === undefined || node.meta.origin._tag === "source";
}

function warningDiagnosticForNode(
  node: QAst,
  message: string,
  diagnosticClass: Extract<
    PipelineDiagnosticClass,
    "lint_warning" | "style_hint"
  > = "lint_warning",
): PipelineDiagnostic {
  return {
    message,
    severity: "warning",
    diagnosticClass,
    line: node.meta.span.start.line,
    col: node.meta.span.start.col,
    offset: node.meta.span.offsets.start,
    sourceFile: node.meta.sourceFile,
  };
}

function collectCodeStyleLintDiagnostics(
  root: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];

  const visit = (node: QAst): void => {
    if (isSourceAuthoredNode(node)) {
      const surfaces: Array<{
        text: string;
        canonicalize: (text: string) => string;
        message: string;
      }> = [];
      switch (node.kind) {
        case QAST_KIND.CODE: {
          const text = node.attrs.get("text") as string | undefined;
          if (text !== undefined) {
            surfaces.push({
              text,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> text is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          const vars = node.attrs.get("vars") as string | undefined;
          if (vars !== undefined) {
            surfaces.push({
              text: vars,
              canonicalize: canonicalizeDeclaredNameList,
              message: `[lint] <${node.kind}> vars should use canonical explicit-name formatting (comma-separated names without extra spaces)`,
            });
          }
          const funcs = node.attrs.get("funcs") as string | undefined;
          if (funcs !== undefined) {
            surfaces.push({
              text: funcs,
              canonicalize: canonicalizeDeclaredNameList,
              message: `[lint] <${node.kind}> funcs should use canonical explicit-name formatting (comma-separated names without extra spaces)`,
            });
          }
          break;
        }
        case QAST_KIND.FUNCTION: {
          const body = node.children[0]?.attrs.get("text") as
            | string
            | undefined;
          if (body !== undefined) {
            surfaces.push({
              text: body,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> body is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.IF:
        case QAST_KIND.WHILE: {
          const when = node.attrs.get("when") as string | undefined;
          if (when !== undefined) {
            surfaces.push({
              text: when,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> when is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.FOR_EACH: {
          const from = node.attrs.get("from") as string | undefined;
          if (from !== undefined) {
            surfaces.push({
              text: from,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> from is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.RETURN: {
          const code = node.attrs.get("code") as string | undefined;
          if (code !== undefined) {
            surfaces.push({
              text: code,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> code is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
        case QAST_KIND.INPUT: {
          const transform = node.attrs.get("transform") as string | undefined;
          if (transform !== undefined) {
            surfaces.push({
              text: transform,
              canonicalize: canonicalizeXmlFriendlyCodeSurface,
              message: `[lint] <${node.kind}> transform is not in canonical XML-friendly code style; prefer LT/LTE/AND aliases in authored source`,
            });
          }
          break;
        }
      }

      for (const surface of surfaces) {
        if (surface.canonicalize(surface.text) !== surface.text) {
          diagnostics.push(
            warningDiagnosticForNode(node, surface.message, "style_hint"),
          );
        }
      }
    }

    for (const child of node.children) {
      visit(child);
    }
  };

  visit(root);
  return Object.freeze(diagnostics);
}

function collectControlFlowLintDiagnostics(
  root: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];

  const visit = (
    node: QAst,
    currentModule: string | null,
    currentScript: string | null,
  ): void => {
    let nextModule = currentModule;
    let nextScript = currentScript;

    if (isModule(node)) {
      nextModule = (node.attrs.get("name") as string | undefined) ?? null;
      nextScript = null;
    } else if (isScript(node)) {
      nextScript = (node.attrs.get("name") as string | undefined) ?? null;
    }

    if (
      node.kind === QAST_KIND.GROUP &&
      isSourceAuthoredNode(node) &&
      node.children.length <= 1
    ) {
      diagnostics.push(
        warningDiagnosticForNode(
          node,
          `[lint] handwritten <group> with ${node.children.length === 0 ? "no children" : "a single child"} is usually redundant; inline the child sequence directly`,
        ),
      );
    }

    if (node.kind === QAST_KIND.GOTO && nextScript !== null) {
      const target = (node.attrs.get("script") as string | undefined) ?? "";
      const bareTarget = target.startsWith("@") ? target.slice(1) : target;
      const qualifiedCurrent =
        nextModule !== null ? `${nextModule}.${nextScript}` : nextScript;
      if (bareTarget === nextScript || bareTarget === qualifiedCurrent) {
        diagnostics.push(
          warningDiagnosticForNode(
            node,
            `[lint] suspicious <goto> target "${target}"; it jumps to the current script`,
          ),
        );
      }
    }

    const terminators = new Set<QAstKind>([
      QAST_KIND.GOTO,
      QAST_KIND.RETURN,
      QAST_KIND.END,
    ]);
    let terminator: QAst | null = null;
    node.children.forEach((child, index) => {
      if (child.kind === QAST_KIND.END && index < node.children.length - 1) {
        diagnostics.push(
          warningDiagnosticForNode(
            child,
            `[lint] suspicious <end> before the end of the enclosing sequence; later nodes are unreachable`,
          ),
        );
      }
      if (terminator !== null) {
        diagnostics.push(
          warningDiagnosticForNode(
            child,
            `[lint] unreachable <${child.kind}> after <${terminator.kind}> in the same sequence`,
          ),
        );
      } else if (terminators.has(child.kind)) {
        terminator = child;
      }
    });

    for (const child of node.children) {
      visit(child, nextModule, nextScript);
    }
  };

  visit(root, null, null);
  return Object.freeze(diagnostics);
}

export function collectLintDiagnostics(
  expandedAst: QAst,
  normalizedAst: QAst,
): readonly PipelineDiagnostic[] {
  return Object.freeze([
    ...collectCodeStyleLintDiagnostics(expandedAst),
    ...collectControlFlowLintDiagnostics(normalizedAst),
  ]);
}
