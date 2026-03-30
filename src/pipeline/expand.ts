import {
  QAST_KIND,
  type QAst,
  isAlias,
  isFunction,
  isImport,
  isMacro,
  isModule,
  isRequire,
  isScript,
  isText,
  isUse,
} from "../qast/types.js";
import {
  getCallableDefiningModule,
  getCallableInModule,
  getModuleEntry,
  recordUse,
  registerAlias,
  registerImportedFunction,
  requireModule,
  setCallerContext,
  setModuleContext,
  setTemp,
} from "../env/index.js";
import {
  evaluate,
  EvalCodeError,
  lowerQuote,
  makeMacroCtx,
} from "../eval/index.js";
import { isSignal, type EvalCtx } from "../eval/types.js";
import { vAst, vString } from "../value/types.js";
import {
  MODULE_REFLECTION_TEMP,
  astEqual,
  buildModuleReflectionValue,
  macroCallSite,
  propagateOuterArgs,
  resolveCallableReference,
  resolveModuleName,
  tagMacroOrigin,
  asAstNode,
} from "./ast-op.js";
import {
  ensureBuiltinModuleLoaded,
  hasBuiltinModuleSource,
  makeExpandCtx,
} from "./compile-env.js";

interface MacroExpansionFrame {
  readonly macroName: string;
  readonly line: number;
  readonly col: number;
  readonly offset: number;
  readonly sourceFile?: string;
}

interface MacroExpansionState {
  remainingMacroSteps: number;
  readonly chain: MacroExpansionFrame[];
}

export interface MacroExpansionErrorShape {
  readonly message: string;
  readonly span: {
    readonly line: number;
    readonly col: number;
    readonly offset: number;
  };
  readonly sourceFile?: string;
  readonly expansionChain: readonly MacroExpansionFrame[];
}

interface DefinitionIdentity {
  readonly key: string;
  readonly name: string;
}

type DirectiveKind = "alias" | "import" | "require" | "use";

export function isMacroExpansionError(
  err: unknown,
): err is MacroExpansionErrorShape {
  return (
    err !== null &&
    typeof err === "object" &&
    "expansionChain" in err &&
    Array.isArray((err as { expansionChain?: unknown }).expansionChain) &&
    "span" in err
  );
}

function macroExpansionFrame(
  macroName: string,
  callNode: QAst,
): MacroExpansionFrame {
  return Object.freeze({
    macroName,
    line: callNode.meta.span.start.line,
    col: callNode.meta.span.start.col,
    offset: callNode.meta.span.offsets.start,
    sourceFile: callNode.meta.sourceFile,
  });
}

function makeMacroExpansionError(
  message: string,
  chain: readonly MacroExpansionFrame[],
): MacroExpansionErrorShape {
  const primary = chain[0];
  const primaryCause = message
    .replace(
      /^\[macro-expand\]\s+expansion failed(?: at call to "[^"]+")?:\s*/u,
      "",
    )
    .trim();
  const formattedMessage = primary
    ? `[macro-expand] expansion failed at call to "${primary.macroName}": ${primaryCause}`
    : `[macro-expand] expansion failed: ${primaryCause}`;
  return {
    message: formattedMessage,
    span: primary
      ? {
          line: primary.line,
          col: primary.col,
          offset: primary.offset,
        }
      : { line: 1, col: 1, offset: 0 },
    sourceFile: primary?.sourceFile,
    expansionChain: Object.freeze([...chain]),
  };
}

function wrapMacroExpansionError(
  err: unknown,
  chain: readonly MacroExpansionFrame[],
): MacroExpansionErrorShape {
  if (isMacroExpansionError(err)) {
    return err;
  }
  if (err instanceof EvalCodeError) {
    return makeMacroExpansionError(err.message, chain);
  }
  if (err !== null && typeof err === "object" && "message" in err) {
    return makeMacroExpansionError(String(err.message), chain);
  }
  return makeMacroExpansionError(String(err), chain);
}

function nodeStartSpan(node: QAst): {
  line: number;
  col: number;
  offset: number;
} {
  return {
    line: node.meta.span.start.line,
    col: node.meta.span.start.col,
    offset: node.meta.span.offsets.start,
  };
}

function throwDirectiveResolutionError(node: QAst, message: string): never {
  throw {
    message,
    span: nodeStartSpan(node),
    sourceFile: node.meta.sourceFile,
  };
}

function formatResolvedModuleTarget(
  rawModuleName: string,
  resolvedModuleName: string,
): string {
  return rawModuleName === resolvedModuleName
    ? `module "${rawModuleName}"`
    : `module "${rawModuleName}" (resolved to "${resolvedModuleName}")`;
}

function moduleRefExists(env: EvalCtx["env"], moduleName: string): boolean {
  const entry = getModuleEntry(env, moduleName);
  return entry !== undefined && "node" in entry;
}

async function resolveDirectiveModuleOrThrow(
  ctx: EvalCtx,
  node: QAst,
  directive: Exclude<DirectiveKind, "alias">,
  rawModuleName: string,
  purpose: string,
): Promise<{ env: EvalCtx["env"]; resolvedModuleName: string }> {
  let env = ctx.env;
  if (hasBuiltinModuleSource(rawModuleName)) {
    env = await ensureBuiltinModuleLoaded(env, rawModuleName);
  }

  const moduleEntry = getModuleEntry(env, rawModuleName);
  const aliasTarget =
    moduleEntry !== undefined && "from" in moduleEntry
      ? moduleEntry.from
      : undefined;
  const resolvedModuleName = resolveModuleName(env, rawModuleName);

  if (resolvedModuleName !== undefined) {
    if (hasBuiltinModuleSource(resolvedModuleName)) {
      env = await ensureBuiltinModuleLoaded(env, resolvedModuleName);
    }
    if (
      hasBuiltinModuleSource(resolvedModuleName) ||
      moduleRefExists(env, resolvedModuleName)
    ) {
      return { env, resolvedModuleName };
    }
  }

  if (aliasTarget !== undefined) {
    throwDirectiveResolutionError(
      node,
      `[alias] failed to resolve alias "${rawModuleName}" -> "${aliasTarget}" ` +
        `while resolving ${purpose}: target module not found or alias chain is cyclic`,
    );
  }

  throwDirectiveResolutionError(
    node,
    `[${directive}] failed to resolve module "${rawModuleName}" while resolving ${purpose}: ` +
      `module not found`,
  );
}

function makeRunawayExpansionError(
  state: MacroExpansionState,
): MacroExpansionErrorShape {
  const chain =
    state.chain.length > 0
      ? state.chain
      : [
          Object.freeze({
            macroName: "<expand>",
            line: 1,
            col: 1,
            offset: 0,
          }),
        ];
  return makeMacroExpansionError(
    `macro expansion exceeded the deterministic step budget before reaching a fixpoint`,
    chain,
  );
}

export async function expandAst(
  root: QAst,
  compileEnv: EvalCtx["env"],
): Promise<QAst> {
  let current = root;
  let ctx = makeExpandCtx(compileEnv);
  const state: MacroExpansionState = {
    remainingMacroSteps: 100,
    chain: [],
  };

  let changed = true;
  let iterations = 0;
  const MAX_ITERATIONS = 100;

  while (changed && iterations < MAX_ITERATIONS) {
    iterations++;
    const prev = current;
    const result = await expandNode(current, ctx, state);
    const expanded = result.nodes.length === 1 ? result.nodes[0]! : current;
    ctx = result.ctx;
    changed = !astEqual(expanded, prev);
    current = expanded;
  }

  if (changed) {
    throw makeRunawayExpansionError(state);
  }

  return current;
}

export async function invokeMacroBody(
  macroNode: QAst,
  macroName: string,
  callNode: QAst,
  macroCtx: EvalCtx,
  state: MacroExpansionState,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  if (state.remainingMacroSteps <= 0) {
    throw makeRunawayExpansionError(state);
  }
  state.remainingMacroSteps--;
  state.chain.push(macroExpansionFrame(macroName, callNode));

  try {
    const bodyChildren =
      macroNode.children.length > 0 &&
      macroNode.children[0]!.kind === QAST_KIND.COMPILE_BLOCK
        ? (macroNode.children[0] as QAst).children
        : macroNode.children;
    const callSite = macroCallSite(callNode);

    let currentCtx = macroCtx;
    const allNodes: QAst[] = [];
    let sawScalarOnlyResult = false;

    for (const child of bodyChildren) {
      const { value: childVal, ctx: childCtx } = await evaluate(
        child,
        currentCtx,
      );
      currentCtx = childCtx;
      const childAst = asAstNode(childVal);
      if (childAst !== undefined) {
        const astNodesToExpand =
          childAst.kind === QAST_KIND.GROUP ? childAst.children : [childAst];
        const { nodes: childNodes, ctx: childCtx2 } = await expandChildren(
          astNodesToExpand,
          childCtx,
          state,
        );
        allNodes.push(
          ...childNodes.map((expandedNode) =>
            tagMacroOrigin(expandedNode, macroName, callSite),
          ),
        );
        currentCtx = childCtx2;
        continue;
      }
      if (childVal !== null) {
        sawScalarOnlyResult = true;
      }
    }

    if (allNodes.length === 0 && sawScalarOnlyResult) {
      throw new Error(
        `Macro "${macroName}" produced values but no AST output. ` +
          `Wrap emitted structure in <quote> or return Ast values from <unquote code="..."/>.`,
      );
    }

    return { nodes: Object.freeze(allNodes), ctx: currentCtx };
  } catch (error) {
    throw wrapMacroExpansionError(error, state.chain);
  } finally {
    state.chain.pop();
  }
}

async function expandNode(
  node: QAst,
  ctx: EvalCtx,
  state: MacroExpansionState,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  if (node.kind === QAST_KIND.QUOTE) {
    const expanded = await lowerQuote(node.children, ctx, node.meta);
    return expandChildren(expanded.children, ctx, state);
  }

  if (node.kind === QAST_KIND.CALL) {
    const scriptName = node.attrs.get("script") as string | undefined;
    const entry =
      scriptName !== undefined
        ? resolveCallableReference(
            ctx.env,
            scriptName,
            ctx._definingModuleRef?.absoluteName,
          )
        : undefined;
    if (entry?.variant === "macro") {
      const macroNode = entry.node;
      const callChildren = node.children;
      let macroCtx = makeMacroCtx(ctx.env, ctx.handlers);
      macroCtx = propagateOuterArgs(ctx, macroCtx) as EvalCtx;

      for (let i = 0; i < callChildren.length; i++) {
        const argNode = callChildren[i]!;
        const argName = `__arg_${i}__` as string;
        macroCtx = {
          ...macroCtx,
          env: setTemp(macroCtx.env, argName, vAst(argNode)),
        };
      }

      const callerSiteExists =
        macroCtx.env.compileTemps.get("__CALLER_SITE__") !== undefined;
      if (!callerSiteExists) {
        macroCtx = {
          ...macroCtx,
          env: setTemp(macroCtx.env, "__CALLER_SITE__", vAst(node)),
        };
      }
      macroCtx = {
        ...macroCtx,
        env: setTemp(macroCtx.env, "__CALL_SITE__", vAst(node)),
      };

      const definingModuleRef = getCallableDefiningModule(ctx.env, entry);
      macroCtx = {
        ...macroCtx,
        env: setCallerContext(macroCtx.env, ctx.env.currentModule),
        _definingModuleRef: definingModuleRef,
      };
      const macroName =
        (macroNode.attrs.get("name") as string | undefined) ??
        scriptName ??
        "<macro>";
      return invokeMacroBody(macroNode, macroName, node, macroCtx, state);
    }
    return { nodes: [node], ctx };
  }

  if (node.kind === QAST_KIND.SCRIPT) {
    const result: QAst[] = [];
    let currentCtx = ctx;
    for (const child of node.children) {
      if (child.kind === QAST_KIND.CALL) {
        const { nodes: expanded, ctx: childCtx } = await expandNode(
          child,
          currentCtx,
          state,
        );
        result.push(...expanded);
        currentCtx = childCtx;
      } else {
        result.push(child);
      }
    }
    const newScript = Object.freeze({
      ...node,
      children: Object.freeze(result),
    }) as QAst;
    return { nodes: [newScript], ctx: currentCtx };
  }

  if (node.kind === QAST_KIND.MACRO) {
    const { nodes: expandedChildren, ctx: childCtx } =
      await expandMacroChildren(node.children, ctx, state);
    const newMacro = Object.freeze({
      ...node,
      children: Object.freeze(expandedChildren),
    }) as QAst;
    return { nodes: [newMacro], ctx: childCtx };
  }

  if (isAlias(node)) {
    const as = node.attrs.get("as") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (as && from) {
      const newEnv = registerAlias(ctx.env, as, from);
      return { nodes: [], ctx: { ...ctx, env: newEnv } };
    }
    return { nodes: [], ctx };
  }

  if (isImport(node)) {
    const fn = node.attrs.get("function") as string | undefined;
    const from = node.attrs.get("from") as string | undefined;
    if (fn && from) {
      const { env: resolvedEnv, resolvedModuleName } =
        await resolveDirectiveModuleOrThrow(
          ctx,
          node,
          "import",
          from,
          `import function "${fn}"`,
        );
      const entry = getCallableInModule(resolvedEnv, resolvedModuleName, fn);
      if (
        entry?.variant === "function" ||
        entry?.variant === "imported_function"
      ) {
        const newEnv = registerImportedFunction(
          resolvedEnv,
          fn,
          fn,
          entry.node,
          resolvedModuleName,
        );
        return { nodes: [], ctx: { ...ctx, env: newEnv } };
      }
      throwDirectiveResolutionError(
        node,
        `[import] failed to resolve function "${fn}" from ` +
          `${formatResolvedModuleTarget(from, resolvedModuleName)}: function not found`,
      );
    }
    return { nodes: [], ctx };
  }

  if (isRequire(node)) {
    const moduleName = node.attrs.get("module") as string | undefined;
    if (moduleName) {
      const { env: resolvedEnv, resolvedModuleName } =
        await resolveDirectiveModuleOrThrow(
          ctx,
          node,
          "require",
          moduleName,
          `require module "${moduleName}"`,
        );
      const newEnv = requireModule(resolvedEnv, resolvedModuleName);
      return { nodes: [], ctx: { ...ctx, env: newEnv } };
    }
    return { nodes: [], ctx };
  }

  if (isUse(node)) {
    const moduleName = node.attrs.get("module") as string | undefined;
    if (!moduleName) {
      return { nodes: [], ctx };
    }

    const { env: resolvedEnv, resolvedModuleName } =
      await resolveDirectiveModuleOrThrow(
        ctx,
        node,
        "use",
        moduleName,
        `use module "${moduleName}"`,
      );
    const afterRequire = requireModule(resolvedEnv, resolvedModuleName);

    const macroEntry = getCallableInModule(
      afterRequire,
      resolvedModuleName,
      "__using__",
    );
    if (!macroEntry || macroEntry.variant !== "macro") {
      throwDirectiveResolutionError(
        node,
        `[use] failed to resolve __using__ macro in ` +
          `${formatResolvedModuleTarget(moduleName, resolvedModuleName)}: macro not found`,
      );
    }

    const optsValue = (node.attrs.get("opts") as string | undefined) ?? "null";

    let macroCtx = makeMacroCtx(afterRequire, ctx.handlers);
    macroCtx = propagateOuterArgs(ctx, macroCtx) as EvalCtx;
    macroCtx = {
      ...macroCtx,
      env: setTemp(macroCtx.env, "__arg_0__", vString(optsValue)),
    };

    macroCtx = {
      ...macroCtx,
      env: setModuleContext(
        setCallerContext(macroCtx.env, ctx.env.currentModule),
        ctx.env.currentModule,
      ),
    };

    const macroNode = macroEntry.node;
    const definingModuleRef = getCallableDefiningModule(
      afterRequire,
      macroEntry,
    );
    const { nodes: allNodes, ctx: currentCtx } = await invokeMacroBody(
      macroNode,
      `${moduleName}.__using__`,
      node,
      {
        ...macroCtx,
        _definingModuleRef: definingModuleRef,
      },
      state,
    );

    const newEnv = recordUse(currentCtx.env, resolvedModuleName);
    return { nodes: Object.freeze(allNodes), ctx: { ...ctx, env: newEnv } };
  }

  if (isModule(node)) {
    const name = (node.attrs.get("name") as string | undefined) ?? "";
    const parentModule = ctx.env.currentModule;
    const absoluteName =
      parentModule !== null ? `${parentModule.absoluteName}.${name}` : name;
    const moduleEntry = getModuleEntry(ctx.env, absoluteName);
    const moduleCtx =
      moduleEntry !== undefined && "node" in moduleEntry
        ? {
            ...ctx,
            env: setModuleContext(ctx.env, moduleEntry),
          }
        : ctx;

    const preExpandedLocalDefinitionKeys = new Set<string>();
    for (const child of node.children) {
      const identity = getDefinitionIdentity(child);
      if (identity !== undefined) {
        preExpandedLocalDefinitionKeys.add(identity.key);
      }
    }

    const result: QAst[] = [];
    let currentCtx = moduleCtx;
    const definitionToInjections = new Map<
      string,
      {
        name: string;
        moduleName: string;
        span: { line: number; col: number; offset: number };
      }[]
    >();

    for (const child of node.children) {
      const reflectionEnv = setTemp(
        currentCtx.env,
        MODULE_REFLECTION_TEMP,
        buildModuleReflectionValue(
          currentCtx.env,
          reflectionVisibleDefinitions(result, child),
        ),
      );
      const { nodes: expanded, ctx: childCtx } = await expandNode(
        child,
        {
          ...currentCtx,
          env: reflectionEnv,
        },
        state,
      );

      if (isUse(child)) {
        const useModuleName =
          (child.attrs.get("module") as string | undefined) ?? "?";
        const useSpanRaw = child.meta.span;
        const useSpan = {
          line: useSpanRaw.start.line,
          col: useSpanRaw.start.col,
          offset: useSpanRaw.offsets.start,
        };
        const filtered = expanded.filter((n) => {
          const identity = getDefinitionIdentity(n);
          return (
            identity === undefined ||
            !preExpandedLocalDefinitionKeys.has(identity.key)
          );
        });

        for (const n of filtered) {
          const identity = getDefinitionIdentity(n);
          if (identity !== undefined) {
            const injections = definitionToInjections.get(identity.key) ?? [];
            if (injections.length > 0) {
              throw {
                message:
                  `conflicting injected definition \`${identity.name}\` from multiple \`use\` expansions; ` +
                  `injected by ${[...injections, { moduleName: useModuleName }].map((i) => `"${i.moduleName}"`).join(", ")} with no local override`,
                span: {
                  line: useSpan.line,
                  col: useSpan.col,
                  offset: useSpan.offset,
                },
              };
            }
            injections.push({
              name: identity.name,
              moduleName: useModuleName,
              span: useSpan,
            });
            definitionToInjections.set(identity.key, injections);
          }
        }

        result.push(...filtered);
        currentCtx = await integrateExpandedModuleNodes(filtered, childCtx);
      } else {
        result.push(...expanded);
        currentCtx = childCtx;
      }
    }
    const newModule = Object.freeze({
      ...node,
      children: Object.freeze(result),
    }) as QAst;
    return {
      nodes: [newModule],
      ctx: {
        ...currentCtx,
        env: setModuleContext(currentCtx.env, parentModule),
      },
    };
  }

  if (node.kind === QAST_KIND.FILE) {
    const [cb] = node.children as readonly [QAst];
    const { nodes: expandedCbArr, ctx: cbCtx } = await expandNode(
      cb,
      ctx,
      state,
    );
    const expandedCb = expandedCbArr[0]!;
    const newFile = Object.freeze({
      ...node,
      children: Object.freeze([expandedCb]),
    }) as QAst;
    return { nodes: [newFile], ctx: cbCtx };
  }

  if (isText(node)) {
    const { nodes: expandedChildren, ctx: childCtx } = await expandChildren(
      node.children,
      ctx,
      state,
    );
    if (
      expandedChildren.length === node.children.length &&
      expandedChildren.every((c, i) => c === node.children[i])
    ) {
      return { nodes: [node], ctx };
    }
    const newNode = Object.freeze({
      ...node,
      children: Object.freeze([...expandedChildren]),
    }) as QAst;
    return { nodes: [newNode], ctx: childCtx };
  }

  const { nodes: expandedChildren, ctx: childCtx } = await expandChildren(
    node.children,
    ctx,
    state,
  );
  const newNode = Object.freeze({
    ...node,
    children: Object.freeze(expandedChildren),
  }) as QAst;
  return { nodes: [newNode], ctx: childCtx };
}

async function expandChildren(
  children: readonly QAst[],
  ctx: EvalCtx,
  state: MacroExpansionState,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  const result: QAst[] = [];
  let currentCtx = ctx;
  for (const child of children) {
    const { nodes, ctx: childCtx } = await expandNode(child, currentCtx, state);
    result.push(...nodes);
    currentCtx = childCtx;
  }
  return { nodes: Object.freeze(result), ctx: currentCtx };
}

async function expandMacroChildren(
  children: readonly QAst[],
  ctx: EvalCtx,
  state: MacroExpansionState,
): Promise<{ nodes: readonly QAst[]; ctx: EvalCtx }> {
  const result: QAst[] = [];
  let currentCtx = ctx;
  for (const child of children) {
    if (child.kind === QAST_KIND.QUOTE || child.kind === QAST_KIND.UNQUOTE) {
      result.push(child);
      continue;
    }
    if (child.kind === QAST_KIND.COMPILE_BLOCK) {
      result.push(child);
      continue;
    }
    if (isAlias(child) || isImport(child) || isRequire(child) || isUse(child)) {
      const { nodes, ctx: childCtx } = await expandNode(
        child,
        currentCtx,
        state,
      );
      result.push(...nodes);
      currentCtx = childCtx;
      continue;
    }

    result.push(child);
  }
  return { nodes: Object.freeze(result), ctx: currentCtx };
}

function getDefinitionIdentity(n: QAst): DefinitionIdentity | undefined {
  const name = (n.attrs.get("name") as string | undefined) ?? undefined;
  if (name === undefined) {
    if (n.kind === QAST_KIND.GROUP && n.children.length > 0) {
      return getDefinitionIdentity(n.children[0]!);
    }
    return undefined;
  }
  if (isFunction(n) || isMacro(n)) {
    return {
      key: `callable:${name}`,
      name,
    };
  }
  if (isScript(n)) {
    return {
      key: `script:${name}`,
      name,
    };
  }
  if (n.kind === QAST_KIND.GROUP && n.children.length > 0) {
    return getDefinitionIdentity(n.children[0]!);
  }
  return undefined;
}

const MODULE_INTEGRATION_NODE_KINDS = new Set<string>([
  QAST_KIND.MODULE,
  QAST_KIND.ATTR,
  QAST_KIND.VAR,
  QAST_KIND.FUNCTION,
  QAST_KIND.MACRO,
  QAST_KIND.SCRIPT,
  QAST_KIND.COMPILE_BLOCK,
  QAST_KIND.TEMP,
  QAST_KIND.CODE,
  QAST_KIND.IF,
  QAST_KIND.WHILE,
  QAST_KIND.FOR_EACH,
  QAST_KIND.BREAK,
  QAST_KIND.CONTINUE,
  QAST_KIND.GROUP,
]);

async function integrateExpandedModuleNodes(
  nodes: readonly QAst[],
  ctx: EvalCtx,
): Promise<EvalCtx> {
  let currentCtx = ctx;
  for (const node of nodes) {
    if (!MODULE_INTEGRATION_NODE_KINDS.has(node.kind)) {
      continue;
    }
    const { value, ctx: nextCtx } = await evaluate(node, currentCtx);
    if (isSignal(value)) {
      throw new Error(
        `[expand] injected <${node.kind}> produced an unexpected control signal during module integration`,
      );
    }
    currentCtx = nextCtx;
  }
  return currentCtx;
}

function reflectionVisibleDefinitions(
  previousNodes: readonly QAst[],
  currentChild: QAst,
): readonly QAst[] {
  const currentIdentity = getDefinitionIdentity(currentChild);
  if (currentIdentity === undefined) return previousNodes;
  return Object.freeze([...previousNodes, currentChild]);
}
