import { getCallableInModule } from "../env/index.js";
import {
  QAST_KIND,
  type AttrValue,
  type QAst,
  type QCompileBlock,
  type Symbol,
} from "../qast/types.js";
import { normalizeCodeSurface } from "./code-surface.js";
import {
  asCompileBlock,
  freezeAttrs,
  makeNode,
  makeNormNode,
  mergeAttrs,
  nextNormId,
  parseTextSegmentsWithSpans,
} from "./builders.js";
import {
  getNormalizeEnv,
  popModuleScope,
  pushModuleScope,
  resolveExistingModuleName,
  substituteInlineAttrIdentifiers,
} from "./inline-attrs.js";

const SKIP = null as unknown as QAst;

export function normalizeNode(node: QAst): QAst {
  switch (node.kind) {
    case QAST_KIND.FILE: {
      const cb = asCompileBlock(node.children[0]!);
      const normCb = normalizeCompileBlock(cb);
      const persistAttrs = collectPersistAttrs([normCb]);
      const meta: Record<Symbol, AttrValue> = {};
      if (persistAttrs.length > 0) {
        meta["__meta" as Symbol] = persistAttrs;
      }
      const mergedAttrs =
        Object.keys(meta).length > 0
          ? mergeAttrs(node.attrs, meta)
          : node.attrs;
      return makeNode(
        node.id,
        QAST_KIND.FILE,
        QAST_KIND.FILE,
        mergedAttrs,
        [normCb],
        node.meta,
      );
    }

    case QAST_KIND.COMPILE_BLOCK:
      return normalizeCompileBlock(node);

    case QAST_KIND.MODULE: {
      const moduleName = (node.attrs.get("name" as Symbol) as string) ?? "";
      pushModuleScope(moduleName, getNormalizeEnv());
      const normChildren = normalizeChildren(node.children);
      const persistAttrs = collectPersistAttrs(normChildren);
      const meta: Record<Symbol, AttrValue> = {};
      if (persistAttrs.length > 0) {
        meta["__meta" as Symbol] = persistAttrs;
      }
      const mergedAttrs = mergeAttrs(node.attrs, meta);
      popModuleScope();
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        mergedAttrs,
        normChildren,
        node.meta,
      );
    }

    case QAST_KIND.SCRIPT: {
      const normChildren = normalizeScriptChildren(node.children);
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    case QAST_KIND.FUNCTION:
    case QAST_KIND.MACRO: {
      const normChildren = normalizeChildren(node.children);
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    case QAST_KIND.CODE: {
      const rawText = node.attrs.get("text" as Symbol) as string | undefined;
      if (rawText !== undefined) {
        const subbedText = substituteInlineAttrIdentifiers(rawText);
        const normText = normalizeCodeSurface(subbedText);
        if (normText !== rawText || subbedText !== rawText) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("text" as Symbol, normText),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            node.children,
            node.meta,
          );
        }
      }
      return node;
    }

    case QAST_KIND.IF:
    case QAST_KIND.WHILE: {
      const rawWhen = node.attrs.get("when" as Symbol) as string | undefined;
      const normChildren = normalizeChildren(node.children);
      if (rawWhen !== undefined) {
        const subbedWhen = substituteInlineAttrIdentifiers(rawWhen);
        const normWhen = normalizeCodeSurface(subbedWhen);
        if (normWhen !== rawWhen) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("when" as Symbol, normWhen),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            normChildren,
            node.meta,
          );
        }
      }
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    case QAST_KIND.FOR_EACH: {
      const rawFrom = node.attrs.get("from" as Symbol) as string | undefined;
      const normChildren = normalizeChildren(node.children);
      if (rawFrom !== undefined) {
        const subbedFrom = substituteInlineAttrIdentifiers(rawFrom);
        const normFrom = normalizeCodeSurface(subbedFrom);
        if (normFrom !== rawFrom) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("from" as Symbol, normFrom),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            normChildren,
            node.meta,
          );
        }
      }
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        node.attrs,
        normChildren,
        node.meta,
      );
    }

    case QAST_KIND.RETURN: {
      const rawCode = node.attrs.get("code" as Symbol) as string | undefined;
      if (rawCode !== undefined) {
        const subbedCode = substituteInlineAttrIdentifiers(rawCode);
        const normCode = normalizeCodeSurface(subbedCode);
        if (normCode !== rawCode) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("code" as Symbol, normCode),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            node.children,
            node.meta,
          );
        }
      }
      return node;
    }

    case QAST_KIND.INPUT: {
      const rawTransform = node.attrs.get("transform" as Symbol) as
        | string
        | undefined;
      if (rawTransform !== undefined) {
        const subbedTransform = substituteInlineAttrIdentifiers(rawTransform);
        const normTransform = normalizeCodeSurface(subbedTransform);
        if (normTransform !== rawTransform) {
          const newAttrs = freezeAttrs(
            new Map(node.attrs).set("transform" as Symbol, normTransform),
          );
          return makeNode(
            node.id,
            node.kind,
            node.kind,
            newAttrs,
            node.children,
            node.meta,
          );
        }
      }
      return node;
    }

    case QAST_KIND.TEXT: {
      let rawText = node.attrs.get("text" as Symbol) as string | undefined;
      if (rawText !== undefined) {
        const subbed = substituteInlineAttrIdentifiers(rawText);
        if (subbed !== rawText) {
          rawText = subbed;
          const newAttrsMap = new Map(node.attrs);
          newAttrsMap.set("text" as Symbol, rawText);
          node = makeNode(
            node.id,
            node.kind,
            node.kind,
            freezeAttrs(newAttrsMap),
            node.children,
            node.meta,
          ) as typeof node;
        }
      }

      const segments =
        rawText !== undefined
          ? parseTextSegmentsWithSpans(rawText, node.meta.span)
          : [];

      if (segments.length === 0) {
        return node;
      }

      const hasInterpolation = segments.some((s) => s.kind === "code");
      if (!hasInterpolation) {
        return node;
      }

      const newAttrsMap2 = new Map(node.attrs);
      newAttrsMap2.set("text" as Symbol, "");
      const newAttrs = freezeAttrs(
        Object.freeze(newAttrsMap2) as ReadonlyMap<Symbol, AttrValue>,
      );
      const children = segments.map((seg) => {
        if (seg.kind === "literal") {
          return makeNormNode(
            nextNormId(),
            QAST_KIND.TEXT,
            QAST_KIND.TEXT,
            { text: seg.value } as Record<Symbol, AttrValue>,
            [],
            seg.span,
            node.meta.sourceFile,
          );
        }
        const subbedExpr = substituteInlineAttrIdentifiers(seg.value);
        const normExpr = normalizeCodeSurface(subbedExpr);
        return makeNormNode(
          nextNormId(),
          QAST_KIND.CODE,
          QAST_KIND.CODE,
          { text: normExpr } as Record<Symbol, AttrValue>,
          [],
          seg.span,
          node.meta.sourceFile,
        );
      });

      return makeNode(
        node.id,
        QAST_KIND.TEXT,
        QAST_KIND.TEXT,
        newAttrs,
        Object.freeze(children),
        node.meta,
      );
    }

    case QAST_KIND.ALIAS:
    case QAST_KIND.IMPORT:
    case QAST_KIND.REQUIRE:
    case QAST_KIND.USE:
      return SKIP;

    case QAST_KIND.FREF: {
      const normalizeEnv = getNormalizeEnv();
      if (normalizeEnv !== undefined) {
        const name =
          (node.attrs.get("name" as string) as string | undefined) ?? "";
        const dot = name.lastIndexOf(".");
        const rawModule = dot >= 0 ? name.slice(0, dot) : "";
        const funcName = dot >= 0 ? name.slice(dot + 1) : name;
        if (rawModule && funcName) {
          const resolvedModule = resolveExistingModuleName(
            normalizeEnv,
            rawModule,
          );
          if (resolvedModule === undefined) {
            throw new Error(
              `[normalize] unresolved module "${rawModule}" while resolving function reference "#${rawModule}.${funcName}"`,
            );
          }
          const callable = getCallableInModule(
            normalizeEnv,
            resolvedModule,
            funcName,
          );
          if (callable === undefined) {
            throw new Error(
              `[normalize] unresolved function "${funcName}" in module "${resolvedModule}" while resolving "#${rawModule}.${funcName}"`,
            );
          }
        }
      }
      return SKIP;
    }

    case QAST_KIND.SCRIPT_REF: {
      const normalizeEnv = getNormalizeEnv();
      if (normalizeEnv !== undefined) {
        const name =
          (node.attrs.get("name" as string) as string | undefined) ?? "";
        const dot = name.lastIndexOf(".");
        const rawModule = dot >= 0 ? name.slice(0, dot) : "";
        const scriptName = dot >= 0 ? name.slice(dot + 1) : name;
        if (rawModule && scriptName) {
          const resolvedModule = resolveExistingModuleName(
            normalizeEnv,
            rawModule,
          );
          if (resolvedModule === undefined) {
            throw new Error(
              `[normalize] unresolved module "${rawModule}" while resolving script reference "@${rawModule}.${scriptName}"`,
            );
          }
          let found = false;
          for (let i = normalizeEnv.frames.length - 1; i >= 0; i--) {
            const frame = normalizeEnv.frames[i]!;
            const entry =
              frame.frameType === "module" && frame.name !== undefined
                ? frame.modules.get(frame.name)
                : undefined;
            if (
              frame.frameType === "module" &&
              entry !== undefined &&
              "node" in entry &&
              entry.absoluteName === resolvedModule
            ) {
              if (frame.scripts.has(scriptName)) {
                found = true;
              }
              break;
            }
          }
          if (!found) {
            throw new Error(
              `[normalize] unresolved script "${scriptName}" in module "${resolvedModule}" while resolving "@${rawModule}.${scriptName}"`,
            );
          }
        }
      }
      return SKIP;
    }

    case QAST_KIND.QUOTE:
    case QAST_KIND.UNQUOTE:
      return SKIP;

    case QAST_KIND.ATTR: {
      const mode = node.attrs.get("mode" as Symbol) as string | undefined;
      if (mode === "compile" || mode === "inline") {
        return SKIP;
      }
      return node;
    }

    case QAST_KIND.CALL:
    case QAST_KIND.GOTO: {
      let scriptAttr = node.attrs.get("script" as Symbol) as string | undefined;
      const nonRefChildren: QAst[] = [];
      for (const child of node.children) {
        if (
          child.kind === QAST_KIND.FREF ||
          child.kind === QAST_KIND.SCRIPT_REF
        ) {
          if (scriptAttr === undefined) {
            scriptAttr = child.attrs.get("name" as Symbol) as
              | string
              | undefined;
          }
        } else {
          nonRefChildren.push(child);
        }
      }
      const normChildren = normalizeChildren(nonRefChildren);
      const newAttrs =
        scriptAttr !== undefined && !node.attrs.has("script" as Symbol)
          ? freezeAttrs(new Map(node.attrs).set("script" as Symbol, scriptAttr))
          : node.attrs;
      if (
        newAttrs === node.attrs &&
        normChildren.length === node.children.length
      ) {
        return node;
      }
      return makeNode(
        node.id,
        node.kind,
        node.kind,
        newAttrs,
        normChildren,
        node.meta,
      );
    }

    case QAST_KIND.VAR:
    case QAST_KIND.TEMP:
    case QAST_KIND.BREAK:
    case QAST_KIND.CONTINUE:
    case QAST_KIND.GROUP:
    case QAST_KIND.END: {
      if (node.kind === QAST_KIND.GROUP) {
        const normChildren = normalizeChildren(node.children);
        return makeNode(
          node.id,
          node.kind,
          node.kind,
          node.attrs,
          normChildren,
          node.meta,
        );
      }
      return node;
    }

    default:
      return node;
  }
}

export function normalizeChildren(children: readonly QAst[]): readonly QAst[] {
  const result: QAst[] = [];
  for (const child of children) {
    const norm = normalizeNode(child);
    if (norm !== SKIP) {
      result.push(norm);
    }
  }
  return Object.freeze(result);
}

export function normalizeCompileBlock(block: QCompileBlock): QCompileBlock {
  const normChildren = normalizeChildren(block.children);
  return makeNode(
    block.id,
    block.kind,
    block.kind,
    block.attrs,
    normChildren,
    block.meta,
  ) as QCompileBlock;
}

export function normalizeScriptChildren(
  children: readonly QAst[],
): readonly QAst[] {
  const result: QAst[] = [];
  for (const child of children) {
    const norm = normalizeNode(child);
    if (norm !== SKIP) {
      result.push(norm);
    }
  }
  return Object.freeze(result);
}

export function collectPersistAttrs(
  children: readonly QAst[],
): readonly AttrValue[] {
  const persist: AttrValue[] = [];
  for (const child of children) {
    if (child.kind === QAST_KIND.ATTR) {
      const mode = child.attrs.get("mode" as Symbol) as string | undefined;
      if (mode === "persist" || mode === undefined) {
        const name = child.attrs.get("name" as Symbol) as string | undefined;
        const value = child.attrs.get("value" as Symbol);
        persist.push({ name, value } as unknown as AttrValue);
      }
    } else if (child.kind === QAST_KIND.COMPILE_BLOCK) {
      const nested = collectPersistAttrs(child.children);
      if (nested.length > 0) {
        persist.push(...nested);
      }
    }
  }
  return Object.freeze(persist);
}
