import type { AttrValue, QAst } from "../qast/types.js";
import { isCode } from "../qast/types.js";
import {
  FRAME_TYPE,
  PHASE,
  currentFrame,
  getFunctionLikeCallable,
  getValue,
  moduleRefName,
} from "../env/index.js";
import type { Env } from "../env/types.js";
import type { Value } from "../value/types.js";
import { vNull } from "../value/types.js";
import {
  EvalCodeError,
  buildCallStack,
  buildScriptStack,
  currentScriptId,
} from "./runtime.js";
import type { EvalCtx } from "./types.js";

function parseDeclaredNames(
  raw: AttrValue | undefined,
): ReadonlySet<string> | undefined {
  if (typeof raw !== "string") return undefined;
  return Object.freeze(
    new Set(
      raw
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    ),
  );
}

function collectLocalJsDeclarations(code: string): ReadonlySet<string> {
  const names = new Set<string>();
  const patterns = [
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)/g,
    /\bcatch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code)) !== null) {
      names.add(match[1]!);
    }
  }
  return Object.freeze(names);
}

function extractIdentifierUses(
  code: string,
): ReadonlyArray<{ readonly name: string; readonly isCall: boolean }> {
  const result: Array<{ name: string; isCall: boolean }> = [];
  const seen = new Set<string>();
  const jsKeywords = new Set([
    "async",
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "default",
    "delete",
    "do",
    "else",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "import",
    "in",
    "instanceof",
    "let",
    "new",
    "null",
    "of",
    "return",
    "switch",
    "throw",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "while",
  ]);
  let i = 0;

  while (i < code.length) {
    const ch = code[i]!;

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }

    if (ch === "`") {
      i++;
      while (i < code.length && code[i] !== "`") {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }

    if (
      /\d/.test(ch) ||
      (ch === "." && code[i + 1] !== undefined && /\d/.test(code[i + 1]!))
    ) {
      while (i < code.length && /[0-9._]/.test(code[i]!)) i++;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < code.length && /[A-Za-z0-9_$]/.test(code[j]!)) j++;
      const name = code.slice(i, j);
      if (jsKeywords.has(name)) {
        i = j;
        continue;
      }
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(code[prev]!)) prev--;
      let k = j;
      while (k < code.length && /\s/.test(code[k]!)) k++;
      if (
        code[k] === ":" &&
        (prev < 0 || code[prev] === "{" || code[prev] === ",")
      ) {
        i = k + 1;
        continue;
      }

      const pushUse = (isCall: boolean) => {
        const key = `${name}:${isCall ? "call" : "value"}`;
        if (!seen.has(key)) {
          seen.add(key);
          result.push({ name, isCall });
        }
      };

      if (code[k] === "(") {
        pushUse(true);
        let depth = 1;
        k++;
        while (k < code.length && depth > 0) {
          if (code[k] === "(") depth++;
          else if (code[k] === ")") depth--;
          else if (code[k] === '"' || code[k] === "'") {
            const q = code[k]!;
            k++;
            while (k < code.length && code[k] !== q) {
              if (code[k] === "\\") k++;
              k++;
            }
          }
          k++;
        }
        i = k;
        continue;
      }

      if (code[k] === ".") {
        pushUse(false);
        let dotK = k + 1;
        while (dotK < code.length && /\s/.test(code[dotK]!)) dotK++;
        while (dotK < code.length && /[A-Za-z0-9_$]/.test(code[dotK]!)) dotK++;
        while (dotK < code.length && /\s/.test(code[dotK]!)) dotK++;
        if (code[dotK] === "(") {
          let depth = 1;
          dotK++;
          while (dotK < code.length && depth > 0) {
            if (code[dotK] === "(") depth++;
            else if (code[dotK] === ")") depth--;
            else if (code[dotK] === '"' || code[dotK] === "'") {
              const q = code[dotK]!;
              dotK++;
              while (dotK < code.length && code[dotK] !== q) {
                if (code[dotK] === "\\") dotK++;
                dotK++;
              }
            }
            dotK++;
          }
        }
        i = dotK;
        continue;
      }

      pushUse(false);
      i = j;
      continue;
    }

    i++;
  }

  return Object.freeze(result);
}

function isArgVisible(env: Env, name: string): boolean {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    if (env.frames[i]!.args.has(name)) return true;
  }
  return false;
}

function lookupContextDetail(
  env: Env,
  namespace: "value" | "callable",
  explicitModuleAbsoluteName?: string,
): string {
  const moduleName =
    explicitModuleAbsoluteName ?? moduleRefName(env.currentModule);
  return moduleName === undefined
    ? `looked in the current ${namespace} scope`
    : `looked in the current ${namespace} scope of module "${moduleName}"`;
}

function unresolvedCodeLookupMessage(
  name: string,
  namespace: "variable" | "function",
  env: Env,
  scopeModuleAbsoluteName?: string,
): string {
  const detail = lookupContextDetail(
    env,
    namespace === "variable" ? "value" : "callable",
    scopeModuleAbsoluteName,
  );
  return `unresolved ${namespace} "${name}" in <code>; ${detail}`;
}

function extractReferenceErrorName(err: Error): string | undefined {
  const match = err.message.match(
    /^([A-Za-z_$][A-Za-z0-9_$]*) is not defined$/,
  );
  return match?.[1];
}

function rewriteUnresolvedCodeReferenceError(
  code: string,
  err: unknown,
  env: Env,
  scopeModuleAbsoluteName?: string,
): string | undefined {
  if (!(err instanceof ReferenceError)) return undefined;
  const name = extractReferenceErrorName(err);
  if (!name) return undefined;

  const locals = collectLocalJsDeclarations(code);
  if (locals.has(name) || name in globalThis) return undefined;

  const use = extractIdentifierUses(code).find((entry) => entry.name === name);
  if (use?.isCall) {
    return unresolvedCodeLookupMessage(
      name,
      "function",
      env,
      scopeModuleAbsoluteName,
    );
  }
  return unresolvedCodeLookupMessage(
    name,
    "variable",
    env,
    scopeModuleAbsoluteName,
  );
}

function enforceDeclaredCodeLookups(
  code: string,
  node: QAst,
  env: Env,
  scopeModuleAbsoluteName?: string,
): void {
  if (!isCode(node)) return;

  const declaredVars = parseDeclaredNames(node.attrs.get("vars"));
  const declaredFuncs = parseDeclaredNames(node.attrs.get("funcs"));
  if (declaredVars === undefined && declaredFuncs === undefined) return;

  const locals = collectLocalJsDeclarations(code);
  const uses = extractIdentifierUses(code);

  for (const use of uses) {
    const name = use.name;
    const isGlobal = name in globalThis;
    if (
      locals.has(name) ||
      isGlobal ||
      name === "undefined" ||
      name === "__MODULE__" ||
      name === "__CALLER__" ||
      name === "__module_reflect__" ||
      name === "__ast_op__" ||
      name.startsWith("__arg_")
    ) {
      continue;
    }

    if (use.isCall) {
      const callableVisible =
        getFunctionLikeCallable(env, name, scopeModuleAbsoluteName) !==
        undefined;
      if (
        declaredFuncs !== undefined &&
        declaredFuncs.has(name) &&
        !callableVisible
      ) {
        throw new Error(
          unresolvedCodeLookupMessage(
            name,
            "function",
            env,
            scopeModuleAbsoluteName,
          ),
        );
      }
      if (
        declaredFuncs !== undefined &&
        !declaredFuncs.has(name) &&
        callableVisible
      ) {
        throw new Error(
          `[code] bare function call "${name}()" is visible in scope but missing from funcs on <code>`,
        );
      }
      continue;
    }

    const valueVisible =
      isArgVisible(env, name) || getValue(env, name) !== undefined;
    if (declaredVars !== undefined && declaredVars.has(name) && !valueVisible) {
      throw new Error(
        unresolvedCodeLookupMessage(
          name,
          "variable",
          env,
          scopeModuleAbsoluteName,
        ),
      );
    }
    if (declaredVars !== undefined && !declaredVars.has(name) && valueVisible) {
      throw new Error(
        `[code] bare value reference "${name}" is visible in scope but missing from vars on <code>`,
      );
    }
  }
}

function shouldCollapseCompileCodeError(
  ctx: EvalCtx,
  node: QAst,
  err: unknown,
): boolean {
  if (ctx.phase === PHASE.RUNTIME) return false;
  if (!(err instanceof ReferenceError || err instanceof SyntaxError)) {
    return false;
  }
  if (!isCode(node)) return true;
  if (currentFrame(ctx.env).frameType !== FRAME_TYPE.FUNCTION) {
    return false;
  }
  return (
    parseDeclaredNames(node.attrs.get("vars")) === undefined &&
    parseDeclaredNames(node.attrs.get("funcs")) === undefined
  );
}

function shouldUseAstOpFastPath(code: string): boolean {
  if (!code.startsWith("__ast_op__(")) return false;
  return !/[{}[\]]|=>|;/.test(code);
}

function parseAndDispatchAstOp(
  code: string,
  env: Env,
  astOp: (op: string, args: unknown[], env: Env) => Value | Promise<Value>,
): Value | Promise<Value> {
  const inner = code.slice("__ast_op__(".length, code.lastIndexOf(")"));
  if (inner.length === 0) return vNull();

  let idx = 0;
  while (idx < inner.length && /\s/.test(inner[idx]!)) idx++;
  if (inner[idx] !== '"') return vNull();
  idx++;
  let opEnd = idx;
  while (opEnd < inner.length && inner[opEnd] !== '"') opEnd++;
  const op = inner.slice(idx, opEnd);
  idx = opEnd + 1;

  const args: unknown[] = [];
  while (idx < inner.length) {
    while (idx < inner.length && (/\s/.test(inner[idx]!) || inner[idx] === ","))
      idx++;
    if (idx >= inner.length) break;

    const ch = inner[idx]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      idx++;
      let str = "";
      while (idx < inner.length && inner[idx] !== quote) {
        if (inner[idx] === "\\") {
          idx++;
          if (idx < inner.length) str += inner[idx++];
        } else {
          str += inner[idx++];
        }
      }
      idx++;
      args.push(str);
    } else if (ch === "t" && inner.slice(idx, idx + 4) === "true") {
      args.push(true);
      idx += 4;
    } else if (ch === "f" && inner.slice(idx, idx + 5) === "false") {
      args.push(false);
      idx += 5;
    } else if (ch === "n" && inner.slice(idx, idx + 4) === "null") {
      args.push(null);
      idx += 4;
    } else if (/[-\d]/.test(ch)) {
      let num = "";
      while (idx < inner.length && /[-\d.]/.test(inner[idx]!))
        num += inner[idx++];
      args.push(Number(num));
    } else {
      let ident = "";
      while (idx < inner.length && /[a-zA-Z0-9_]/.test(inner[idx]!))
        ident += inner[idx++];
      if (ident) {
        args.push(ident);
        continue;
      }
      return vNull();
    }
  }

  return astOp(op, args, env);
}

export async function evalCodeWithSpan(
  code: string,
  ctx: EvalCtx,
  node: QAst,
): Promise<Value> {
  try {
    enforceDeclaredCodeLookups(
      code,
      node,
      ctx.env,
      ctx._definingModuleRef?.absoluteName,
    );

    const astOp = ctx.handlers.astOp;
    if (astOp !== undefined && shouldUseAstOpFastPath(code)) {
      const result = parseAndDispatchAstOp(code, ctx.env, astOp);
      return result instanceof Promise ? await result : result;
    }

    const result = ctx.handlers.evalCode(code, ctx.env);
    return result instanceof Promise ? await result : result;
  } catch (err) {
    if (shouldCollapseCompileCodeError(ctx, node, err)) {
      return vNull();
    }
    const line = node.meta.span.start.line;
    const col = node.meta.span.start.col;
    const offset =
      (node.meta.span as { offsets?: { start: number } }).offsets?.start ?? 0;
    const sourceFile = node.meta.sourceFile;
    const scriptId = currentScriptId(ctx.env);
    const callStack = buildCallStack(ctx.env);
    const rewritten = isCode(node)
      ? rewriteUnresolvedCodeReferenceError(
          code,
          err,
          ctx.env,
          ctx._definingModuleRef?.absoluteName,
        )
      : undefined;
    throw new EvalCodeError(
      rewritten ?? (err instanceof Error ? err.message : String(err)),
      { line, col, offset },
      sourceFile,
      scriptId,
      callStack,
      buildScriptStack(ctx),
    );
  }
}
