import { parseXml } from "../parser/index.js";
import { lowerFile } from "../qast/lower.js";
import { QAST_KIND, type QAst, type AttrValue } from "../qast/types.js";
import {
  canonicalizeDeclaredNameList,
  canonicalizeXmlFriendlyCodeSurface,
} from "../normalize/index.js";

const BODY_ATTRS = Object.freeze(
  new Map<string, string>([
    [QAST_KIND.CODE, "text"],
    [QAST_KIND.INPUT, "transform"],
    [QAST_KIND.UNQUOTE, "code"],
  ]),
);

const CONTAINER_KINDS = Object.freeze(
  new Set<string>([
    QAST_KIND.MODULE,
    QAST_KIND.SCRIPT,
    QAST_KIND.MACRO,
    QAST_KIND.COMPILE_BLOCK,
    QAST_KIND.IF,
    QAST_KIND.WHILE,
    QAST_KIND.FOR_EACH,
    QAST_KIND.GROUP,
    QAST_KIND.CALL,
    QAST_KIND.QUOTE,
    QAST_KIND.CHOICE,
    QAST_KIND.OPTION,
    QAST_KIND.OPTIONS,
  ]),
);

const SELF_CLOSING_WITHOUT_BODY = Object.freeze(
  new Set<string>([
    QAST_KIND.ATTR,
    QAST_KIND.VAR,
    QAST_KIND.TEMP,
    QAST_KIND.ALIAS,
    QAST_KIND.IMPORT,
    QAST_KIND.REQUIRE,
    QAST_KIND.USE,
    QAST_KIND.BREAK,
    QAST_KIND.CONTINUE,
    QAST_KIND.GOTO,
    QAST_KIND.RETURN,
    QAST_KIND.END,
  ]),
);

export function formatSourceXml(source: string): string {
  const parsed = lowerFile(parseXml(source));
  return formatParsedSource(parsed);
}

export function formatParsedSource(file: QAst): string {
  if (file.kind !== QAST_KIND.FILE) {
    throw new Error(`expected <file> root, got <${file.kind}>`);
  }
  const topLevel = file.children[0];
  if (!topLevel || topLevel.kind !== QAST_KIND.COMPILE_BLOCK) {
    throw new Error(
      "expected file root to contain a single compile_block child",
    );
  }
  return `${topLevel.children.map((child) => formatNode(child, 0)).join("\n")}\n`;
}

function formatNode(node: QAst, depth: number): string {
  if (node.kind === QAST_KIND.FUNCTION) {
    return formatFunctionNode(node, depth);
  }
  if (node.kind === QAST_KIND.TEXT) {
    return formatTextNode(node, depth);
  }
  if (CONTAINER_KINDS.has(node.kind)) {
    return formatContainerNode(node, depth);
  }
  if (BODY_ATTRS.has(node.kind)) {
    return formatBodyNode(node, depth, BODY_ATTRS.get(node.kind)!);
  }
  if (SELF_CLOSING_WITHOUT_BODY.has(node.kind)) {
    return formatLeafNode(node, depth);
  }
  throw new Error(`formatter does not know how to print <${node.kind}>`);
}

function formatFunctionNode(node: QAst, depth: number): string {
  const attrs = formatAttrs(canonicalizeNodeAttrs(node));
  const prefix = `${indent(depth)}<function${attrs}>`;
  if (node.children.length === 0) {
    return `${indent(depth)}<function${attrs} />`;
  }
  if (
    node.children.length === 1 &&
    node.children[0]!.kind === QAST_KIND.CODE &&
    node.children[0]!.children.length === 0
  ) {
    const body = bodyAttrValue(node.children[0]!, "text");
    return `${prefix}${escapeText(canonicalizeXmlFriendlyCodeSurface(body ?? ""))}</function>`;
  }
  throw new Error(
    "formatter only supports canonical function bodies with exactly one inline code chunk",
  );
}

function formatTextNode(node: QAst, depth: number): string {
  const attrs = new Map(node.attrs);
  const text = stringAttr(attrs, "text");
  attrs.delete("text");
  const attrText = formatAttrs(attrs);
  const childElements = node.children;
  if (text !== undefined && childElements.length > 0) {
    throw new Error(
      "formatter cannot safely rewrite mixed-content <text> nodes with both text and child elements",
    );
  }
  if (text !== undefined) {
    return `${indent(depth)}<text${attrText}>${escapeText(text)}</text>`;
  }
  if (childElements.length === 0) {
    return `${indent(depth)}<text${attrText} />`;
  }
  return formatContainerLike("text", attrText, childElements, depth);
}

function formatContainerNode(node: QAst, depth: number): string {
  const attrs = formatAttrs(canonicalizeNodeAttrs(node));
  return formatContainerLike(node.kind, attrs, node.children, depth);
}

function formatContainerLike(
  tag: string,
  attrs: string,
  children: readonly QAst[],
  depth: number,
): string {
  if (children.length === 0) {
    return `${indent(depth)}<${tag}${attrs} />`;
  }
  const inner = children
    .map((child) => formatNode(child, depth + 1))
    .join("\n");
  return `${indent(depth)}<${tag}${attrs}>\n${inner}\n${indent(depth)}</${tag}>`;
}

function formatBodyNode(node: QAst, depth: number, bodyAttr: string): string {
  if (node.children.length > 0) {
    throw new Error(
      `formatter cannot safely rewrite <${node.kind}> with nested child nodes`,
    );
  }
  const attrs = canonicalizeNodeAttrs(node);
  const body = stringAttr(attrs, bodyAttr);
  attrs.delete(bodyAttr);
  const attrText = formatAttrs(attrs);
  if (body === undefined) {
    return `${indent(depth)}<${node.kind}${attrText} />`;
  }
  return `${indent(depth)}<${node.kind}${attrText}>${escapeText(canonicalizeXmlFriendlyCodeSurface(body))}</${node.kind}>`;
}

function formatLeafNode(node: QAst, depth: number): string {
  if (node.children.length > 0) {
    throw new Error(
      `formatter cannot safely rewrite leaf <${node.kind}> with child nodes`,
    );
  }
  const attrs = formatAttrs(canonicalizeNodeAttrs(node));
  return `${indent(depth)}<${node.kind}${attrs} />`;
}

function canonicalizeNodeAttrs(node: QAst): Map<string | symbol, AttrValue> {
  const attrs = new Map(node.attrs);

  switch (node.kind) {
    case QAST_KIND.CODE: {
      canonicalizeCodeSurfaceAttr(attrs, "text");
      canonicalizeDeclarationAttr(attrs, "vars");
      canonicalizeDeclarationAttr(attrs, "funcs");
      break;
    }
    case QAST_KIND.IF:
    case QAST_KIND.WHILE: {
      canonicalizeCodeSurfaceAttr(attrs, "when");
      break;
    }
    case QAST_KIND.FOR_EACH: {
      canonicalizeCodeSurfaceAttr(attrs, "from");
      break;
    }
    case QAST_KIND.RETURN: {
      canonicalizeCodeSurfaceAttr(attrs, "code");
      break;
    }
    case QAST_KIND.INPUT: {
      canonicalizeCodeSurfaceAttr(attrs, "transform");
      break;
    }
    case QAST_KIND.UNQUOTE: {
      canonicalizeCodeSurfaceAttr(attrs, "code");
      break;
    }
  }

  return attrs;
}

function canonicalizeCodeSurfaceAttr(
  attrs: Map<string | symbol, AttrValue>,
  key: string,
): void {
  const raw = attrs.get(key);
  if (typeof raw !== "string") {
    return;
  }
  attrs.set(key, canonicalizeXmlFriendlyCodeSurface(raw));
}

function canonicalizeDeclarationAttr(
  attrs: Map<string | symbol, AttrValue>,
  key: string,
): void {
  const raw = attrs.get(key);
  if (typeof raw !== "string") {
    return;
  }
  attrs.set(key, canonicalizeDeclaredNameList(raw));
}

function formatAttrs(attrs: ReadonlyMap<string | symbol, AttrValue>): string {
  const keys = [...attrs.keys()]
    .map((key) => String(key))
    .sort((left, right) => left.localeCompare(right));
  if (keys.length === 0) {
    return "";
  }
  return keys
    .map((key) => {
      const value = attrs.get(key as string);
      return ` ${key}="${escapeAttr(attrValueToString(value, key))}"`;
    })
    .join("");
}

function attrValueToString(value: AttrValue | undefined, key: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) {
    throw new Error(`formatter expected string-like attribute for "${key}"`);
  }
  if (Array.isArray(value)) {
    return value.map((item) => attrValueToString(item, key)).join(",");
  }
  throw new Error(
    `formatter cannot safely print structural attribute "${key}" on <${value.kind}>`,
  );
}

function bodyAttrValue(node: QAst, key: string): string | undefined {
  const value = node.attrs.get(key);
  return typeof value === "string" ? value : undefined;
}

function stringAttr(
  attrs: Map<string | symbol, AttrValue>,
  key: string,
): string | undefined {
  const value = attrs.get(key);
  return typeof value === "string" ? value : undefined;
}

function escapeAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
}

function escapeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
}

function indent(depth: number): string {
  return "  ".repeat(depth);
}
