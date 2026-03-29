import type { VmSaveState, SaveJson } from "./save.js";
import type {
  IrInstruction,
  IrSpan,
  IrTextSegment,
  ScriptUnit,
} from "./types.js";

export interface SerializedIrProgram {
  readonly version: 1;
  readonly scripts: readonly SerializedScriptUnit[];
}

export interface SerializedScriptUnit {
  readonly name: string;
  readonly varNames: readonly string[];
  readonly instructions: readonly SerializedIrInstruction[];
}

export type SerializedIrInstruction =
  | {
      readonly kind: string;
      readonly id: number;
      readonly span: SerializedIrSpan;
    }
  | {
      readonly kind: "text";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly segments: readonly SerializedIrTextSegment[];
      readonly text: string;
      readonly interpolations: readonly string[];
      readonly tag: string | null;
    }
  | {
      readonly kind: "input";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly bind: string;
      readonly prompt: string;
      readonly transform: string | null;
    }
  | {
      readonly kind: "call" | "goto";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly script: string;
    }
  | {
      readonly kind: "return";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly code: string | null;
    }
  | {
      readonly kind: "temp";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly name: string;
    }
  | {
      readonly kind: "set_temp" | "code";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly code: string;
      readonly name?: string;
    }
  | {
      readonly kind: "if";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly when: string;
      readonly falseLabel: number;
    }
  | {
      readonly kind: "while";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly when: string;
      readonly exitLabel: number;
    }
  | {
      readonly kind: "for_each";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly as: string;
      readonly from: string;
      readonly exitLabel: number;
    }
  | {
      readonly kind: "break" | "continue";
      readonly id: number;
      readonly span: SerializedIrSpan;
      readonly label: string | null;
    };

export interface SerializedIrSpan {
  readonly line: number;
  readonly col: number;
  readonly offset: number;
}

export type SerializedIrTextSegment =
  | {
      readonly kind: "literal";
      readonly span: SerializedIrSpan;
      readonly text: string;
    }
  | {
      readonly kind: "interpolation";
      readonly span: SerializedIrSpan;
      readonly code: string;
    };

export interface SerializedRuntimeSaveState {
  readonly version: 1;
  readonly script_id: string;
  readonly pc: number;
  readonly stack: readonly {
    readonly script_id: string;
    readonly pc: number;
    readonly temps: Readonly<Record<string, SerializedSaveJson>>;
  }[];
  readonly globals: Readonly<Record<string, SerializedSaveJson>>;
  readonly temps: Readonly<Record<string, SerializedSaveJson>>;
  readonly rng_state: SerializedSaveJson;
}

export type SerializedSaveJson =
  | null
  | boolean
  | number
  | string
  | readonly SerializedSaveJson[]
  | { readonly [key: string]: SerializedSaveJson };

function serializeSpan(span: IrSpan): SerializedIrSpan {
  return Object.freeze({
    line: span.line,
    col: span.col,
    offset: span.offset,
  });
}

function serializeTextSegment(segment: IrTextSegment): SerializedIrTextSegment {
  if (segment.kind === "literal") {
    return Object.freeze({
      kind: "literal",
      span: serializeSpan(segment.span),
      text: segment.text,
    });
  }
  return Object.freeze({
    kind: "interpolation",
    span: serializeSpan(segment.span),
    code: segment.code,
  });
}

function serializeInstruction(instr: IrInstruction): SerializedIrInstruction {
  const base = {
    kind: instr.kind,
    id: instr.id,
    span: serializeSpan(instr.span),
  } as const;

  switch (instr.kind) {
    case "text":
      return Object.freeze({
        ...base,
        segments: Object.freeze(instr.segments.map(serializeTextSegment)),
        text: instr.text,
        interpolations: Object.freeze([...instr.interpolations]),
        tag: instr.tag,
      });
    case "input":
      return Object.freeze({
        ...base,
        bind: instr.bind,
        prompt: instr.prompt,
        transform: instr.transform,
      });
    case "call":
    case "goto":
      return Object.freeze({
        ...base,
        script: instr.script,
      });
    case "return":
      return Object.freeze({
        ...base,
        code: instr.code,
      });
    case "temp":
      return Object.freeze({
        ...base,
        name: instr.name,
      });
    case "set_temp":
      return Object.freeze({
        ...base,
        name: instr.name,
        code: instr.code,
      });
    case "code":
      return Object.freeze({
        ...base,
        code: instr.code,
      });
    case "if":
      return Object.freeze({
        ...base,
        when: instr.when,
        falseLabel: instr.falseLabel,
      });
    case "while":
      return Object.freeze({
        ...base,
        when: instr.when,
        exitLabel: instr.exitLabel,
      });
    case "for_each":
      return Object.freeze({
        ...base,
        as: instr.as,
        from: instr.from,
        exitLabel: instr.exitLabel,
      });
    case "break":
    case "continue":
      return Object.freeze({
        ...base,
        label: instr.label,
      });
    case "end":
    case "label":
      return Object.freeze(base);
  }
}

export function serializeIrProgram(
  units: readonly ScriptUnit[],
): SerializedIrProgram {
  const scripts = [...units]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((unit) =>
      Object.freeze({
        name: unit.name,
        varNames: Object.freeze([...unit.varNames]),
        instructions: Object.freeze(
          unit.instructions.map(serializeInstruction),
        ),
      }),
    );
  return Object.freeze({
    version: 1,
    scripts: Object.freeze(scripts),
  });
}

function serializeSaveJson(json: SaveJson): SerializedSaveJson {
  if (
    json === null ||
    typeof json === "boolean" ||
    typeof json === "number" ||
    typeof json === "string"
  ) {
    return json;
  }
  if (Array.isArray(json)) {
    return Object.freeze(json.map(serializeSaveJson));
  }
  const orderedKeys = Object.keys(json).sort((left, right) =>
    left.localeCompare(right),
  );
  const out: Record<string, SerializedSaveJson> = {};
  for (const key of orderedKeys) {
    out[key] = serializeSaveJson(json[key]!);
  }
  return Object.freeze(out);
}

function serializeSaveRecord(
  values: Readonly<Record<string, SaveJson>>,
): Readonly<Record<string, SerializedSaveJson>> {
  const orderedKeys = Object.keys(values).sort((left, right) =>
    left.localeCompare(right),
  );
  const out: Record<string, SerializedSaveJson> = {};
  for (const key of orderedKeys) {
    out[key] = serializeSaveJson(values[key]!);
  }
  return Object.freeze(out);
}

export function serializeRuntimeSaveState(
  save: VmSaveState,
): SerializedRuntimeSaveState {
  return Object.freeze({
    version: 1,
    script_id: save.script_id,
    pc: save.pc,
    stack: Object.freeze(
      save.stack.map((frame) =>
        Object.freeze({
          script_id: frame.script_id,
          pc: frame.pc,
          temps: serializeSaveRecord(frame.temps),
        }),
      ),
    ),
    globals: serializeSaveRecord(save.globals),
    temps: serializeSaveRecord(save.temps),
    rng_state: serializeSaveJson(save.rng_state),
  });
}

export function printSerializedIrProgram(units: readonly ScriptUnit[]): string {
  return `${JSON.stringify(serializeIrProgram(units), null, 2)}\n`;
}

export function printSerializedRuntimeSaveState(save: VmSaveState): string {
  return `${JSON.stringify(serializeRuntimeSaveState(save), null, 2)}\n`;
}
