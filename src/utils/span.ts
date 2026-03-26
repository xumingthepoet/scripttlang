/**
 * Source-span utilities.
 *
 * All positions are byte offsets into the source text (UTF-8 ASCII/Latin-1
 * assumed — XML surface syntax uses ASCII for tags and UTF-8 for text).
 */

export type CharOffset = number; // 0-based byte offset
export type LineNum = number; // 1-based line number
export type ColNum = number; // 0-based byte column within a line

/** Half-open [start, end) byte-offset range. */
export interface OffsetSpan {
  readonly start: CharOffset;
  readonly end: CharOffset;
}

/**
 * A source location described three ways so callers can pick whichever
 * view is most convenient:
 *   offsets  — raw byte range [start, end)
 *   start    — 1-based line + 0-based column of the first character
 *   end      — 1-based line + 0-based column of the character AFTER the last
 */
export interface SourceSpan {
  readonly offsets: OffsetSpan;
  readonly start: { readonly line: LineNum; readonly col: ColNum };
  readonly end: { readonly line: LineNum; readonly col: ColNum };
}

/** Construct a SourceSpan from byte offsets and a line-starts array. */
export function makeSourceSpan(
  start: CharOffset,
  end: CharOffset,
  lineStarts: readonly number[],
): SourceSpan {
  const startLine = searchLine(lineStarts, start);
  const endLine = searchLine(lineStarts, end);
  return {
    offsets: { start, end },
    start: {
      line: startLine + 1,
      col: start - (lineStarts[startLine] ?? 0),
    },
    end: {
      line: endLine + 1,
      col: end - (lineStarts[endLine] ?? 0),
    },
  };
}

/** Binary search: return largest i such that lineStarts[i] <= offset. */
function searchLine(lineStarts: readonly number[], offset: number): number {
  let lo = 0,
    hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ─────────────────────────────────────────────────────────────────────────────
// SrcCursor — mutable cursor for scanning source text while recording positions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mutable cursor that advances through source text and tracks byte offset,
 * line number, column number, and a `lineStarts` array for span construction.
 */
export class SrcCursor {
  /** Read-only access to the full source text. */
  readonly text: string;
  private _pos: number = 0;
  private _line: number = 0; // 0-indexed
  private _col: number = 0; // 0-indexed
  private readonly _lineStarts: number[] = [0];

  /** Immutable view of the line-starts array (lineStarts[i] = byte offset of line i). */
  readonly lineStarts: readonly number[] = this._lineStarts;

  constructor(text: string) {
    this.text = text;
  }

  get pos(): number {
    return this._pos;
  }
  get line(): number {
    return this._line;
  }
  get col(): number {
    return this._col;
  }
  get len(): number {
    return this.text.length;
  }
  get eof(): boolean {
    return this._pos >= this.text.length;
  }

  /** Current character code, or -1 at EOF. */
  peek(): number {
    return this._pos < this.text.length ? this.text.charCodeAt(this._pos) : -1;
  }

  /** Character code N positions ahead, or -1 if out of range. */
  peekN(n: number): number {
    const p = this._pos + n;
    return p < this.text.length ? this.text.charCodeAt(p) : -1;
  }

  /** Advance by one character. Must not be called at EOF. */
  advance(): number {
    const c = this.text.charCodeAt(this._pos);
    this._pos++;
    if (c === 10) {
      this._line++;
      this._col = 0;
      this._lineStarts.push(this._pos);
    } else {
      this._col++;
    }
    return c;
  }

  /** Consume characters while `accept` returns true. Returns count consumed. */
  advanceWhile(accept: (c: number) => boolean): number {
    let n = 0;
    while (!this.eof && accept(this.peek())) {
      this.advance();
      n++;
    }
    return n;
  }

  /** Fast-forward exactly `n` characters. */
  advanceN(n: number): void {
    for (let i = 0; i < n; i++) this.advance();
  }

  /** Current position as a snapshot (for later spanFrom). */
  snapshot(): PosSnapshot {
    return { pos: this._pos, line: this._line, col: this._col };
  }

  /** Restore cursor to a previously snapshotted position. */
  restoreTo(s: PosSnapshot): void {
    this._pos = s.pos;
    this._line = s.line;
    this._col = s.col;
  }

  /** Span from a snapshot through the current cursor position. */
  spanFrom(s: PosSnapshot): SourceSpan {
    return makeSourceSpan(s.pos, this._pos, this.lineStarts);
  }

  /** Span of exactly `len` bytes starting at the current position. */
  curSpan(len: number): SourceSpan {
    return makeSourceSpan(this._pos, this._pos + len, this.lineStarts);
  }

  /** Span over an already-consumed range [start, end). */
  span(start: number, end: number): SourceSpan {
    return makeSourceSpan(start, end, this.lineStarts);
  }
}

export interface PosSnapshot {
  readonly pos: number;
  readonly line: number;
  readonly col: number;
}
