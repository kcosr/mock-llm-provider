/**
 * Inline YAML fixtures shared across integration tests. Each fixture is a
 * minimal scenario targeting one or two specific behaviors — keep them
 * focused so the asserting tests are easy to read alongside them.
 *
 * When adding a new fixture here, think about whether it's widely reusable
 * (shared fixture) or specific to one test case (keep it inline at the call
 * site). Over-centralizing makes tests harder to scan.
 */

export const streamedSuccess = `
id: streamed-success
steps:
  - type: text_start
  - type: text_delta
    text: "Hello"
  - type: text_delta
    text: " world"
  - type: text_end
  - type: completed
`;

export const reasoningThenAnswer = `
id: reasoning-then-answer
steps:
  - type: reasoning_start
  - type: reasoning_delta
    text: "thinking"
  - type: reasoning_end
  - type: text_start
  - type: text_delta
    text: "answer"
  - type: text_end
  - type: completed
`;

export const toolCallThenAnswer = `
id: tool-call-then-answer
steps:
  - type: tool_call
    name: "read"
    args:
      path: "README.md"
    callId: "call_abc"
  - type: completed
  - type: text_start
  - type: text_delta
    text: "done"
  - type: text_end
  - type: completed
`;

export const toolCallExactHang = `
id: tool-call-exact-hang
steps:
  - type: tool_call_start
    name: "read"
    callId: "call_hang"
    itemId: "fc_call_hang"
  - type: tool_call_delta
    callId: "call_hang"
    argumentsDelta: "{\\"path\\":\\"README.md\\"}"
  - type: tool_call_end
    callId: "call_hang"
  - type: hang
`;

export const midStreamError = `
id: mid-stream-error
steps:
  - type: text_start
  - type: text_delta
    text: "partial"
  - type: error
    code: "rate_limited"
    message: "Too fast"
`;

export const toolCallDisconnect = `
id: tool-call-disconnect
steps:
  - type: tool_call
    name: "read"
    args:
      path: "README.md"
    callId: "call_disc"
  - type: disconnect
`;

export const invalidToolArgs = `
id: invalid-tool-args
steps:
  - type: tool_call
    name: "read"
    args:
      wrong: "no path field"
  - type: completed
`;

export const twoToolCalls = `
id: two-tool-calls
steps:
  - type: tool_call
    name: "read"
    args:
      path: "a.txt"
    callId: "call_two_a"
  - type: tool_call
    name: "read"
    args:
      path: "b.txt"
    callId: "call_two_b"
  - type: completed
  - type: text_start
  - type: text_delta
    text: "both read"
  - type: text_end
  - type: completed
`;

// -----------------------------------------------------------------------------
// Reusable tool definitions for scenarios that reference tool calls
// -----------------------------------------------------------------------------

export const readTool = {
  name: "read",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
};
