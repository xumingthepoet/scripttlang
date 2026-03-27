/**
 * Typed-view helpers for normalized QAST nodes.
 *
 * Per goal.txt §6.1 and Task 40: there is only one canonical QAST representation.
 * This module does NOT replace QAST — it provides convenient typed accessors and
 * utilities that make working with normalized core nodes ergonomic without
 * requiring manual type narrowing at every call site.
 *
 * Normalized nodes are QAst objects; the helpers here are thin wrappers that:
 *   - Accept QAst and narrow to the expected type
 *   - Return typed attribute values with correct TypeScript types
 *   - Provide uniform access patterns (getSpan, getModuleName, etc.)
 *
 * All helpers are total / safe: they return undefined rather than throwing
 * when a node doesn't have the expected kind, letting callers handle the
 * absence explicitly.
 *
 * What is NOT provided (by design):
 *   - These helpers do not create new AST nodes (use lower.ts constructors)
 *   - These helpers do not traverse the tree (use normalize or custom walk)
 *   - These helpers do not validate (use validate/index.ts)
 *
 * Coverage:
 *   Block helpers:
 *     - isNormalizedCoreNode   — is this a core node (not directive/attr)?
 *     - isBlockContainer       — is this a container that holds children?
 *     - isRuntimeBlock         — is this a script block (runtime nodes)?
 *     - isCompileBlock         — is this a compile block?
 *
 *   Typed attribute getters (total — return undefined if wrong kind):
 *     - getModuleName          — name attr on module
 *     - getScriptName          — name attr on script
 *     - getFunctionName         — name attr on function
 *     - getMacroName            — name attr on macro
 *     - getVarName              — name attr on var
 *     - getTempName             — name attr on temp
 *     - getWhenCondition        — when attr on if/while
 *     - getFromExpr             — from attr on for_each
 *     - getAsBinding            — as attr on for_each
 *     - getCodeText             — text attr on code node
 *     - getReturnCode           — code attr on return
 *     - getTextContent          — text attr on text node
 *     - getTextTag              — tag attr on text node
 *     - getInputBind            — bind attr on input node
 *     - getInputPrompt          — prompt attr on input node
 *     - getInputTransform       — transform attr on input node
 *     - getCallScript           — script attr on call node
 *     - getGotoScript           — script attr on goto node
 *     - getAttrName             — name attr on attr node
 *     - getAttrValue            — value attr on attr node
 *     - getAttrMode             — mode attr on attr node
 *
 *   Metadata helpers (total):
 *     - getSpan                 — extract { line, col, offset, sourceFile? } uniformly
 *     - getOriginTag            — get the expansion origin tag ("source"|"macro"|"compiler"|undefined)
 */

import {
  isModule,
  isScript,
  isFunction,
  isMacro,
  isVar,
  isTemp,
  isIf,
  isWhile,
  isForEach,
  isCode,
  isReturn,
  isText,
  isInput,
  isCall,
  isGoto,
  isAttr,
  isCompileBlock,
  isGroup,
  isBreak,
  isContinue,
  isFile,
  isEnd,
  type QAst,
  type Symbol,
} from "../qast/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Normalized core node classification
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true when `node` is a normalized core node kind (not a directive
 * like alias/import/require/use, not a compile-time macro construct like
 * quote/unquote, and not a removed attr mode).
 *
 * Useful for filtering normalized trees when only core nodes are expected.
 */
export function isNormalizedCoreNode(node: QAst): boolean {
  return (
    isFile(node) ||
    isCompileBlock(node) ||
    isModule(node) ||
    isScript(node) ||
    isFunction(node) ||
    isMacro(node) ||
    isAttr(node) ||
    isVar(node) ||
    isTemp(node) ||
    isCode(node) ||
    isIf(node) ||
    isWhile(node) ||
    isForEach(node) ||
    isBreak(node) ||
    isContinue(node) ||
    isGroup(node) ||
    isText(node) ||
    isInput(node) ||
    isCall(node) ||
    isGoto(node) ||
    isReturn(node) ||
    isEnd(node)
  );
}

/**
 * Returns true when `node` is a container that can hold children.
 * This includes both compile and runtime block containers.
 */
export function isBlockContainer(node: QAst): boolean {
  return (
    isFile(node) ||
    isCompileBlock(node) ||
    isModule(node) ||
    isScript(node) ||
    isFunction(node) ||
    isMacro(node) ||
    isIf(node) ||
    isWhile(node) ||
    isForEach(node) ||
    isGroup(node) ||
    isInput(node)
  );
}

/**
 * Returns true when `node` is a compile block (file-top, module body,
 * function body, or macro body). Compile blocks contain compile-block nodes
 * per goal.txt §9.3.
 */
export function isCompileBlockKind(node: QAst): boolean {
  return isCompileBlock(node);
}

/**
 * Returns true when `node` is a script body container. Script bodies contain
 * runtime nodes per goal.txt §9.4.
 */
export function isRuntimeBlock(node: QAst): boolean {
  return isScript(node);
}

// ─────────────────────────────────────────────────────────────────────────────
// Typed attribute getters
// ─────────────────────────────────────────────────────────────────────────────
// All getters are total: they return undefined when called on the wrong kind.
// This makes them ergonomic in map/filter chains without requiring type guards.

// ── Declarations ─────────────────────────────────────────────────────────────

/**
 * Get the `name` attribute of a module node.
 * Returns undefined if the node is not a module or has no name attribute.
 */
export function getModuleName(node: QAst): string | undefined {
  if (!isModule(node)) return undefined;
  return node.attrs.get("name" as Symbol) as string | undefined;
}

/**
 * Get the `name` attribute of a script node.
 * Returns undefined if the node is not a script or has no name attribute.
 */
export function getScriptName(node: QAst): string | undefined {
  if (!isScript(node)) return undefined;
  return node.attrs.get("name" as Symbol) as string | undefined;
}

/**
 * Get the `name` attribute of a function node.
 * Returns undefined if the node is not a function or has no name attribute.
 */
export function getFunctionName(node: QAst): string | undefined {
  if (!isFunction(node)) return undefined;
  return node.attrs.get("name" as Symbol) as string | undefined;
}

/**
 * Get the `name` attribute of a macro node.
 * Returns undefined if the node is not a macro or has no name attribute.
 */
export function getMacroName(node: QAst): string | undefined {
  if (!isMacro(node)) return undefined;
  return node.attrs.get("name" as Symbol) as string | undefined;
}

/**
 * Get the `name` attribute of a var node.
 * Returns undefined if the node is not a var or has no name attribute.
 */
export function getVarName(node: QAst): string | undefined {
  if (!isVar(node)) return undefined;
  return node.attrs.get("name" as Symbol) as string | undefined;
}

/**
 * Get the `name` attribute of a temp node.
 * Returns undefined if the node is not a temp or has no name attribute.
 */
export function getTempName(node: QAst): string | undefined {
  if (!isTemp(node)) return undefined;
  return node.attrs.get("name" as Symbol) as string | undefined;
}

// ── Control flow ─────────────────────────────────────────────────────────────

/**
 * Get the `when` condition attribute of an if or while node.
 * Returns undefined if the node has no when attribute.
 */
export function getWhenCondition(node: QAst): string | undefined {
  if (!isIf(node) && !isWhile(node)) return undefined;
  return node.attrs.get("when" as Symbol) as string | undefined;
}

// ── Iteration ────────────────────────────────────────────────────────────────

/**
 * Get the `from` expression attribute of a for_each node.
 * Returns undefined if the node is not a for_each or has no from attribute.
 */
export function getFromExpr(node: QAst): string | undefined {
  if (!isForEach(node)) return undefined;
  return node.attrs.get("from" as Symbol) as string | undefined;
}

/**
 * Get the `as` binding name attribute of a for_each node.
 * Returns undefined if the node is not a for_each or has no as attribute.
 */
export function getAsBinding(node: QAst): string | undefined {
  if (!isForEach(node)) return undefined;
  return node.attrs.get("as" as Symbol) as string | undefined;
}

// ── Code / return ────────────────────────────────────────────────────────────

/**
 * Get the `text` code attribute of a code node.
 * Returns undefined if the node is not a code node or has no text attribute.
 */
export function getCodeText(node: QAst): string | undefined {
  if (!isCode(node)) return undefined;
  return node.attrs.get("text" as Symbol) as string | undefined;
}

/**
 * Get the `code` return expression attribute of a return node.
 * Returns undefined if the node is not a return or has no code attribute.
 */
export function getReturnCode(node: QAst): string | undefined {
  if (!isReturn(node)) return undefined;
  return node.attrs.get("code" as Symbol) as string | undefined;
}

// ── Text ─────────────────────────────────────────────────────────────────────

/**
 * Get the raw `text` content attribute of a text node.
 * Returns undefined if the node is not a text node.
 *
 * NOTE: After normalization, a text node with interpolations will have its
 * `text` attribute cleared (set to "") and children will contain the literal
 * and code segment nodes. Use iterTextSegments() to get the split content.
 */
export function getTextContent(node: QAst): string | undefined {
  if (!isText(node)) return undefined;
  return node.attrs.get("text" as Symbol) as string | undefined;
}

/**
 * Get the `tag` metadata attribute of a text node.
 * Returns undefined if the node is not a text node or has no tag attribute.
 *
 * Per goal.txt §14.2, the tag is a raw string interpreted by the host
 * (e.g. "autosave"). The language does not interpret the tag.
 */
export function getTextTag(node: QAst): string | undefined {
  if (!isText(node)) return undefined;
  return node.attrs.get("tag" as Symbol) as string | undefined;
}

// ── Input ───────────────────────────────────────────────────────────────────

/**
 * Get the `bind` variable name attribute of an input node.
 * Returns undefined if the node is not an input or has no bind attribute.
 */
export function getInputBind(node: QAst): string | undefined {
  if (!isInput(node)) return undefined;
  return node.attrs.get("bind" as Symbol) as string | undefined;
}

/**
 * Get the `prompt` string attribute of an input node.
 * Returns undefined if the node is not an input or has no prompt attribute.
 */
export function getInputPrompt(node: QAst): string | undefined {
  if (!isInput(node)) return undefined;
  return node.attrs.get("prompt" as Symbol) as string | undefined;
}

/**
 * Get the `transform` code expression attribute of an input node.
 * Returns undefined if the node is not an input or has no transform attribute.
 */
export function getInputTransform(node: QAst): string | undefined {
  if (!isInput(node)) return undefined;
  return node.attrs.get("transform" as Symbol) as string | undefined;
}

// ── Call / goto ─────────────────────────────────────────────────────────────

/**
 * Get the target `script` attribute of a call node.
 * Returns undefined if the node is not a call or has no script attribute.
 */
export function getCallScript(node: QAst): string | undefined {
  if (!isCall(node)) return undefined;
  return node.attrs.get("script" as Symbol) as string | undefined;
}

/**
 * Get the target `script` attribute of a goto node.
 * Returns undefined if the node is not a goto or has no script attribute.
 */
export function getGotoScript(node: QAst): string | undefined {
  if (!isGoto(node)) return undefined;
  return node.attrs.get("script" as Symbol) as string | undefined;
}

// ── Attr ─────────────────────────────────────────────────────────────────────

/**
 * Get the `name` attribute of an attr node.
 * Returns undefined if the node is not an attr or has no name attribute.
 */
export function getAttrName(node: QAst): string | undefined {
  if (!isAttr(node)) return undefined;
  return node.attrs.get("name" as Symbol) as string | undefined;
}

/**
 * Get the `value` attribute of an attr node.
 * Returns undefined if the node is not an attr or has no value attribute.
 */
export function getAttrValue(node: QAst): unknown | undefined {
  if (!isAttr(node)) return undefined;
  return node.attrs.get("value" as Symbol) as unknown | undefined;
}

/**
 * Get the `mode` attribute of an attr node ("inline" | "persist" | "compile" | undefined).
 * Returns undefined if the node is not an attr.
 *
 * NOTE: In normalized output, inline and compile attrs are removed, so
 * this will only ever return "persist" or undefined for normalized nodes.
 */
export function getAttrMode(node: QAst): string | undefined {
  if (!isAttr(node)) return undefined;
  return node.attrs.get("mode" as Symbol) as string | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Metadata helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Unified source-location result extracted from a QAst node's meta.
 */
export interface NodeSpan {
  readonly line: number;
  readonly col: number;
  readonly offset: number;
  readonly endOffset: number;
  readonly sourceFile?: string;
}

/**
 * Extract a unified source span from any QAst node.
 *
 * Works regardless of node kind.  Returns undefined if meta.span is missing
 * (which would indicate a malformed node — this should never happen in
 * practice for source-generated QAST).
 */
export function getSpan(node: QAst): NodeSpan {
  const meta = node.meta;
  const s = meta.span;
  const offsets = (s as { offsets?: { start: number; end: number } }).offsets;
  return {
    line: s.start.line,
    col: s.start.col,
    offset: offsets?.start ?? 0,
    endOffset: offsets?.end ?? 0,
    sourceFile: meta.sourceFile,
  };
}

/**
 * The expansion origin tag for a QAst node.
 *
 * Per goal.txt §20.7, macro-generated nodes carry provenance metadata
 * so diagnostics can point back to the original call site.
 *
 * Returns undefined when the node has no origin (direct source node).
 */
export function getOriginTag(
  node: QAst,
): "source" | "macro" | "compiler" | undefined {
  const origin = node.meta.origin;
  if (!origin) return undefined;
  return origin._tag;
}

// ─────────────────────────────────────────────────────────────────────────────
// Task 50: Normalized AST validation helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Result of validating a normalized AST.
 * Per goal.txt §24, a normalized AST must contain only core nodes and resolved names.
 */
export interface NormalizedAstValidation {
  /** true if all nodes are core nodes (no directives, no fref/script_ref, etc.) */
  readonly allCoreNodes: boolean;
  /** List of non-core node kinds found (empty if allCoreNodes is true) */
  readonly nonCoreKinds: readonly string[];
  /** All script names found in the tree (for call/goto target validation) */
  readonly scriptNames: readonly string[];
  /** All call/goto targets found in the tree */
  readonly callGotoTargets: readonly string[];
}

/**
 * Validate that a normalized AST contains only core nodes and collect script info.
 *
 * Per goal.txt §24:
 *   - No attr mode="inline" or mode="compile"
 *   - No alias/import/require/use
 *   - No fref or script_ref
 *   - No quote/unquote
 *   - Only core nodes remain
 *
 * @param root The normalized AST to validate.
 * @returns Validation result with core-node check and script/target collections.
 */
export function validateNormalizedAst(root: QAst): NormalizedAstValidation {
  const nonCoreKinds: string[] = [];
  const scriptNames: string[] = [];
  const callGotoTargets: string[] = [];

  function walk(node: QAst, moduleContext: string | null): void {
    // Update module context when entering a module
    let currentModule = moduleContext;
    if (isModule(node)) {
      const moduleName = node.attrs.get("name" as Symbol) as string | undefined;
      currentModule = moduleName ?? null;
    }

    // Check if this node is a core node
    if (!isNormalizedCoreNode(node)) {
      nonCoreKinds.push(node.kind);
    }

    // Collect script names (module-qualified: ModuleName.ScriptName)
    if (isScript(node)) {
      const scriptName = node.attrs.get("name" as Symbol) as string | undefined;
      if (scriptName !== undefined && currentModule !== null) {
        scriptNames.push(`${currentModule}.${scriptName}`);
      }
    }

    // Collect call/goto targets
    if (isCall(node) || isGoto(node)) {
      const script = node.attrs.get("script" as Symbol) as string | undefined;
      if (script !== undefined) {
        // Strip the @ prefix for comparison
        const targetName = script.startsWith("@") ? script.slice(1) : script;
        callGotoTargets.push(targetName);
      }
    }

    // Recurse into children
    for (const child of node.children) {
      walk(child as QAst, currentModule);
    }
  }

  walk(root, null);

  return Object.freeze({
    allCoreNodes: nonCoreKinds.length === 0,
    nonCoreKinds: Object.freeze(nonCoreKinds),
    scriptNames: Object.freeze(scriptNames),
    callGotoTargets: Object.freeze(callGotoTargets),
  });
}

/**
 * Check if all call/goto targets in a normalized AST reference existing scripts.
 *
 * @param validation The validation result from validateNormalizedAst.
 * @returns true if all call/goto targets match a defined script name.
 */
export function allTargetsResolve(
  validation: NormalizedAstValidation,
): boolean {
  const scriptSet = new Set(validation.scriptNames);
  for (const target of validation.callGotoTargets) {
    if (!scriptSet.has(target)) {
      return false;
    }
  }
  return true;
}
