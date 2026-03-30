import type { Value } from "../value/types.js";
import { isSaveSafeValue } from "../value/types.js";
import type { Env, EnvFrame, FrameType } from "./types.js";
import { FRAME_TYPE, PHASE } from "./types.js";
import { currentFrame } from "./frames.js";
import { frameDefinesModule } from "./modules.js";

function isAttrScope(frameType: FrameType): boolean {
  return frameType === FRAME_TYPE.FILE || frameType === FRAME_TYPE.MODULE;
}

export function getValue(env: Env, name: string): Value | undefined {
  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.temps.has(name)) {
      return frame.temps.get(name);
    }
  }

  if (env.phase !== PHASE.RUNTIME) {
    if (env.compileTemps.has(name)) {
      return env.compileTemps.get(name);
    }
    for (let i = env.compileTempsStack.length - 1; i >= 0; i--) {
      const outer = env.compileTempsStack[i]!;
      if (outer.has(name)) {
        return outer.get(name);
      }
    }
  }

  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (frame.args.has(name)) {
      return frame.args.get(name);
    }
  }

  for (let i = env.frames.length - 1; i >= 0; i--) {
    const frame = env.frames[i]!;
    if (isAttrScope(frame.frameType) && frame.attrs.has(name)) {
      return frame.attrs.get(name);
    }
  }

  if (env.currentModule) {
    for (let i = env.frames.length - 1; i >= 0; i--) {
      const frame = env.frames[i]!;
      if (frameDefinesModule(frame, env.currentModule.absoluteName)) {
        if (frame.vars.has(name)) {
          return frame.vars.get(name);
        }
        break;
      }
    }
  } else {
    const fileFrame = env.frames[0]!;
    if (fileFrame.vars.has(name)) {
      return fileFrame.vars.get(name);
    }
  }

  return undefined;
}

export function setTemp(env: Env, name: string, value: Value): Env {
  if (env.phase === PHASE.COMPILE || env.phase === PHASE.MACRO) {
    const newCompileTemps = new Map(env.compileTemps);
    newCompileTemps.set(name, value);
    return Object.freeze({
      ...env,
      compileTemps: Object.freeze(newCompileTemps),
    });
  }

  const top = currentFrame(env);
  const newTemps = new Map(top.temps);
  newTemps.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    temps: Object.freeze(newTemps),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function setRuntimePersistableTemp(
  env: Env,
  name: string,
  value: Value,
): Env {
  if (!isSaveSafeValue(value)) {
    return env;
  }
  const newMap = new Map(env.runtimePersistableTemps);
  newMap.set(name, value);
  return Object.freeze({
    ...env,
    runtimePersistableTemps: Object.freeze(newMap),
  });
}

export function setArg(env: Env, name: string, value: Value): Env {
  const top = currentFrame(env);
  const newArgs = new Map(top.args);
  newArgs.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    args: Object.freeze(newArgs),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function setAttr(env: Env, name: string, value: Value): Env {
  const top = currentFrame(env);
  if (!isAttrScope(top.frameType)) {
    throw new Error(
      `[env] attr "${name}" cannot be set in ${top.frameType} scope; attrs are only valid in file or module scopes`,
    );
  }
  const newAttrs = new Map(top.attrs);
  newAttrs.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    attrs: Object.freeze(newAttrs),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function setVar(env: Env, name: string, value: Value): Env {
  const top = currentFrame(env);
  const newVars = new Map(top.vars);
  newVars.set(name, value);
  const newFrame: EnvFrame = Object.freeze({
    ...top,
    vars: Object.freeze(newVars),
  });
  const newFrames = [...env.frames];
  newFrames[newFrames.length - 1] = newFrame;
  return Object.freeze({
    ...env,
    frames: Object.freeze(newFrames),
  });
}

export function hasValue(env: Env, name: string): boolean {
  return getValue(env, name) !== undefined;
}
