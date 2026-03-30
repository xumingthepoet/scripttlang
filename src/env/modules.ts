import type { AliasEntry, Env, EnvFrame, ModuleRef } from "./types.js";
import { FRAME_TYPE } from "./types.js";
import { currentFrame } from "./frames.js";

export function getModuleEntry(
  env: Env,
  name: string,
): ModuleRef | AliasEntry | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.modules.has(name)) {
      return frame.modules.get(name);
    }
  }
  return undefined;
}

export function getFrameModuleRef(frame: EnvFrame): ModuleRef | undefined {
  if (frame.frameType !== FRAME_TYPE.MODULE || frame.name === undefined) {
    return undefined;
  }
  const entry = frame.modules.get(frame.name);
  if (entry !== undefined && "node" in entry) {
    return entry;
  }
  return undefined;
}

export function frameDefinesModule(
  frame: EnvFrame,
  moduleName: string,
): boolean {
  const moduleRef = getFrameModuleRef(frame);
  return moduleRef?.absoluteName === moduleName;
}

export function findModuleRef(
  env: Env,
  moduleName: string,
): ModuleRef | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    const entry = frame.modules.get(moduleName);
    if (entry !== undefined && "node" in entry) {
      return entry;
    }
  }
  return undefined;
}

export function lookupModuleName(
  env: Env,
  explicitModuleName?: string,
): string | undefined {
  return explicitModuleName ?? env.currentModule?.absoluteName;
}

export function isFrameVisibleForModuleLookup(
  frame: EnvFrame,
  scopeModuleAbsoluteName: string | undefined,
): boolean {
  const frameModuleRef = getFrameModuleRef(frame);
  if (frameModuleRef === undefined) return true;
  if (!frameModuleRef.absoluteName.includes(".")) return true;
  if (scopeModuleAbsoluteName === undefined) return false;
  return isAncestorModule(frameModuleRef.absoluteName, scopeModuleAbsoluteName);
}

export function isAncestorModule(
  ancestorModuleName: string,
  scopeModuleAbsoluteName: string,
): boolean {
  return (
    ancestorModuleName === scopeModuleAbsoluteName ||
    scopeModuleAbsoluteName.startsWith(ancestorModuleName + ".")
  );
}

export function registerModule(env: Env, ref: ModuleRef): Env {
  const top = currentFrame(env);
  const topModules = new Map(top.modules);
  topModules.set(ref.name, ref);
  const topFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(topModules),
  });

  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = topFrame;

  for (let i = 0; i < newFrames.length; i++) {
    const frame = newFrames[i]!;
    if (frame.frameType !== FRAME_TYPE.FILE) continue;
    const fileModules = new Map(frame.modules);
    fileModules.set(ref.absoluteName, ref);
    newFrames[i] = Object.freeze({
      ...frame,
      modules: Object.freeze(fileModules),
    });
  }

  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function registerAlias(env: Env, as: string, from: string): Env {
  const top = currentFrame(env);
  const entry: AliasEntry = Object.freeze({ as, from });
  const newModules = new Map(top.modules);
  newModules.set(as, entry);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(newModules),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

function resolveModuleInternal(
  env: Env,
  name: string,
  seen: Set<string>,
): string | null | undefined {
  if (seen.has(name)) {
    return null;
  }
  seen.add(name);

  const entry = getModuleEntry(env, name);
  if (entry !== undefined && "from" in entry) {
    const resolved = resolveModuleInternal(env, entry.from, seen);
    if (typeof resolved === "string") {
      return resolved;
    }
    if (resolved === null) {
      return null;
    }

    if (!entry.from.includes(".")) {
      return entry.from;
    }

    return undefined;
  }

  if (/^[A-Z]/.test(name)) {
    const target = getModuleEntry(env, name);
    if (target !== undefined && "node" in target) {
      return target.absoluteName;
    }
  }

  return undefined;
}

export function resolveModule(env: Env, name: string): string | undefined {
  const resolved = resolveModuleInternal(env, name, new Set<string>());
  return typeof resolved === "string" ? resolved : undefined;
}

export function recordUse(env: Env, moduleName: string): Env {
  const top = currentFrame(env);
  const newModules = new Map(top.modules);
  const used: ReadonlySet<string> =
    (newModules.get("__used") as unknown as ReadonlySet<string>) ??
    new Set<string>();
  const newUsed = new Set(used);
  newUsed.add(moduleName);
  newModules.set(
    "__used",
    Object.freeze(newUsed) as unknown as ModuleRef | AliasEntry,
  );
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(newModules),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function getUsedModules(env: Env): Set<string> {
  const result = new Set<string>();
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const used = env.frames[i]!.modules.get("__used") as unknown as
      | ReadonlySet<string>
      | undefined;
    if (used) {
      for (const m of used) result.add(m);
    }
  }
  return result;
}

export function requireModule(env: Env, moduleName: string): Env {
  const top = currentFrame(env);
  const newModules = new Map(top.modules);
  const required: ReadonlySet<string> =
    (newModules.get("__required") as unknown as ReadonlySet<string>) ??
    new Set<string>();
  const newRequired = new Set(required);
  newRequired.add(moduleName);
  newModules.set(
    "__required",
    Object.freeze(newRequired) as unknown as ModuleRef | AliasEntry,
  );
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    modules: Object.freeze(newModules),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function getRequiredModules(env: Env): Set<string> {
  const result = new Set<string>();
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const required = env.frames[i]!.modules.get("__required") as unknown as
      | ReadonlySet<string>
      | undefined;
    if (required) {
      for (const m of required) result.add(m);
    }
  }
  return result;
}
