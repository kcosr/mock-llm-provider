import { describe, expect, it } from "vitest";

import { RequestParseError, parseResponsesRequest } from "../../src/protocol/request";

const KEY = "session-1";

describe("parseResponsesRequest", () => {
  it("parses a minimal request with a single user message", () => {
    const parsed = parseResponsesRequest({
      model: "mock/gpt-5",
      prompt_cache_key: KEY,
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[streamed-success] hi" }],
        },
      ],
      tools: [],
    });
    expect(parsed.model).toBe("mock/gpt-5");
    expect(parsed.promptCacheKey).toBe(KEY);
    expect(parsed.latestUserText).toBe("@mock[streamed-success] hi");
    expect(parsed.trailingToolOutputs).toEqual([]);
    expect(parsed.tools.size).toBe(0);
  });

  it("uses the last user message when multiple are present", () => {
    const parsed = parseResponsesRequest({
      prompt_cache_key: KEY,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "first" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "..." }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "second" }] },
      ],
    });
    expect(parsed.latestUserText).toBe("second");
  });

  it("accepts user messages without an explicit `type` field (pi-ai shape)", () => {
    // The OpenAI Responses API treats `type: "message"` as implicit — pi-ai's
    // `convertResponsesMessages` emits user items as `{ role, content }` with
    // no `type` field. The scenario selector must still resolve against them.
    const parsed = parseResponsesRequest({
      prompt_cache_key: KEY,
      input: [
        { role: "developer", content: "system prompt goes here" },
        {
          role: "user",
          content: [{ type: "input_text", text: "@mock[streamed-success] hi" }],
        },
      ],
    });
    expect(parsed.latestUserText).toBe("@mock[streamed-success] hi");
  });

  it("picks up trailing function_call_output items as tool results", () => {
    const parsed = parseResponsesRequest({
      prompt_cache_key: KEY,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "x" }] },
        { type: "function_call", call_id: "call_1", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "hello world" },
        { type: "function_call_output", call_id: "call_2", output: '{"ok":true}' },
      ],
    });
    expect(parsed.trailingToolOutputs).toEqual([
      { callId: "call_1", output: "hello world" },
      { callId: "call_2", output: '{"ok":true}' },
    ]);
  });

  it("ignores function_call_output that is not at the tail", () => {
    const parsed = parseResponsesRequest({
      prompt_cache_key: KEY,
      input: [
        { type: "function_call_output", call_id: "call_1", output: "earlier" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "x" }] },
      ],
    });
    expect(parsed.trailingToolOutputs).toEqual([]);
  });

  it("normalizes tool definitions into a registry keyed by name", () => {
    const parsed = parseResponsesRequest({
      prompt_cache_key: KEY,
      input: [],
      tools: [
        {
          type: "function",
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
        // ChatCompletions legacy shape — wrapped in `function`.
        {
          type: "function",
          function: { name: "legacy_tool", parameters: { type: "object" } },
        },
      ],
    });
    expect(parsed.tools.get("read")?.description).toBe("Read a file");
    expect(parsed.tools.get("legacy_tool")).toBeTruthy();
  });

  it("rejects requests missing prompt_cache_key", () => {
    expect(() => parseResponsesRequest({ input: [] })).toThrow(RequestParseError);
    expect(() => parseResponsesRequest({ input: [] })).toThrow(/prompt_cache_key is required/);
  });

  it("rejects requests with an empty prompt_cache_key", () => {
    expect(() => parseResponsesRequest({ prompt_cache_key: "", input: [] })).toThrow(
      /prompt_cache_key is required/,
    );
  });

  it("does NOT fall back to `user` as a scenario state key", () => {
    // The `user` field is OpenAI's abuse-detection bucket, not a session
    // identifier. We deliberately do not accept it as a prompt_cache_key
    // stand-in because unrelated conversations can share the same user id.
    expect(() => parseResponsesRequest({ user: "alice@example.com", input: [] })).toThrow(
      /prompt_cache_key is required/,
    );
  });

  it("throws RequestParseError for non-object bodies", () => {
    expect(() => parseResponsesRequest("oops")).toThrow(RequestParseError);
  });

  it("serializes non-string tool outputs to JSON", () => {
    const parsed = parseResponsesRequest({
      prompt_cache_key: KEY,
      input: [{ type: "function_call_output", call_id: "c", output: { ok: true } }],
    });
    expect(parsed.trailingToolOutputs[0]).toEqual({
      callId: "c",
      output: '{"ok":true}',
    });
  });
});
