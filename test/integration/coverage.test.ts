import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { readTool } from "../fixtures/scenarios";
import { buildRequestBody, createTestApp } from "../helpers/app";
import { eventNames, findEvents, parseSseEvents, requireEvent } from "../helpers/sse";

/**
 * Behavior coverage that isn't exercised by the main responses / protocol
 * tests. Each test targets one specific edge case in a minimal inline
 * scenario so failures are easy to attribute.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    const next = cleanups.pop();
    if (next) next();
  }
});

async function setup(scenarios: Record<string, string>) {
  const built = await createTestApp(scenarios);
  cleanups.push(built.cleanup);
  return built;
}

// ---------------------------------------------------------------------------
// Auto-start fallbacks
// ---------------------------------------------------------------------------

describe("auto-start behavior for delta steps", () => {
  it("text_delta without a preceding text_start opens a message item implicitly", async () => {
    const yaml = `
id: implicit-text
steps:
  - type: text_delta
    text: "no explicit start"
  - type: text_end
  - type: completed
`;
    const { app } = await setup({ "implicit-text": yaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[implicit-text] go" }));
    const events = parseSseEvents(res.text);
    const names = eventNames(events);
    const addedIdx = names.indexOf("response.output_item.added");
    const partIdx = names.indexOf("response.content_part.added");
    const deltaIdx = names.indexOf("response.output_text.delta");
    expect(addedIdx).toBeGreaterThanOrEqual(0);
    expect(partIdx).toBeGreaterThan(addedIdx);
    expect(deltaIdx).toBeGreaterThan(partIdx);
  });

  it("reasoning_delta without a preceding reasoning_start opens a reasoning item implicitly", async () => {
    const yaml = `
id: implicit-reasoning
steps:
  - type: reasoning_delta
    text: "no explicit start"
  - type: reasoning_end
  - type: completed
`;
    const { app } = await setup({ "implicit-reasoning": yaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[implicit-reasoning] go" }));
    const events = parseSseEvents(res.text);
    const names = eventNames(events);
    expect(names).toContain("response.output_item.added");
    expect(names).toContain("response.reasoning_summary_part.added");
    expect(names).toContain("response.reasoning_summary_text.delta");
  });
});

// ---------------------------------------------------------------------------
// Multiple output items of the same kind in one response
// ---------------------------------------------------------------------------

describe("multiple output items per response", () => {
  it("emits two reasoning items with distinct ids and output indexes", async () => {
    const yaml = `
id: two-reasoning
steps:
  - type: reasoning_start
  - type: reasoning_delta
    text: "first thought"
  - type: reasoning_end
  - type: reasoning_start
  - type: reasoning_delta
    text: "second thought"
  - type: reasoning_end
  - type: text_start
  - type: text_delta
    text: "done"
  - type: text_end
  - type: completed
`;
    const { app } = await setup({ "two-reasoning": yaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[two-reasoning] go" }));
    const events = parseSseEvents(res.text);
    const completed = requireEvent(events, "response.completed");
    const output = (completed.data as { response: { output: Array<{ type: string; id: string }> } })
      .response.output;
    const types = output.map((i) => i.type);
    expect(types).toEqual(["reasoning", "reasoning", "message"]);
    // Item ids must be unique.
    const ids = output.map((i) => i.id);
    expect(new Set(ids).size).toBe(output.length);
  });

  it("emits two message items with distinct ids", async () => {
    const yaml = `
id: two-messages
steps:
  - type: text_start
  - type: text_delta
    text: "first message"
  - type: text_end
  - type: text_start
  - type: text_delta
    text: "second message"
  - type: text_end
  - type: completed
`;
    const { app } = await setup({ "two-messages": yaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[two-messages] go" }));
    const events = parseSseEvents(res.text);
    const completed = requireEvent(events, "response.completed");
    const output = (
      completed.data as {
        response: {
          output: Array<{
            type: string;
            id: string;
            content: Array<{ type: string; text: string }>;
          }>;
        };
      }
    ).response.output;
    expect(output).toHaveLength(2);
    expect(output[0].type).toBe("message");
    expect(output[1].type).toBe("message");
    expect(output[0].id).not.toBe(output[1].id);
    expect(output[0].content[0].text).toBe("first message");
    expect(output[1].content[0].text).toBe("second message");
  });
});

// ---------------------------------------------------------------------------
// Terminal-after-partial combinations
// ---------------------------------------------------------------------------

describe("terminal steps mid-stream", () => {
  it("emits response.completed with status cancelled after partial text", async () => {
    const yaml = `
id: partial-then-cancel
steps:
  - type: text_start
  - type: text_delta
    text: "here is some"
  - type: cancelled
`;
    const { app } = await setup({ "partial-then-cancel": yaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[partial-then-cancel] go" }));
    const events = parseSseEvents(res.text);
    const completed = requireEvent(events, "response.completed");
    const r = (
      completed.data as {
        response: {
          status: string;
          output: Array<{ type: string; content: Array<{ text: string }> }>;
        };
      }
    ).response;
    expect(r.status).toBe("cancelled");
    // The message item should be force-closed with whatever text was emitted.
    const message = r.output.find((i) => i.type === "message");
    expect(message?.content[0].text).toBe("here is some");
  });

  it("emits response.failed immediately after a tool call without an intermediate completed", async () => {
    const yaml = `
id: tool-then-error
steps:
  - type: tool_call
    name: "read"
    args:
      path: "README.md"
    callId: "call_broken_1"
  - type: error
    code: "upstream_failure"
    message: "tool exploded before we could finish"
`;
    const { app } = await setup({ "tool-then-error": yaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[tool-then-error] go",
          tools: [readTool],
        }),
      );
    const events = parseSseEvents(res.text);
    const names = eventNames(events);
    expect(names).toContain("response.function_call_arguments.done");
    const failed = requireEvent(events, "response.failed");
    const data = failed.data as { response: { error: { code: string } } };
    expect(data.response.error.code).toBe("upstream_failure");
    expect(names).not.toContain("response.completed");
  });
});

// ---------------------------------------------------------------------------
// Multi-turn tool chains
// ---------------------------------------------------------------------------

describe("multi-turn tool chains", () => {
  it("handles two separate tool-call rounds across three HTTP requests", async () => {
    const yaml = `
id: two-turn-chain
steps:
  # Turn 1: first tool call.
  - type: tool_call
    name: "read"
    args:
      path: "a.txt"
    callId: "call_chain_a"
  - type: completed
  # Turn 2: second tool call (after first output arrives).
  - type: tool_call
    name: "read"
    args:
      path: "b.txt"
    callId: "call_chain_b"
  - type: completed
  # Turn 3: final answer.
  - type: text_start
  - type: text_delta
    text: "all done"
  - type: text_end
  - type: completed
`;
    const { app, store } = await setup({ "two-turn-chain": yaml });
    const key = "chain-session";

    // Turn 1 — emits first tool call and completes.
    const turn1 = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-turn-chain] run",
          promptCacheKey: key,
          tools: [readTool],
        }),
      );
    let events = parseSseEvents(turn1.text);
    expect(eventNames(events)).toContain("response.completed");
    expect(store.get(key)?.pendingToolCallIds.has("call_chain_a")).toBe(true);

    // Turn 2 — client returns first tool output; scenario emits second tool call.
    const turn2 = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-turn-chain] run",
          promptCacheKey: key,
          tools: [readTool],
          extraInputItems: [
            {
              type: "function_call",
              call_id: "call_chain_a",
              name: "read",
              arguments: '{"path":"a.txt"}',
            },
            { type: "function_call_output", call_id: "call_chain_a", output: "A contents" },
          ],
        }),
      );
    events = parseSseEvents(turn2.text);
    expect(eventNames(events)).toContain("response.function_call_arguments.done");
    expect(store.get(key)?.pendingToolCallIds.has("call_chain_b")).toBe(true);
    expect(store.get(key)?.pendingToolCallIds.has("call_chain_a")).toBe(false);

    // Turn 3 — second tool output arrives; scenario emits final text answer.
    const turn3 = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-turn-chain] run",
          promptCacheKey: key,
          tools: [readTool],
          extraInputItems: [
            {
              type: "function_call",
              call_id: "call_chain_a",
              name: "read",
              arguments: '{"path":"a.txt"}',
            },
            {
              type: "function_call",
              call_id: "call_chain_b",
              name: "read",
              arguments: '{"path":"b.txt"}',
            },
            { type: "function_call_output", call_id: "call_chain_a", output: "A contents" },
            { type: "function_call_output", call_id: "call_chain_b", output: "B contents" },
          ],
        }),
      );
    events = parseSseEvents(turn3.text);
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).toBe("all done");
    // Scenario exhausted → state cleared.
    expect(store.get(key)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Text + tool call composite in one response
// ---------------------------------------------------------------------------

describe("text and tool call coexisting in one response", () => {
  it("emits text output followed by a function_call item in the same assistant turn", async () => {
    const yaml = `
id: text-plus-tool
steps:
  - type: text_start
  - type: text_delta
    text: "Let me read the file."
  - type: text_end
  - type: tool_call
    name: "read"
    args:
      path: "README.md"
    callId: "call_mix_1"
  - type: completed
`;
    const { app } = await setup({ "text-plus-tool": yaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[text-plus-tool] go",
          tools: [readTool],
        }),
      );
    const events = parseSseEvents(res.text);
    const completed = requireEvent(events, "response.completed");
    const output = (
      completed.data as {
        response: { output: Array<{ type: string; call_id?: string }> };
      }
    ).response.output;
    expect(output.map((i) => i.type)).toEqual(["message", "function_call"]);
    expect(output[1].call_id).toBe("call_mix_1");
  });
});
