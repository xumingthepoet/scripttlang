import type { Env, EnvFrame, FrameType } from "./types.js";
import { makeFrame } from "./types.js";

export function pushFrame(env: Env, frameType: FrameType, name?: string): Env {
  const frame = makeFrame(frameType, name);
  return Object.freeze({
    ...env,
    frames: Object.freeze([...env.frames, frame]),
  });
}

export function popFrame(env: Env): Env {
  if (env.frames.length <= 1) {
    throw new Error("Cannot pop the root file-level frame");
  }
  return Object.freeze({
    ...env,
    frames: Object.freeze(env.frames.slice(0, -1)),
  });
}

export function currentFrame(env: Env): EnvFrame {
  return env.frames[env.frames.length - 1] ?? env.frames[0]!;
}
