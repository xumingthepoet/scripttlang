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
 * This module is loaded only after `<require module="stdlib"/>` enters the
 * expansion environment, so stdlib.choice follows the ordinary require route.
 *
 * Task 136: replaces the injected choice builtin with a stdlib macro loaded
 * through normal require resolution.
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
