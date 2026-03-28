/**
 * Kernel standard library macros.
 *
 * Per goal.txt §5.2: high-level capabilities should be provided through
 * standard library macros, not by expanding the compiler core.
 *
 * The choice macro is the first kernel macro. It transforms the surface
 * `<choice>` form into the expanded core-node form (TEXT, INPUT, IF, etc.)
 * using the same logic as expandChoiceMacroArg.
 *
 * This module is prepended to every compilation unit so that the choice
 * macro is always available without requiring an explicit <require> or <use>.
 *
 * Task 136: Replaces the injected BUILTIN_CHOICE_MACRO with a genuine
 * macro loaded through normal require resolution.
 */

export const STDLIB_SOURCE = `
<module name="stdlib">
  <macro name="stdlib.choice">
    <quote>
      <unquote code="__expand_choice__(__arg_0__)"/>
    </quote>
  </macro>
</module>
`.trim();
