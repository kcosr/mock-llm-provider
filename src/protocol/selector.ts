/**
 * Scenario selector parser.
 *
 * Users drive scenarios by prefixing their chat message with an inline
 * selector like `@mock[tool-call-interrupt] inspect this file`.
 *
 * The parser:
 *   - extracts the scenario id from the leading selector
 *   - returns the remainder of the message as scenario input
 *   - leaves the message unchanged if no selector is present
 *
 * The selector is anchored to the start of the message so that incidental
 * mentions of `@mock[...]` deeper in the body do not accidentally trigger it.
 */

export interface ScenarioSelection {
  id: string;
  remainder: string;
}

// Allowed scenario ids: letters, digits, dashes, underscores, dots, slashes.
const SELECTOR_RE = /^\s*@mock\[([A-Za-z0-9_.\-/]+)\]\s*/;

export function parseScenarioSelector(
  message: string | null | undefined,
): ScenarioSelection | null {
  if (typeof message !== "string") return null;
  const match = SELECTOR_RE.exec(message);
  if (!match) return null;
  const id = match[1];
  const remainder = message.slice(match[0].length);
  return { id, remainder };
}
