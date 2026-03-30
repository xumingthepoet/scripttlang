/**
 * Normalization pass — transforms QAST into the normalized form.
 */

import type { Env } from "../env/index.js";
import type { QAst } from "../qast/types.js";
import {
  canonicalizeDeclaredNameList,
  canonicalizeXmlFriendlyCodeSurface,
  normalizeCodeSurface,
  normalizeStringLiterals,
} from "./code-surface.js";
import { resetNormIds } from "./builders.js";
import { initializeInlineAttrState } from "./inline-attrs.js";
import { normalizeNode } from "./node-normalize.js";

export {
  canonicalizeDeclaredNameList,
  canonicalizeXmlFriendlyCodeSurface,
  normalizeCodeSurface,
  normalizeStringLiterals,
};

export function normalizeQast(root: QAst, compileEnv?: Env): QAst {
  initializeInlineAttrState(root, compileEnv);
  resetNormIds();
  return normalizeNode(root);
}
