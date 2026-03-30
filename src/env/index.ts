/**
 * Canonical Env model — public facade.
 *
 * Keep `src/env/index.ts` as the stable import surface while the implementation
 * is split by subsystem:
 *   - hygiene
 *   - frame stack
 *   - values
 *   - callables/scripts
 *   - modules / alias / require / use
 *   - context / phase / scope helpers
 */

import type { Env } from "./types.js";
import {
  CALLABLE_VARIANT,
  emptyEnv,
  FRAME_TYPE,
  makeFrame,
  PHASE,
} from "./types.js";
import {
  getCallable,
  getFunctionLikeCallable,
  getScript,
} from "./callables.js";
import { getModuleEntry } from "./modules.js";
import { getValue } from "./values.js";

export { CALLABLE_VARIANT, emptyEnv, FRAME_TYPE, makeFrame, PHASE };
export type { Env, HygienicId, HygienicKey } from "./types.js";

export * from "./hygiene.js";
export * from "./frames.js";
export * from "./values.js";
export * from "./callables.js";
export * from "./modules.js";
export * from "./context.js";

export function isValueBound(env: Env, name: string): boolean {
  return getValue(env, name) !== undefined;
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

export function isModuleBound(env: Env, name: string): boolean {
  return getModuleEntry(env, name) !== undefined;
}
