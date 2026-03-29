/**
 * Core IR — linear instruction sequence for the narrative language VM.
 *
 * Per goal.txt §25, the Core IR is a linear instruction stream used for:
 *   - Execution by the runtime VM
 *   - Validation
 *   - Serialization (save/restore)
 *   - Logging and debugging
 *
 * Each script compiles to a linear instruction sequence.  The pc (program counter)
 * always points to the next instruction to execute.  After executing an instruction
 * that succeeds, pc advances to pc+1.  Only jump instructions (goto, call, return)
 * modify pc non-sequentially.
 *
 * Design decisions:
 *   - Core IR is a plain data structure — no methods, no behaviour.
 *   - Instructions are discriminated unions — exhaustive switch in the VM
 *     guarantees that every instruction kind is handled.
 *   - pc is NOT stored in the IR — it is a runtime register in the VM state.
 *   - Source location (span) is attached to each instruction for error reporting.
 *   - module-level globals (var) are stored in the GlobalsMap, not in instructions.
 */

// ─────────────────────────────────────────────────────────────────────────────
// IR node identity
// ─────────────────────────────────────────────────────────────────────────────

/** Unique integer identity for each instruction in a script's IR sequence. */
export type IrId = number;

// ─────────────────────────────────────────────────────────────────────────────
// Source location
// ─────────────────────────────────────────────────────────────────────────────

/** Source location attached to each IR instruction. */
export interface IrSpan {
  readonly line: number;
  readonly col: number;
  readonly offset: number;
  /** Optional source file path for this instruction's origin location. */
  readonly sourceFile?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Script compilation unit
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A compiled script: its linear instruction sequence and its variable slots.
 *
 * The VM state holds:
 *   - a GlobalsMap (module-level var bindings, shared across scripts)
 *   - a pc register (index into the instruction array)
 *   - a stack of ScriptFrame (return addresses for call/return)
 *   - per-frame temp bindings
 *
 * A ScriptUnit is the artifact of compiling a single <script> element.
 */
export interface ScriptUnit {
  /** Stable script name (e.g. "Game.Tavern.enter"). */
  readonly name: string;
  /** Linearly ordered instructions. pc is an index into this array. */
  readonly instructions: readonly IrInstruction[];
  /** Names of module-level vars (in declaration order) for globals indexing. */
  readonly varNames: readonly string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// IR instructions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Core IR instructions — the VM's executable vocabulary.
 *
 * Per goal.txt §25.2, pc advances after each successful instruction.
 * Jump instructions (goto, call) set pc to the target label.
 * end terminates execution.
 */
export type IrInstruction =
  | IrText
  | IrInput
  | IrCall
  | IrGoto
  | IrReturn
  | IrEnd
  | IrTemp
  | IrSetTemp
  | IrCode
  | IrIf
  | IrWhile
  | IrForEach
  | IrBreak
  | IrContinue
  | IrLabel;

/** A text output instruction. */
export interface IrText {
  readonly kind: "text";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Ordered literal/interpolation segments ready for runtime rendering. */
  readonly segments: readonly IrTextSegment[];
  /** The literal text string to emit. */
  readonly text: string;
  /** Interpolation expressions (as embedded JavaScript code strings) evaluated before output. */
  readonly interpolations: readonly string[];
  /** Optional tag (e.g. "autosave") interpreted by the host. */
  readonly tag: string | null;
}

export type IrTextSegment = IrLiteralTextSegment | IrInterpolationTextSegment;

export interface IrLiteralTextSegment {
  readonly kind: "literal";
  readonly span: IrSpan;
  readonly text: string;
}

export interface IrInterpolationTextSegment {
  readonly kind: "interpolation";
  readonly span: IrSpan;
  readonly code: string;
}

/** An input instruction. */
export interface IrInput {
  readonly kind: "input";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Variable name to bind the input result. */
  readonly bind: string;
  /** Prompt string shown to the user. */
  readonly prompt: string;
  /** Optional result transformation (embedded JavaScript, evaluated after input). */
  readonly transform: string | null;
}

/** A call instruction: push return address and jump to target script. */
export interface IrCall {
  readonly kind: "call";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Target script reference (e.g. "@Game.Tavern.enter"). */
  readonly script: string;
}

/** A goto instruction: clear stack and jump to target script. */
export interface IrGoto {
  readonly kind: "goto";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Target script reference. */
  readonly script: string;
}

/** A return instruction: pop return address and jump back. */
export interface IrReturn {
  readonly kind: "return";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Optional return expression (embedded JavaScript). */
  readonly code: string | null;
}

/** An end instruction: terminate execution. */
export interface IrEnd {
  readonly kind: "end";
  readonly id: IrId;
  readonly span: IrSpan;
}

/** Declare a block-local temp binding (with null initial value). */
export interface IrTemp {
  readonly kind: "temp";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Temp variable name. */
  readonly name: string;
}

/** Assign a value to a temp or var. */
export interface IrSetTemp {
  readonly kind: "set_temp";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Target variable name. */
  readonly name: string;
  /** Embedded JavaScript expression producing the assigned value. */
  readonly code: string;
}

/** Evaluate an embedded JavaScript code snippet (for side effects or value capture). */
export interface IrCode {
  readonly kind: "code";
  readonly id: IrId;
  readonly span: IrSpan;
  /** The embedded JavaScript source text. */
  readonly code: string;
}

/** Conditional jump. If the condition is falsy, jump to the false label. */
export interface IrIf {
  readonly kind: "if";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Embedded JavaScript condition expression. */
  readonly when: string;
  /** Jump target when condition is falsy (label of the next instruction after if body). */
  readonly falseLabel: IrId;
}

/** Conditional loop. Evaluate condition before each iteration. */
export interface IrWhile {
  readonly kind: "while";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Embedded JavaScript loop condition expression. */
  readonly when: string;
  /** Jump target when condition is falsy (loop exit). */
  readonly exitLabel: IrId;
}

/** Iterator loop. Iterate over a collection, binding each element to a temp. */
export interface IrForEach {
  readonly kind: "for_each";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Temp name bound to each element. */
  readonly as: string;
  /** Embedded JavaScript expression producing the collection. */
  readonly from: string;
  /** Jump target when collection is exhausted. */
  readonly exitLabel: IrId;
}

/** Break: jump to the enclosing loop's exit label. */
export interface IrBreak {
  readonly kind: "break";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Optional label for named loops. */
  readonly label: string | null;
}

/** Continue: jump to the loop's re-entry point. */
export interface IrContinue {
  readonly kind: "continue";
  readonly id: IrId;
  readonly span: IrSpan;
  /** Optional label for named loops. */
  readonly label: string | null;
}

/** A label instruction: a jump target. pc lands here after a branch. */
export interface IrLabel {
  readonly kind: "label";
  readonly id: IrId;
  readonly span: IrSpan;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pipeline result artifact
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Persist attribute metadata for a single module.
 *
 * Per goal.txt §11.4 and §24:
 *   - attr mode="persist" is retained as module metadata
 *   - Collected from the normalized AST's __meta attribute on module nodes
 */
export interface ModuleMeta {
  readonly moduleName: string;
  /** Persist attr entries: { name, value } in source-traversal pre-order. */
  readonly attrs: readonly { name: string; value: unknown }[];
}

/** A symbol exposed from a module for inspection tooling and REPL views. */
export interface ModuleExportSymbol {
  readonly namespace: "function" | "macro" | "script" | "module";
  readonly name: string;
}

/** Read-only module inspection data suitable for REPL and tooling surfaces. */
export interface ModuleInspection {
  readonly moduleName: string;
  readonly metadata: readonly { name: string; value: unknown }[];
  readonly exports: readonly ModuleExportSymbol[];
}

/** A directed dependency edge in the compile-time module graph. */
export interface ModuleGraphDependency {
  readonly kind: "alias" | "import" | "require" | "use";
  readonly rawTarget: string;
  readonly resolvedTarget?: string;
  readonly symbolName?: string;
  readonly aliasName?: string;
}

/** A deterministic module-graph node used by validation and tooling. */
export interface ModuleGraphNode {
  readonly moduleName: string;
  readonly sourceFile?: string;
  readonly exports: readonly ModuleExportSymbol[];
  readonly dependencies: readonly ModuleGraphDependency[];
}

/**
 * The five stable artifacts produced by the compile pipeline.
 *
 * Per goal.txt §23 and §24:
 *   - parsedAst: QAST after CST→QAST lowering (stable — no macro expansion yet)
 *   - expandedAst: QAST after macro expansion (stubbed at this stage)
 *   - normalizedAst: QAST after removing directives and inlining attrs
 *   - ir: Core IR after lowering from normalized AST
 *   - moduleMeta: persist attr metadata for each module (from __meta on normalized AST)
 *
 * These artifacts are deterministic and reproducible for the same source input.
 */
export interface PipelineArtifacts {
  /** The source file path passed to compileSource (undefined if no path given). */
  readonly sourceFile?: string;
  /** The parsed QAST from CST lowering (source span preserved). */
  readonly parsedAst: unknown; // QAst — imported lazily to avoid circular deps
  /** The expanded QAST after macro expansion (stubbed as a copy of parsedAst). */
  readonly expandedAst: unknown; // QAst
  /** The normalized QAST with directives removed and attrs inlined. */
  readonly normalizedAst: unknown; // QAst
  /** The Core IR linear instruction sequence keyed by script name. */
  readonly ir: readonly ScriptUnit[];
  /** Deterministic module graph built before normalize/IR-dependent runtime steps. */
  readonly moduleGraph: readonly ModuleGraphNode[];
  /**
   * Persist-attr metadata for all modules in the source, in source-file order.
   * Per goal.txt §24: attr mode="persist" is retained as module metadata.
   * Empty array if no module defines any persist attrs.
   */
  readonly moduleMeta: readonly ModuleMeta[];
  /** The compile-time Env after executing the file top-level compile block.
   *  Contains registered aliases, imports, required modules, functions, macros,
   *  and module definitions.  Used by macro expansion and subsequent passes. */
  readonly compileEnv: unknown; // Env
  /** Any diagnostics produced during the pipeline (empty = clean). */
  readonly diagnostics: readonly PipelineDiagnostic[];
}

/** One source file input for multi-file pipeline compilation. */
export interface PipelineSourceInput {
  readonly source: string;
  readonly sourceFile: string;
}

/** A diagnostic produced during the pipeline. */
export type PipelineDiagnosticClass =
  | "syntax_error"
  | "compile_error"
  | "runtime_error"
  | "lint_warning"
  | "style_hint";

export interface PipelineDiagnostic {
  readonly message: string;
  readonly severity: "error" | "warning" | "info";
  readonly diagnosticClass: PipelineDiagnosticClass;
  readonly line: number;
  readonly col: number;
  readonly offset: number;
  /** The source file path, if known (Task 104). */
  readonly sourceFile?: string;
  /** The active script id at the point the diagnostic was raised (Task 104). */
  readonly scriptId?: string;
  /** The active pc of the innermost runtime script, if known (Task 195). */
  readonly pc?: number;
  /** The call stack at the point the diagnostic was raised (Task 104). */
  readonly callStack?: readonly {
    readonly type: string;
    readonly name: string | undefined;
  }[];
  /** Active runtime script frames with their pcs, outermost first (Task 195). */
  readonly scriptStack?: readonly {
    readonly scriptId: string;
    readonly pc: number;
  }[];
  /** Macro expansion frames from the outermost call site to the failing macro. */
  readonly expansionChain?: readonly {
    readonly macroName: string;
    readonly line: number;
    readonly col: number;
    readonly offset: number;
    readonly sourceFile?: string;
  }[];
}
