import {
  isAst,
  isFunctionRef,
  isList,
  isMap,
  isSaveSafeValue,
  isScriptRef,
  vList,
  vMap,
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

function isSaveJsonRecord(value: SaveJson): value is {
  readonly [key: string]: SaveJson;
} {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function valueFromSaveJson(json: SaveJson, path: string): Value {
  if (
    json === null ||
    typeof json === "boolean" ||
    typeof json === "number" ||
    typeof json === "string"
  ) {
    return json;
  }
  if (Array.isArray(json)) {
    return vList(
      json.map((item, index) => valueFromSaveJson(item, `${path}[${index}]`)),
    );
  }
  if (!isSaveJsonRecord(json)) {
    throw new Error(`[save] expected save-safe value at ${path}`);
  }
  if (json.__type === "map") {
    const rawEntries = json.entries;
    if (!Array.isArray(rawEntries)) {
      throw new Error(`[save] expected map entries array at ${path}.entries`);
    }
    const entries: [Value, Value][] = [];
    for (let i = 0; i < rawEntries.length; i++) {
      const entry = rawEntries[i];
      if (
        !isSaveJsonRecord(entry) ||
        !("key" in entry) ||
        !("value" in entry)
      ) {
        throw new Error(
          `[save] expected map entry object at ${path}.entries[${i}]`,
        );
      }
      entries.push([
        valueFromSaveJson(entry.key, `${path}.entries[${i}].key`),
        valueFromSaveJson(entry.value, `${path}.entries[${i}].value`),
      ]);
    }
    return vMap(entries);
  }
  throw new Error(
    `[save] expected save-safe scalar/list/map value at ${path}; plain JSON objects are reserved for rng_state only`,
  );
}

function restoreValueMap(
  values: Readonly<Record<string, SaveJson>>,
  path: string,
): ReadonlyMap<string, Value> {
  const out = new Map<string, Value>();
  for (const [name, json] of Object.entries(values)) {
    out.set(name, valueFromSaveJson(json, `${path}.${name}`));
  }
  return Object.freeze(out);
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

export function restoreSaveState(save: VmSaveState): VmSerializableState {
  return Object.freeze({
    scriptId: save.script_id,
    pc: save.pc,
    stack: Object.freeze(
      save.stack.map((frame, index) =>
        Object.freeze({
          scriptId: frame.script_id,
          pc: frame.pc,
          temps: restoreValueMap(frame.temps, `stack[${index}].temps`),
        }),
      ),
    ),
    globals: restoreValueMap(save.globals, "globals"),
    temps: restoreValueMap(save.temps, "temps"),
    rngState: save.rng_state,
  });
}
