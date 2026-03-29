import {
  isAst,
  isFunctionRef,
  isList,
  isMap,
  isSaveSafeValue,
  isScriptRef,
  type Value,
} from "../value/types.js";

export type SaveJson =
  | null
  | boolean
  | number
  | string
  | SaveJson[]
  | { readonly [key: string]: SaveJson };

export interface VmStackFrameState {
  readonly scriptId: string;
  readonly pc: number;
  readonly temps: ReadonlyMap<string, Value>;
}

export interface VmSerializableState {
  readonly scriptId: string;
  readonly pc: number;
  readonly stack: readonly VmStackFrameState[];
  readonly globals: ReadonlyMap<string, Value>;
  readonly temps: ReadonlyMap<string, Value>;
  readonly rngState: SaveJson;
  readonly waiting?: unknown;
  readonly inputContext?: unknown;
  readonly hostPayload?: unknown;
}

export interface VmSaveState {
  readonly script_id: string;
  readonly pc: number;
  readonly stack: readonly {
    readonly script_id: string;
    readonly pc: number;
    readonly temps: Readonly<Record<string, SaveJson>>;
  }[];
  readonly globals: Readonly<Record<string, SaveJson>>;
  readonly temps: Readonly<Record<string, SaveJson>>;
  readonly rng_state: SaveJson;
}

function saveJsonFromValue(value: Value): SaveJson | undefined {
  if (!isSaveSafeValue(value)) {
    return undefined;
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (isList(value)) {
    const elements: SaveJson[] = [];
    for (const element of value.elements) {
      const serialized = saveJsonFromValue(element);
      if (serialized === undefined) return undefined;
      elements.push(serialized);
    }
    return Object.freeze(elements);
  }
  if (isMap(value)) {
    const entries: SaveJson[] = [];
    for (let i = 0; i < value.keys.length; i++) {
      const key = saveJsonFromValue(value.keys[i]!);
      const entryValue = saveJsonFromValue(value.values[i]!);
      if (key === undefined || entryValue === undefined) {
        return undefined;
      }
      entries.push(
        Object.freeze({
          key,
          value: entryValue,
        }),
      );
    }
    return Object.freeze({
      __type: "map",
      entries: Object.freeze(entries),
    });
  }
  return undefined;
}

function serializeValueMap(
  values: ReadonlyMap<string, Value>,
): Readonly<Record<string, SaveJson>> {
  const ordered = [...values.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const out: Record<string, SaveJson> = {};
  for (const [name, value] of ordered) {
    if (isFunctionRef(value) || isScriptRef(value) || isAst(value)) {
      continue;
    }
    const serialized = saveJsonFromValue(value);
    if (serialized !== undefined) {
      out[name] = serialized;
    }
  }
  return Object.freeze(out);
}

export function serializeSaveState(state: VmSerializableState): VmSaveState {
  return Object.freeze({
    script_id: state.scriptId,
    pc: state.pc,
    stack: Object.freeze(
      state.stack.map((frame) =>
        Object.freeze({
          script_id: frame.scriptId,
          pc: frame.pc,
          temps: serializeValueMap(frame.temps),
        }),
      ),
    ),
    globals: serializeValueMap(state.globals),
    temps: serializeValueMap(state.temps),
    rng_state: state.rngState,
  });
}
