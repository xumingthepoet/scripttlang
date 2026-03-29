import { describe, expect, it } from "vitest";
import type { PipelineDiagnostic } from "../ir/types.js";
import { formatPipelineDiagnostic } from "./diagnostics.js";

describe("formatPipelineDiagnostic", () => {
  it("renders source locations, class, severity, and message in one stable line", () => {
    const diagnostic: PipelineDiagnostic = {
      message: "bad import",
      severity: "error",
      diagnosticClass: "compile_error",
      line: 4,
      col: 9,
      offset: 42,
      sourceFile: "/tmp/story.xml",
    };

    expect(formatPipelineDiagnostic(diagnostic)).toBe(
      "/tmp/story.xml:4:9 [compile_error] error: bad import",
    );
  });
});
