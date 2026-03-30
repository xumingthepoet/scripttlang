import type { Value } from "../value/types.js";
import type { Env, EnvFrame, ModuleRef, Phase } from "./types.js";
import { FRAME_TYPE, PHASE } from "./types.js";
import { currentFrame, popFrame, pushFrame } from "./frames.js";
import { registerModule } from "./modules.js";

export function getModuleContext(env: Env): ModuleRef | null {
  return env.currentModule;
}

export function getCallerContext(env: Env): ModuleRef | null {
  return env.caller;
}

export function moduleRefName(ref: ModuleRef | null): string | null {
  return ref?.absoluteName ?? ref?.name ?? null;
}

export function callerRefName(ref: ModuleRef | null): string | null {
  return ref?.absoluteName ?? ref?.name ?? null;
}

export function setModuleContext(env: Env, ref: ModuleRef | null): Env {
  return Object.freeze({
    ...env,
    currentModule: ref,
  });
}

export function setCallerContext(env: Env, ref: ModuleRef | null): Env {
  return Object.freeze({
    ...env,
    caller: ref,
  });
}

export function enterModule(env: Env, moduleRef: ModuleRef): Env {
  const withFrame = pushFrame(env, FRAME_TYPE.MODULE, moduleRef.name);
  const withDef = registerModule(withFrame, moduleRef);
  return setModuleContext(withDef, moduleRef);
}

export function leaveModule(env: Env): Env {
  const popped = popFrame(env);
  let parentModule: ModuleRef | null = null;
  for (let i = popped.frames.length - 1; i >= 0; i--) {
    const f = popped.frames[i]!;
    if (f.frameType === FRAME_TYPE.MODULE && f.name) {
      const entry = f.modules.get(f.name);
      if (entry !== undefined && "node" in entry) {
        parentModule = entry;
        break;
      }
    }
  }
  return Object.freeze({
    ...popped,
    currentModule: parentModule,
  });
}

export function enterFunction(env: Env, name: string): Env {
  return pushFrame(env, FRAME_TYPE.FUNCTION, name);
}

export function enterMacro(env: Env, name: string): Env {
  return pushFrame(env, FRAME_TYPE.MACRO, name);
}

export function enterScript(env: Env, name: string): Env {
  return pushFrame(env, FRAME_TYPE.SCRIPT, name);
}

export function enterLoop(env: Env, name?: string): Env {
  return pushFrame(env, FRAME_TYPE.LOOP, name);
}

export function enterCompileBlock(env: Env): Env {
  const newFrame = pushFrame(env, FRAME_TYPE.COMPILE_BLOCK);
  const newStack = Object.freeze([...env.compileTempsStack, env.compileTemps]);
  return Object.freeze({
    ...newFrame,
    compileTempsStack: newStack,
    compileTemps: Object.freeze(new Map<string, Value>()),
  });
}

export function leaveCompileBlock(env: Env): Env {
  const stack = env.compileTempsStack;
  const restored =
    stack.length > 0 ? stack[stack.length - 1]! : new Map<string, Value>();
  const newStack = Object.freeze(stack.slice(0, -1));
  return Object.freeze({
    ...popFrame(env),
    compileTempsStack: newStack,
    compileTemps: restored,
  });
}

export function envForPhase(env: Env, phase: Phase): Env {
  if (env.phase === phase) return env;
  return Object.freeze({
    ...env,
    phase,
    compileTemps:
      phase === PHASE.RUNTIME
        ? Object.freeze(new Map<string, Value>())
        : env.compileTemps,
  });
}

export function isInsideLoop(env: Env): boolean {
  return env.frames.some((f) => f.frameType === FRAME_TYPE.LOOP);
}

export function getEnclosingLoop(env: Env): EnvFrame | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const f = env.frames[i]!;
    if (f.frameType === FRAME_TYPE.LOOP) return f;
  }
  return undefined;
}

export function frameTypes(env: Env): EnvFrame["frameType"][] {
  return env.frames.map((f) => f.frameType);
}

export function frameDepth(env: Env): number {
  return env.frames.length;
}

export function isEnvFrozen(env: Env): boolean {
  if (!Object.isFrozen(env)) return false;
  if (!Object.isFrozen(env.frames)) return false;
  if (!Object.isFrozen(env.compileTemps)) return false;
  if (!Object.isFrozen(env.compileTempsStack)) return false;
  if (!Object.isFrozen(env.runtimePersistableTemps)) return false;
  for (const ct of env.compileTempsStack) {
    if (!Object.isFrozen(ct)) return false;
  }
  for (const frame of env.frames) {
    if (!Object.isFrozen(frame)) return false;
    if (!Object.isFrozen(frame.temps)) return false;
    if (!Object.isFrozen(frame.args)) return false;
    if (!Object.isFrozen(frame.attrs)) return false;
    if (!Object.isFrozen(frame.vars)) return false;
    if (!Object.isFrozen(frame.locals)) return false;
    if (!Object.isFrozen(frame.imports)) return false;
    if (!Object.isFrozen(frame.modules)) return false;
  }
  return true;
}

export function currentModuleFrame(env: Env): EnvFrame {
  return currentFrame(env);
}
