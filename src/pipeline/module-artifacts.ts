import {
  QAST_KIND,
  type QAst,
  type Symbol,
  isAlias,
  isAttr,
  isFunction,
  isImport,
  isMacro,
  isModule,
  isRequire,
  isScript,
  isUse,
} from "../qast/types.js";
import {
  getModuleEntry,
  resolveModule,
  setModuleContext,
  type Env,
} from "../env/index.js";
import { executeScript, resumeRuntimeInput } from "../eval/index.js";
import type { EvalCtx, EvalHandlers } from "../eval/types.js";
import type {
  ModuleExportSymbol,
  ModuleGraphDependency,
  ModuleGraphNode,
  ModuleInspection,
  ModuleMeta,
  PipelineArtifacts,
  PipelineDiagnostic,
} from "../ir/types.js";

interface TemplateContractRequirement {
  readonly kind: "hook" | "contract";
  readonly expectedName: string;
  readonly rawValue: string;
  readonly moduleName: string;
  readonly line: number;
  readonly col: number;
  readonly offset: number;
}

export function collectTemplateContractDiagnostics(
  root: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];

  const walkModules = (node: QAst): void => {
    if (isModule(node)) {
      diagnostics.push(...validateTemplateContractsInModule(node));
    }
    for (const child of node.children as QAst[]) {
      walkModules(child);
    }
  };

  walkModules(root);
  return Object.freeze(diagnostics);
}

function validateTemplateContractsInModule(
  moduleNode: QAst,
): readonly PipelineDiagnostic[] {
  const diagnostics: PipelineDiagnostic[] = [];
  const pending: TemplateContractRequirement[] = [];
  const moduleName =
    (moduleNode.attrs.get("name") as string | undefined) ?? "<anonymous>";

  const visit = (node: QAst): void => {
    const requirement = parseTemplateContractRequirement(node, moduleName);
    if (requirement !== undefined) {
      pending.push(requirement);
      return;
    }

    const definitionName =
      (node.attrs.get("name") as string | undefined) ?? undefined;
    if (definitionName !== undefined && (isFunction(node) || isScript(node))) {
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i]!.expectedName === definitionName) {
          pending.splice(i, 1);
        }
      }
      return;
    }

    if (
      node.kind === QAST_KIND.GROUP ||
      node.kind === QAST_KIND.COMPILE_BLOCK
    ) {
      for (const child of node.children as QAst[]) {
        visit(child);
      }
    }
  };

  for (const child of moduleNode.children as QAst[]) {
    if (isModule(child)) {
      continue;
    }
    visit(child);
  }

  for (const requirement of pending) {
    diagnostics.push({
      message:
        `template ${requirement.kind} contract \`${requirement.rawValue}\` ` +
        `in module "${requirement.moduleName}" requires a later local function or script named ` +
        `\`${requirement.expectedName}\``,
      severity: "error",
      diagnosticClass: "compile_error",
      line: requirement.line,
      col: requirement.col,
      offset: requirement.offset,
      sourceFile: moduleNode.meta.sourceFile,
    });
  }

  return Object.freeze(diagnostics);
}

function parseTemplateContractRequirement(
  node: QAst,
  moduleName: string,
): TemplateContractRequirement | undefined {
  if (!isAttr(node)) {
    return undefined;
  }

  const attrName = node.attrs.get("name") as string | undefined;
  const mode = (node.attrs.get("mode") as string | undefined) ?? "persist";
  const rawValue = node.attrs.get("value");
  if (
    mode !== "compile" ||
    (attrName !== "hook" && attrName !== "contract") ||
    typeof rawValue !== "string"
  ) {
    return undefined;
  }

  const expectedName =
    attrName === "hook"
      ? rawValue.trim()
      : (rawValue.split("/", 1)[0]!.split(".").filter(Boolean).at(-1) ?? "");

  if (expectedName.length === 0) {
    return undefined;
  }

  return {
    kind: attrName,
    expectedName,
    rawValue,
    moduleName,
    line: node.meta.span.start.line,
    col: node.meta.span.start.col,
    offset: node.meta.span.offsets.start,
  };
}

export function collectModuleMeta(root: QAst): readonly ModuleMeta[] {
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
    if (attrs.length > 0) {
      out.push(
        Object.freeze({
          moduleName,
          attrs: Object.freeze([...attrs]),
        }),
      );
    }
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  } else if (node.kind === QAST_KIND.FILE) {
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  } else {
    for (const child of node.children) {
      collectModuleMetaImpl(child, out);
    }
  }
}

function collectModuleInspectionExports(
  moduleNode: QAst,
): readonly ModuleExportSymbol[] {
  const exported: ModuleExportSymbol[] = [];
  for (const child of moduleNode.children) {
    const name = child.attrs.get("name" as Symbol) as string | undefined;
    if (!name) continue;
    if (isFunction(child)) {
      exported.push(Object.freeze({ namespace: "function", name }));
      continue;
    }
    if (isMacro(child)) {
      exported.push(Object.freeze({ namespace: "macro", name }));
      continue;
    }
    if (isScript(child)) {
      exported.push(Object.freeze({ namespace: "script", name }));
      continue;
    }
    if (isModule(child)) {
      exported.push(Object.freeze({ namespace: "module", name }));
    }
  }
  return Object.freeze(exported);
}

function collectModuleInspections(
  node: QAst,
  metaByName: ReadonlyMap<string, readonly { name: string; value: unknown }[]>,
  out: ModuleInspection[],
): void {
  if (isModule(node)) {
    const moduleName =
      (node.attrs.get("name" as Symbol) as string | undefined) ?? "";
    out.push(
      Object.freeze({
        moduleName,
        metadata: Object.freeze([...(metaByName.get(moduleName) ?? [])]),
        exports: collectModuleInspectionExports(node),
      }),
    );
  }
  for (const child of node.children) {
    collectModuleInspections(child, metaByName, out);
  }
}

export function inspectModulesForRepl(
  artifacts: PipelineArtifacts,
): readonly ModuleInspection[] {
  const normalizedAst = artifacts.normalizedAst;
  if (!normalizedAst || typeof normalizedAst !== "object") {
    return Object.freeze([]);
  }
  const metaByName = new Map(
    artifacts.moduleMeta.map(
      (entry) => [entry.moduleName, entry.attrs] as const,
    ),
  );
  const result: ModuleInspection[] = [];
  collectModuleInspections(normalizedAst as QAst, metaByName, result);
  return Object.freeze(result);
}

export async function executeCompiledScript(
  artifacts: PipelineArtifacts,
  scriptName: string,
  handlers: EvalHandlers,
) {
  if (
    artifacts.compileEnv === null ||
    typeof artifacts.compileEnv !== "object"
  ) {
    throw new Error(
      `[pipeline] cannot execute script "${scriptName}"; compileEnv is unavailable`,
    );
  }
  return executeScript(artifacts.compileEnv as Env, scriptName, handlers);
}

export async function resumeCompiledScriptInput(
  ctx: EvalCtx,
  hostText: string,
) {
  return resumeRuntimeInput(ctx, hostText);
}

function freezeDependency(
  dependency: ModuleGraphDependency,
): ModuleGraphDependency {
  return Object.freeze(dependency);
}

function collectModuleGraphDependencies(
  moduleNode: QAst,
  compileEnv: Env,
  moduleName: string,
): readonly ModuleGraphDependency[] {
  const entry = getModuleEntry(compileEnv, moduleName);
  const moduleEnv =
    entry && "node" in entry ? setModuleContext(compileEnv, entry) : compileEnv;
  const dependencies: ModuleGraphDependency[] = [];

  for (const child of moduleNode.children) {
    if (isAlias(child)) {
      const rawTarget = child.attrs.get("from") as string | undefined;
      const aliasName = child.attrs.get("as") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "alias",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
          aliasName,
        }),
      );
      continue;
    }
    if (isImport(child)) {
      const rawTarget = child.attrs.get("from") as string | undefined;
      const symbolName = child.attrs.get("function") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "import",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
          symbolName,
        }),
      );
      continue;
    }
    if (isRequire(child)) {
      const rawTarget = child.attrs.get("module") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "require",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
        }),
      );
      continue;
    }
    if (isUse(child)) {
      const rawTarget = child.attrs.get("module") as string | undefined;
      if (!rawTarget) continue;
      dependencies.push(
        freezeDependency({
          kind: "use",
          rawTarget,
          resolvedTarget: resolveModule(moduleEnv, rawTarget) ?? rawTarget,
        }),
      );
    }
  }

  return Object.freeze(dependencies);
}

function collectModuleNodesByAbsoluteName(
  node: QAst,
  parentAbsoluteName: string | null,
  out: Map<string, QAst>,
): void {
  if (isModule(node)) {
    const localName =
      (node.attrs.get("name" as Symbol) as string | undefined) ?? "";
    const moduleName =
      parentAbsoluteName !== null
        ? `${parentAbsoluteName}.${localName}`
        : localName;
    out.set(moduleName, node);
    for (const child of node.children) {
      collectModuleNodesByAbsoluteName(child, moduleName, out);
    }
    return;
  }
  for (const child of node.children) {
    collectModuleNodesByAbsoluteName(child, parentAbsoluteName, out);
  }
}

function collectModuleGraphNodes(
  parsedNode: QAst,
  expandedModules: ReadonlyMap<string, QAst>,
  compileEnv: Env,
  parentAbsoluteName: string | null,
  out: ModuleGraphNode[],
): void {
  let nextParent = parentAbsoluteName;
  if (isModule(parsedNode)) {
    const localName =
      (parsedNode.attrs.get("name" as Symbol) as string | undefined) ?? "";
    const moduleName =
      parentAbsoluteName !== null
        ? `${parentAbsoluteName}.${localName}`
        : localName;
    const expandedNode = expandedModules.get(moduleName) ?? parsedNode;
    out.push(
      Object.freeze({
        moduleName,
        sourceFile: expandedNode.meta.sourceFile,
        exports: collectModuleInspectionExports(expandedNode),
        dependencies: collectModuleGraphDependencies(
          parsedNode,
          compileEnv,
          moduleName,
        ),
      }),
    );
    nextParent = moduleName;
  }
  for (const child of parsedNode.children) {
    collectModuleGraphNodes(
      child,
      expandedModules,
      compileEnv,
      nextParent,
      out,
    );
  }
}

export function buildModuleGraphForValidation(
  parsedAst: QAst,
  expandedAst: QAst,
  compileEnv: Env,
): readonly ModuleGraphNode[] {
  const expandedModules = new Map<string, QAst>();
  collectModuleNodesByAbsoluteName(expandedAst, null, expandedModules);
  const result: ModuleGraphNode[] = [];
  collectModuleGraphNodes(parsedAst, expandedModules, compileEnv, null, result);
  return Object.freeze(result);
}
