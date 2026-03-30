type CodeSurfaceSegment =
  | { kind: "code"; text: string }
  | { kind: "string"; text: string };

export function normalizeStringLiterals(code: string): string {
  let result = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i];

    if (ch === "'") {
      let j = i + 1;
      let closed = false;

      while (j < code.length) {
        const c = code[j];
        if (c === "\\") {
          j += 2;
        } else if (c === "'") {
          closed = true;
          j++;
          break;
        } else {
          j++;
        }
      }

      if (!closed) {
        throw new Error(
          `[normalize] unterminated single-quoted string literal in code: '${code.slice(i + 1, Math.min(i + 20, code.length))}${closed ? "" : "..."}'`,
        );
      }

      const innerLen = j - 1 - (i + 1);
      if (innerLen === 1) {
        throw new Error(
          `[normalize] char literal is not allowed in this language: '${code[i + 1]}' — use "x" for a string, not 'x' for a char`,
        );
      }

      const inner = code.slice(i + 1, j - 1);
      if (inner.includes('"')) {
        throw new Error(
          `[normalize] string literal with embedded unescaped double quote cannot be normalized to double-quoted form: '${inner}' — use double-quoted strings when content contains '"'`,
        );
      }

      const normalizedInner = inner
        .replace(/\\\\/g, "\\\\")
        .replace(/\\'/g, "'");
      result += `"${normalizedInner}"`;
      i = j;
    } else {
      result += ch;
      i++;
    }
  }
  return result;
}

function splitCodeSurfaceSegments(code: string): readonly CodeSurfaceSegment[] {
  const segments: CodeSurfaceSegment[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < code.length) {
        if (code[j] === "\\") {
          j += 2;
        } else if (code[j] === "'") {
          closed = true;
          j++;
          break;
        } else {
          j++;
        }
      }
      if (!closed) {
        segments.push({ kind: "code", text: code.slice(i) });
        break;
      }
      segments.push({ kind: "string", text: code.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === "\\") {
          j += 2;
        } else if (code[j] === '"') {
          j++;
          break;
        } else {
          j++;
        }
      }
      segments.push({ kind: "string", text: code.slice(i, j) });
      i = j;
      continue;
    }

    let j = i;
    while (j < code.length && code[j] !== "'" && code[j] !== '"') {
      j++;
    }
    if (j === i) {
      segments.push({ kind: "code", text: code[i]! });
      i++;
    } else {
      segments.push({ kind: "code", text: code.slice(i, j) });
      i = j;
    }
  }
  return Object.freeze(segments);
}

function canonicalizeXmlFriendlyOperators(code: string): string {
  let result = "";
  let i = 0;
  while (i < code.length) {
    if (code.startsWith("&amp;&amp;", i)) {
      result += "AND";
      i += "&amp;&amp;".length;
      continue;
    }
    if (code.startsWith("&lt;=", i)) {
      result += "LTE";
      i += "&lt;=".length;
      continue;
    }
    if (code.startsWith("&lt;", i)) {
      result += "LT";
      i += "&lt;".length;
      continue;
    }
    if (code.startsWith("&&=", i)) {
      result += "&&=";
      i += 3;
      continue;
    }
    if (code.startsWith("&&", i)) {
      result += "AND";
      i += 2;
      continue;
    }
    if (code.startsWith("<<=", i)) {
      result += "<<=";
      i += 3;
      continue;
    }
    if (code.startsWith("<<", i)) {
      result += "<<";
      i += 2;
      continue;
    }
    if (code.startsWith("<=", i)) {
      result += "LTE";
      i += 2;
      continue;
    }
    if (code[i] === "<") {
      result += "LT";
      i += 1;
      continue;
    }
    result += code[i]!;
    i += 1;
  }
  return result;
}

export function canonicalizeXmlFriendlyCodeSurface(code: string): string {
  return splitCodeSurfaceSegments(code)
    .map((segment) =>
      segment.kind === "string"
        ? segment.text
        : canonicalizeXmlFriendlyOperators(segment.text),
    )
    .join("");
}

export function canonicalizeDeclaredNameList(raw: string): string {
  if (raw.length === 0) {
    return "";
  }
  const names = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return names.join(",");
}

export function normalizeCodeSurface(code: string): string {
  const segments = splitCodeSurfaceSegments(code);
  let result = "";
  for (const seg of segments) {
    if (seg.kind === "string") {
      result += normalizeStringLiterals(seg.text);
    } else {
      result += seg.text
        .replace(/\bLTE\b/g, "<=")
        .replace(/\bLT\b/g, "<")
        .replace(/\bAND\b/g, "&&");
    }
  }

  return result;
}
