import type { QAst } from "../qast/types.js";
import type { CallableEntry, Env, EnvFrame, ModuleRef } from "./types.js";
import { CALLABLE_VARIANT } from "./types.js";
import { currentFrame } from "./frames.js";
import {
  findModuleRef,
  frameDefinesModule,
  getFrameModuleRef,
  lookupModuleName,
  isFrameVisibleForModuleLookup,
  resolveModule,
} from "./modules.js";

export function getCallable(
  env: Env,
  name: string,
  scopeModuleAbsoluteName?: string,
): CallableEntry | undefined {
  const lookupScope = lookupModuleName(env, scopeModuleAbsoluteName);
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (!isFrameVisibleForModuleLookup(frame, lookupScope)) {
      continue;
    }
    const local = frame.locals.get(name);
    if (local !== undefined) return local;
    const imported = frame.imports.get(name);
    if (imported !== undefined) return imported;
  }
  return undefined;
}

export function getFunctionLikeCallable(
  env: Env,
  name: string,
  scopeModuleAbsoluteName?: string,
): CallableEntry | undefined {
  const entry = getCallable(env, name, scopeModuleAbsoluteName);
  if (
    entry?.variant === CALLABLE_VARIANT.FUNCTION ||
    entry?.variant === CALLABLE_VARIANT.IMPORTED_FUNCTION
  ) {
    return entry;
  }
  return undefined;
}

export function getCallableInModule(
  env: Env,
  moduleName: string,
  name: string,
): CallableEntry | undefined {
  const resolvedModule = resolveModule(env, moduleName) ?? moduleName;
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frameDefinesModule(frame, resolvedModule)) {
      const local = frame.locals.get(name);
      if (local !== undefined) return local;
      const imported = frame.imports.get(name);
      if (imported !== undefined) return imported;
      return undefined;
    }
  }
  return undefined;
}

export function getScript(env: Env, name: string): QAst | undefined {
  const lookupScope = lookupModuleName(env);
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (!isFrameVisibleForModuleLookup(frame, lookupScope)) {
      continue;
    }
    const script = frame.scripts.get(name);
    if (script !== undefined) {
      return script;
    }
  }
  return undefined;
}

export function getScriptDefinition(
  env: Env,
  name: string,
): { node: QAst; moduleRef: ModuleRef | null } | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    const script = frame.scripts.get(name);
    if (script !== undefined) {
      return {
        node: script,
        moduleRef: getFrameModuleRef(frame) ?? null,
      };
    }
  }
  return undefined;
}

export function getScriptDefiningModule(
  env: Env,
  scriptNode: QAst,
): ModuleRef | null {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    for (const [, script] of frame.scripts) {
      if (script === scriptNode) {
        return getFrameModuleRef(frame) ?? null;
      }
    }
  }
  return null;
}

export function getCallableDefiningModule(
  env: Env,
  entry: CallableEntry,
): ModuleRef | null {
  if (entry.importedFrom !== undefined) {
    const resolved =
      resolveModule(env, entry.importedFrom) ?? entry.importedFrom;
    return findModuleRef(env, resolved) ?? null;
  }

  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    for (const [, candidate] of frame.locals) {
      if (candidate === entry) {
        return getFrameModuleRef(frame) ?? null;
      }
    }
  }

  return null;
}

export function registerCallable(
  env: Env,
  variant: CallableEntry["variant"],
  name: string,
  node: CallableEntry["node"],
  importedFrom?: string,
): Env {
  const top = currentFrame(env);
  const entry: CallableEntry = Object.freeze({
    variant,
    node,
    ...(importedFrom !== undefined ? { importedFrom } : {}),
  });
  const newLocals = new Map(top.locals);
  newLocals.set(name, entry);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    locals: Object.freeze(newLocals),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function registerFunction(
  env: Env,
  name: string,
  node: CallableEntry["node"],
): Env {
  return registerCallable(env, CALLABLE_VARIANT.FUNCTION, name, node);
}

export function registerMacro(
  env: Env,
  name: string,
  node: CallableEntry["node"],
): Env {
  return registerCallable(env, CALLABLE_VARIANT.MACRO, name, node);
}

export function registerScript(env: Env, name: string, node: QAst): Env {
  const top = currentFrame(env);
  const newScripts = new Map(top.scripts);
  newScripts.set(name, node);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    scripts: Object.freeze(newScripts),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function registerImportedFunction(
  env: Env,
  localName: string,
  remoteName: string,
  node: CallableEntry["node"],
  importedFrom: string,
): Env {
  const top = currentFrame(env);
  const entry: CallableEntry = Object.freeze({
    variant: CALLABLE_VARIANT.IMPORTED_FUNCTION,
    node,
    importedFrom,
  });
  const newImports = new Map(top.imports);
  newImports.set(localName, entry);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    imports: Object.freeze(newImports),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function isCallableBound(env: Env, name: string): boolean {
  return getCallable(env, name) !== undefined;
}

export function isFunctionLikeCallableBound(env: Env, name: string): boolean {
  return getFunctionLikeCallable(env, name) !== undefined;
}

export function isScriptBound(env: Env, name: string): boolean {
  return getScript(env, name) !== undefined;
}
