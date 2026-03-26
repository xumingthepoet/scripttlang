/**
 * Validation diagnostics for the narrative language compiler.
 *
 * These types describe the diagnostic objects produced by the validate pass.
 */

/** A validation error with a source location and human-readable message. */
export interface ValidationError {
  readonly message: string;
  readonly nodeId: number;
  readonly kind: string;
  readonly span: {
    readonly line: number;
    readonly col: number;
    readonly offset: number;
  };
}
