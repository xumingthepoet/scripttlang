import type { Env } from "../env/index.js";
import { getModuleEntry, resolveModule } from "../env/index.js";
import { QAST_KIND, type QAst, type Symbol } from "../qast/types.js";
import type { Value } from "../value/types.js";
import { isList, isMap, isNull, isString } from "../value/types.js";

let _normalizeEnv: Env | undefined = undefined;
let _inlineSubs: Map<string, string> | null = null;
let _moduleScopeStack: { moduleName: string; attrs: Map<string, string> }[] =
  [];
let _fileLevelAttrs: Map<string, string> = new Map();
let _compileAttrNames: Set<string> = new Set();

export function getNormalizeEnv(): Env | undefined {
  return _normalizeEnv;
}

export function resolveExistingModuleName(
  env: Env,
  rawModuleName: string,
): string | undefined {
  return (
    resolveModule(env, rawModuleName) ??
    (getModuleEntry(env, rawModuleName) !== undefined
      ? rawModuleName
      : undefined)
  );
}

function valueToPlain(v: Value): unknown {
  if (isNull(v)) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v;
  if (isString(v)) return v;
  if (isList(v)) return v.elements.map((e) => valueToPlain(e));
  if (isMap(v)) {
    const obj: Record<string, unknown> = {};
    v.keys.forEach((k, i) => {
      obj[String(valueToPlain(k))] = valueToPlain(v.values[i]!);
    });
    return obj;
  }
  return null;
}

function valueToCodeString(v: Value): string {
  if (isNull(v)) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return String(v);
  if (isString(v)) {
    return JSON.stringify(v);
  }
  if (isList(v)) {
    try {
      return JSON.stringify(valueToPlain(v) as unknown);
    } catch {
      return "[]";
    }
  }
  if (isMap(v)) {
    try {
      return JSON.stringify(valueToPlain(v) as unknown);
    } catch {
      return "{}";
    }
  }
  return "";
}

function substituteIdentifiers(
  code: string,
  subs: Map<string, string>,
): string {
  if (subs.size === 0) return code;

  let result = "";
  let i = 0;
  while (i < code.length) {
    if (/[A-Za-z_$]/.test(code[i]!)) {
      let j = i;
      while (j < code.length && /\w/.test(code[j]!)) j++;
      const name = code.slice(i, j);
      const replacement = subs.get(name);
      if (replacement !== undefined && replacement !== "") {
        result += replacement;
        i = j;
        continue;
      }
    }
    result += code[i]!;
    i++;
  }
  return result;
}

function collectInlineAttrsFromFrame(frame: {
  attrs: ReadonlyMap<string, Value>;
}): Map<string, string> {
  const result = new Map<string, string>();
  for (const [name, value] of frame.attrs) {
    if (_compileAttrNames.has(name)) continue;
    const codeStr = valueToCodeString(value);
    if (codeStr !== "") {
      result.set(name, codeStr);
    }
  }
  return result;
}

function collectFileLevelInlineAttrs(
  env: Env | undefined,
): Map<string, string> {
  if (env === undefined || env.frames.length === 0) return new Map();
  const fileFrame = env.frames[0]!;
  return collectInlineAttrsFromFrame(fileFrame);
}

function collectModuleLevelInlineAttrs(
  env: Env | undefined,
): Map<string, string> {
  if (env === undefined) return new Map();

  for (let fi = env.frames.length - 1; fi >= 0; fi--) {
    const frame = env.frames[fi]!;
    if (frame.frameType === "module") {
      return collectInlineAttrsFromFrame(frame);
    }
    if (frame.frameType === "file") {
      break;
    }
  }
  return new Map();
}

function mergeInlineAttrs(
  fileAttrs: Map<string, string>,
  moduleAttrs: Map<string, string>,
): Map<string, string> {
  const result = new Map(fileAttrs);
  for (const [name, value] of moduleAttrs) {
    result.set(name, value);
  }
  return result;
}

function collectCompileAttrNames(root: QAst): Set<string> {
  const names = new Set<string>();
  const walk = (node: QAst) => {
    if (node.kind === QAST_KIND.ATTR) {
      const mode = node.attrs.get("mode" as Symbol) as string | undefined;
      if (mode === "compile") {
        const name = node.attrs.get("name" as Symbol) as string | undefined;
        if (name) names.add(name);
      }
    } else if (node.kind === QAST_KIND.SCRIPT) {
      return;
    } else {
      for (const child of node.children as QAst[]) {
        walk(child);
      }
    }
  };
  walk(root);
  return names;
}

export function initializeInlineAttrState(root: QAst, compileEnv?: Env): void {
  _normalizeEnv = compileEnv;
  _compileAttrNames = collectCompileAttrNames(root);
  _fileLevelAttrs = collectFileLevelInlineAttrs(compileEnv);
  _moduleScopeStack = [];
  _inlineSubs = _fileLevelAttrs;
}

export function pushModuleScope(
  moduleName: string,
  env: Env | undefined,
): void {
  const moduleAttrs = collectModuleLevelInlineAttrs(env);
  _moduleScopeStack.push({ moduleName, attrs: moduleAttrs });
  _inlineSubs = mergeInlineAttrs(_fileLevelAttrs, moduleAttrs);
}

export function popModuleScope(): void {
  _moduleScopeStack.pop();
  if (_moduleScopeStack.length === 0) {
    _inlineSubs = _fileLevelAttrs;
  } else {
    const top = _moduleScopeStack[_moduleScopeStack.length - 1]!;
    _inlineSubs = mergeInlineAttrs(_fileLevelAttrs, top.attrs);
  }
}

export function substituteInlineAttrIdentifiers(code: string): string {
  return _inlineSubs !== null ? substituteIdentifiers(code, _inlineSubs) : code;
}
