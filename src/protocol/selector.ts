/**
 * Scenario selector parser.
 *
 * Users drive scenarios by prefixing their chat message with an inline
 * selector like `@mock[tool-call-interrupt] inspect this file`.
 *
 * The parser:
 *   - extracts the scenario id from a selector that is anchored to the
 *     start of any line in the message
 *   - returns the remainder of the message (everything after the selector)
 *     as scenario input
 *   - leaves the message unchanged if no selector is present
 *
 * Anchoring to the start of a *line* (not just the start of the whole
 * message) lets clients prepend session context — e.g. a `<context ...>`
 * preamble describing the current view — ahead of the user's actual text
 * without breaking selector resolution, while still preventing incidental
 * mid-sentence mentions of `@mock[...]` from triggering a scenario.
 * Leading indentation before the selector (spaces/tabs only, not
 * newlines) is tolerated.
 */

export interface ScenarioSelection {
  id: string;
  remainder: string;
}

// Allowed scenario ids: letters, digits, dashes, underscores, dots, slashes.
// `[ \t]*` (not `\s*`) at the front so the `^` multiline anchor actually
// means "start of a line" — `\s` would otherwise swallow the preceding
// newline and defeat the anchor.
const SELECTOR_RE = /^[ \t]*@mock\[([A-Za-z0-9_.\-/]+)\]\s*/m;

export function parseScenarioSelector(
  message: string | null | undefined,
): ScenarioSelection | null {
  if (typeof message !== "string") return null;
  const match = SELECTOR_RE.exec(message);
  if (!match) return null;
  const id = match[1];
  // Use match.index because the match may not be at position 0 (multi-line
  // mode — the selector can live on any line, not just the first).
  const remainder = message.slice(match.index + match[0].length);
  return { id, remainder };
}
