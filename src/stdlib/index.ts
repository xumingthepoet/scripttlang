import { readFileSync } from "node:fs";

/**
 * Kernel standard library source.
 *
 * The canonical stdlib lives as XML alongside the TypeScript implementation so
 * it can evolve as ordinary scriptlang source rather than as TS string literals.
 */
export const STDLIB_SOURCE = readFileSync(
  new URL("./stdlib.xml", import.meta.url),
  "utf8",
).trim();
