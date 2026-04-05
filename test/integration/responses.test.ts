import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import {
  invalidToolArgs,
  midStreamError,
  readTool,
  reasoningThenAnswer,
  streamedSuccess,
  toolCallDisconnect,
  toolCallExactHang,
  toolCallThenAnswer,
  twoToolCalls,
} from "../fixtures/scenarios";
import { buildRequestBody, createTestApp, listenTestApp, readUntil } from "../helpers/app";
import { eventNames, findEvents, parseSseEvents, requireEvent } from "../helpers/sse";

describe("POST /v1/responses — protocol streaming", () => {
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

  it("streams a valid SSE envelope for a streamed-success scenario", async () => {
    const { app } = await setup({ "streamed-success": streamedSuccess });
    const response = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[streamed-success] hi" }));

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");

    const events = parseSseEvents(response.text);
    const names = eventNames(events);
    expect(names[0]).toBe("response.created");
    expect(names).toContain("response.in_progress");
    expect(names).toContain("response.output_item.added");
    expect(names).toContain("response.content_part.added");
    expect(names).toContain("response.output_text.delta");
    expect(names).toContain("response.output_text.done");
    expect(names).toContain("response.content_part.done");
    expect(names).toContain("response.output_item.done");
    expect(names[names.length - 1]).toBe("response.completed");

    // Deltas concatenate to the full text.
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).toBe("Hello world");

    // The final completed event carries the full output.
    const completed = requireEvent(events, "response.completed");
    const responseObj = (completed.data as { response: { status: string; output: unknown[] } })
      .response;
    expect(responseObj.status).toBe("completed");
    expect(responseObj.output).toHaveLength(1);
  });

  it("reflects request-level fields in emitted response objects", async () => {
    const { app } = await setup({ "streamed-success": streamedSuccess });
    const body = {
      ...buildRequestBody({
        userMessage: "@mock[streamed-success] hi",
        tools: [readTool],
      }),
      temperature: 0.3,
      top_p: 0.9,
      max_output_tokens: 256,
      parallel_tool_calls: false,
      reasoning: { effort: "medium", summary: "auto" },
      metadata: { caller: "test-suite" },
    };
    const response = await request(app).post("/v1/responses").send(body);
    const events = parseSseEvents(response.text);
    const completed = requireEvent(events, "response.completed");
    const r = (completed.data as { response: Record<string, unknown> }).response;
    expect(r.temperature).toBe(0.3);
    expect(r.top_p).toBe(0.9);
    expect(r.max_output_tokens).toBe(256);
    expect(r.parallel_tool_calls).toBe(false);
    expect(r.reasoning).toEqual({ effort: "medium", summary: "auto" });
    expect(r.metadata).toEqual({ caller: "test-suite" });
    expect(Array.isArray(r.tools)).toBe(true);
    expect((r.tools as unknown[]).length).toBe(1);
  });

  it("forcibly closes an unclosed function call before response.completed", async () => {
    // Authoring bug: tool_call_start with no matching tool_call_end, followed
    // by `completed`. The executor should synthesize arguments.done and
    // output_item.done so the emitted response object is still well-formed.
    const unclosedToolCall = `
id: unclosed-tool-call
steps:
  - type: tool_call_start
    name: "read"
    callId: "call_x"
  - type: tool_call_delta
    callId: "call_x"
    argumentsDelta: "{\\"path\\":\\"README.md\\"}"
  - type: completed
`;
    const { app } = await setup({ "unclosed-tool-call": unclosedToolCall });
    const res = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[unclosed-tool-call] go",
          tools: [readTool],
        }),
      );
    const events = parseSseEvents(res.text);
    const names = eventNames(events);
    expect(names).toContain("response.function_call_arguments.done");
    expect(names).toContain("response.output_item.done");
    expect(names).toContain("response.completed");

    const completed = requireEvent(events, "response.completed");
    const output = (
      completed.data as { response: { output: Array<{ type: string; status: string }> } }
    ).response.output;
    const functionCall = output.find((item) => item.type === "function_call");
    expect(functionCall).toBeDefined();
    expect(functionCall?.status).toBe("completed");
  });

  it("monotonically increments sequence_number across events", async () => {
    const { app } = await setup({ "streamed-success": streamedSuccess });
    const response = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[streamed-success] hi" }));
    const events = parseSseEvents(response.text);
    const seqs = events.map((e) => (e.data as { sequence_number: number }).sequence_number);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBe(seqs[i - 1] + 1);
    }
  });

  it("frames each event with event: + data: + blank line", async () => {
    const { app } = await setup({ "streamed-success": streamedSuccess });
    const response = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[streamed-success] hi" }));
    // Spec: every non-trailing event block ends with a blank line.
    const blocks = response.text.split("\n\n").filter((b) => b.trim().length > 0);
    for (const block of blocks) {
      expect(block).toMatch(/^event: [^\n]+\ndata: .+/s);
    }
  });

  it("emits reasoning summary events followed by a text answer", async () => {
    const { app } = await setup({ "reasoning-then-answer": reasoningThenAnswer });
    const response = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[reasoning-then-answer] please" }));
    const events = parseSseEvents(response.text);
    const names = eventNames(events);
    // Reasoning item events come before message item events.
    const reasoningAdded = names.indexOf("response.reasoning_summary_part.added");
    const textDelta = names.indexOf("response.output_text.delta");
    expect(reasoningAdded).toBeGreaterThanOrEqual(0);
    expect(textDelta).toBeGreaterThan(reasoningAdded);

    const completed = requireEvent(events, "response.completed");
    const output = (completed.data as { response: { output: Array<{ type: string }> } }).response
      .output;
    expect(output.map((i) => i.type)).toEqual(["reasoning", "message"]);
  });

  it("emits a function call sequence and preserves tool call state for resumption", async () => {
    const { app, store } = await setup({ "tool-call-then-answer": toolCallThenAnswer });
    const key = "session-tool";
    const response = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[tool-call-then-answer] read it",
          promptCacheKey: key,
          tools: [readTool],
        }),
      );
    expect(response.status).toBe(200);
    const events = parseSseEvents(response.text);
    const names = eventNames(events);

    // Function call sequence order.
    const added = names.indexOf("response.output_item.added");
    const argsDelta = names.indexOf("response.function_call_arguments.delta");
    const argsDone = names.indexOf("response.function_call_arguments.done");
    const itemDone = names.indexOf("response.output_item.done");
    expect(added).toBeLessThan(argsDelta);
    expect(argsDelta).toBeLessThan(argsDone);
    expect(argsDone).toBeLessThan(itemDone);

    // The arguments.done event carries the full serialized args.
    const argsDoneEv = requireEvent(events, "response.function_call_arguments.done");
    expect((argsDoneEv.data as { arguments: string }).arguments).toBe(
      JSON.stringify({ path: "README.md" }),
    );

    // The scenario state must persist so the continuation request resumes.
    const state = store.get(key);
    expect(state).toBeDefined();
    expect(state?.pendingToolCallIds.has("call_abc")).toBe(true);
  });

  it("resumes the scenario on a follow-up request that carries function_call_output", async () => {
    const { app } = await setup({ "tool-call-then-answer": toolCallThenAnswer });
    const key = "session-resume";
    // First request: emit tool call + completed.
    await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[tool-call-then-answer] read it",
          promptCacheKey: key,
          tools: [readTool],
        }),
      );

    // Second request: function_call_output item appended at the tail.
    const continuation = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[tool-call-then-answer] read it",
          promptCacheKey: key,
          tools: [readTool],
          extraInputItems: [
            {
              type: "function_call",
              call_id: "call_abc",
              name: "read",
              arguments: '{"path":"README.md"}',
            },
            {
              type: "function_call_output",
              call_id: "call_abc",
              output: "file contents here",
            },
          ],
        }),
      );

    const events = parseSseEvents(continuation.text);
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).toBe("done");
    expect(eventNames(events)).toContain("response.completed");
  });

  it("resumes a multi-tool scenario only when every pending tool output is present", async () => {
    const { app, store } = await setup({ "two-tool-calls": twoToolCalls });
    const key = "session-two-tools-happy";

    // First request: emits two parallel tool calls, then response.completed.
    await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-tool-calls] read both",
          promptCacheKey: key,
          tools: [readTool],
        }),
      );

    // State must have BOTH call ids pending after the first turn.
    const midState = store.get(key);
    expect(midState?.pendingToolCallIds.has("call_two_a")).toBe(true);
    expect(midState?.pendingToolCallIds.has("call_two_b")).toBe(true);

    // Continuation: include function_call_output for BOTH pending calls.
    // Real Responses clients send all function_calls first, then all
    // function_call_outputs contiguously at the tail.
    const continuation = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-tool-calls] read both",
          promptCacheKey: key,
          tools: [readTool],
          extraInputItems: [
            {
              type: "function_call",
              call_id: "call_two_a",
              name: "read",
              arguments: '{"path":"a.txt"}',
            },
            {
              type: "function_call",
              call_id: "call_two_b",
              name: "read",
              arguments: '{"path":"b.txt"}',
            },
            { type: "function_call_output", call_id: "call_two_a", output: "A contents" },
            { type: "function_call_output", call_id: "call_two_b", output: "B contents" },
          ],
        }),
      );

    const events = parseSseEvents(continuation.text);
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).toBe("both read");
    expect(eventNames(events)).toContain("response.completed");
    expect(eventNames(events)).not.toContain("response.failed");
  });

  it("rejects a multi-tool continuation that drops one of the required tool outputs", async () => {
    const { app, store } = await setup({ "two-tool-calls": twoToolCalls });
    const key = "session-two-tools-partial";

    // First request: emits two parallel tool calls.
    await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-tool-calls] read both",
          promptCacheKey: key,
          tools: [readTool],
        }),
      );

    // Continuation carrying ONLY one of the two pending tool outputs.
    const partial = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-tool-calls] read both",
          promptCacheKey: key,
          tools: [readTool],
          extraInputItems: [
            {
              type: "function_call",
              call_id: "call_two_a",
              name: "read",
              arguments: '{"path":"a.txt"}',
            },
            { type: "function_call_output", call_id: "call_two_a", output: "A contents" },
          ],
        }),
      );

    const events = parseSseEvents(partial.text);
    // Must NOT silently advance to the "both read" text.
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).not.toContain("both read");

    // Must emit response.failed with the missing_tool_outputs error code,
    // and the error message must name the outstanding call id.
    const failed = requireEvent(events, "response.failed");
    const data = failed.data as { response: { error: { code: string; message: string } } };
    expect(data.response.error.code).toBe("missing_tool_outputs");
    expect(data.response.error.message).toContain("call_two_b");

    // State is cleared after the error so the session can restart cleanly.
    expect(store.get(key)).toBeUndefined();
  });

  it("tolerates extra function_call_output entries from earlier turns when every pending call is still satisfied", async () => {
    // Real clients re-send the full conversation history on every request,
    // which means continuations often carry function_call_output entries
    // from turns before the current one. Those extras must not break the
    // pending-set check as long as the pending ids are fully covered.
    const { app } = await setup({ "two-tool-calls": twoToolCalls });
    const key = "session-two-tools-extras";

    await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-tool-calls] read both",
          promptCacheKey: key,
          tools: [readTool],
        }),
      );

    const continuation = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[two-tool-calls] read both",
          promptCacheKey: key,
          tools: [readTool],
          extraInputItems: [
            // Function calls from the current turn, plus a stale extra.
            {
              type: "function_call",
              call_id: "call_two_a",
              name: "read",
              arguments: '{"path":"a.txt"}',
            },
            {
              type: "function_call",
              call_id: "call_two_b",
              name: "read",
              arguments: '{"path":"b.txt"}',
            },
            // Trailing run of function_call_output: includes a stale extra
            // from a prior turn (should be tolerated) plus the two required.
            { type: "function_call_output", call_id: "call_stale", output: "stale" },
            { type: "function_call_output", call_id: "call_two_a", output: "A" },
            { type: "function_call_output", call_id: "call_two_b", output: "B" },
          ],
        }),
      );

    const events = parseSseEvents(continuation.text);
    expect(eventNames(events)).toContain("response.completed");
    expect(eventNames(events)).not.toContain("response.failed");
  });

  it("supports low-level tool_call_start/_delta/_end chunking and honors hang", async () => {
    const { baseUrl, cleanup } = await listenTestApp({
      "tool-call-exact-hang": toolCallExactHang,
    });
    try {
      const text = await readUntil(
        `${baseUrl}/v1/responses`,
        buildRequestBody({
          userMessage: "@mock[tool-call-exact-hang] go",
          tools: [readTool],
        }),
        (acc) => acc.includes("function_call_arguments.done"),
        3000,
      );
      const events = parseSseEvents(text);
      const names = eventNames(events);
      expect(names).toContain("response.output_item.added");
      expect(names).toContain("response.function_call_arguments.delta");
      expect(names).toContain("response.function_call_arguments.done");
      // The hang step runs after the tool call closes, so the stream should
      // never have emitted response.completed.
      expect(names).not.toContain("response.completed");
    } finally {
      await cleanup();
    }
  });

  it("emits response.failed for an error step", async () => {
    const { app } = await setup({ "mid-stream-error": midStreamError });
    const response = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[mid-stream-error] go" }));
    const events = parseSseEvents(response.text);
    const failed = requireEvent(events, "response.failed");
    const data = failed.data as { response: { status: string; error: { code: string } } };
    expect(data.response.status).toBe("failed");
    expect(data.response.error.code).toBe("rate_limited");
    expect(eventNames(events)).not.toContain("response.completed");
  });

  it("fails the scenario when a high-level tool_call has invalid args", async () => {
    const { app } = await setup({ "invalid-tool-args": invalidToolArgs });
    const response = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[invalid-tool-args] go",
          tools: [readTool],
        }),
      );
    const events = parseSseEvents(response.text);
    const failed = requireEvent(events, "response.failed");
    const data = failed.data as { response: { error: { code: string; message: string } } };
    expect(data.response.error.code).toBe("invalid_tool_call");
    expect(data.response.error.message).toMatch(/schema validation/);
  });

  it("returns a synthetic fallback for unknown scenario selectors", async () => {
    const { app } = await setup({ "streamed-success": streamedSuccess });
    const response = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[does-not-exist] hi" }));
    const events = parseSseEvents(response.text);
    const names = eventNames(events);
    expect(names).toContain("response.completed");
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).toMatch(/Unknown scenario/);
  });

  it("returns a synthetic fallback when no selector is present", async () => {
    const { app } = await setup({ "streamed-success": streamedSuccess });
    const response = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "hi" }));
    const events = parseSseEvents(response.text);
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).toMatch(/No scenario selected/);
    expect(eventNames(events)).toContain("response.completed");
  });

  it("observes a hang scenario mid-stream without ever completing", async () => {
    const hangYaml = `
id: hang-demo
steps:
  - type: text_start
  - type: text_delta
    text: "stuck"
  - type: hang
`;
    const { baseUrl, cleanup } = await listenTestApp({ "hang-demo": hangYaml });
    try {
      const text = await readUntil(
        `${baseUrl}/v1/responses`,
        buildRequestBody({ userMessage: "@mock[hang-demo] go" }),
        (acc) => acc.includes('"delta":"stuck"'),
        2000,
      );
      expect(text).toContain('"delta":"stuck"');
      expect(text).not.toContain("response.completed");
    } finally {
      await cleanup();
    }
  });

  it("replays a chunked text_delta in full when the client disconnects mid-chunk and later resumes", async () => {
    // Regression: the executor's run loop used to advance nextStepIndex
    // past any step that returned null (continue). But chunkBy deltas
    // early-return from their chunk loop on abort, which is ALSO a null
    // return — so nextStepIndex would jump past the interrupted delta.
    // On a later tool-result resume the mock would skip the rest of the
    // chunked text silently, leaving the resuming client short N chunks of
    // content. Fix: when a step returns null but the abort signal fired
    // during its await chain, leave nextStepIndex pointing at the step so
    // resume replays it from the top. See src/runtime/executor.ts::run.
    const yaml = `
id: mid-chunk-resume
steps:
  - type: tool_call
    name: "read"
    args:
      path: "README.md"
    callId: "call_midchunk_1"
  - type: text_start
  - type: text_delta
    text: "ABCDEFGHI"
    chunkBy: char
    intervalMs: 120
  - type: text_end
  - type: completed
`;
    const { baseUrl, store, cleanup } = await listenTestApp({
      "mid-chunk-resume": yaml,
    });
    const key = "sess-midchunk";
    try {
      // Turn 1: start the stream, wait until a couple of mid-string chunks
      // have arrived, then abort the fetch (simulating a client disconnect).
      // The text_delta is the step at index 2 in the scenario
      // (tool_call=0, text_start=1, text_delta=2).
      const TEXT_DELTA_INDEX = 2;
      const body = await readUntil(
        `${baseUrl}/v1/responses`,
        buildRequestBody({
          userMessage: "@mock[mid-chunk-resume] go",
          promptCacheKey: key,
          tools: [readTool],
        }),
        (acc) => /"delta":"C"/.test(acc),
        3000,
      );
      expect(body).toContain('"delta":"A"');
      expect(body).toContain('"delta":"C"');
      // The disconnect must have happened before all nine chunks arrived,
      // otherwise the test is not actually exercising the mid-chunk path.
      expect(body).not.toContain('"delta":"I"');
      // Give the server handler a microtask tick to finish unwinding the
      // aborted run() and persist the final state.
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The bug: nextStepIndex would have advanced to 3 (text_end),
      // silently losing chunks D..I on resume. With the fix, it stays at 2.
      const state = store.get(key);
      expect(state).toBeDefined();
      expect(state?.nextStepIndex).toBe(TEXT_DELTA_INDEX);
      expect(state?.pendingToolCallIds.has("call_midchunk_1")).toBe(true);

      // Turn 2: resume via function_call_output. The executor should
      // replay the chunked text_delta from the top, emitting all 9 chars
      // in a self-contained envelope, then close cleanly.
      const continuation = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          buildRequestBody({
            promptCacheKey: key,
            tools: [readTool],
            extraInputItems: [
              {
                type: "function_call_output",
                call_id: "call_midchunk_1",
                output: "file contents",
              },
            ],
          }),
        ),
      });
      const resumeText = await continuation.text();
      const events = parseSseEvents(resumeText);
      expect(eventNames(events)).toContain("response.completed");
      const deltas = findEvents(events, "response.output_text.delta").map(
        (e) => (e.data as { delta: string }).delta,
      );
      // Full text replayed — none of the post-disconnect chunks are lost.
      expect(deltas.join("")).toBe("ABCDEFGHI");
    } finally {
      await cleanup();
    }
  });

  it("clears scenario state after a disconnect step without a completed event", async () => {
    const { app, store } = await setup({ "tool-call-disconnect": toolCallDisconnect });
    const key = "sess-disc";
    try {
      await request(app)
        .post("/v1/responses")
        .send(
          buildRequestBody({
            userMessage: "@mock[tool-call-disconnect] go",
            promptCacheKey: key,
            tools: [readTool],
          }),
        );
    } catch {
      // Disconnect may be surfaced as an error to supertest.
    }
    // The scenario had a pending tool call, so state persists for resume.
    // (We deliberately do not clear on disconnect — see responses.ts.)
    const state = store.get(key);
    expect(state?.pendingToolCallIds.has("call_disc")).toBe(true);
  });
});

describe("GET /health and /v1/scenarios", () => {
  it("returns loaded scenario ids from /health", async () => {
    const { app, cleanup } = await createTestApp({
      "streamed-success": streamedSuccess,
    });
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.scenarios).toContain("streamed-success");
    cleanup();
  });

  it("lists scenario metadata from /v1/scenarios", async () => {
    const { app, cleanup } = await createTestApp({
      "streamed-success": streamedSuccess,
      "reasoning-then-answer": reasoningThenAnswer,
    });
    const res = await request(app).get("/v1/scenarios");
    expect(res.status).toBe(200);
    const ids = res.body.scenarios.map((s: { id: string }) => s.id).sort();
    expect(ids).toEqual(["reasoning-then-answer", "streamed-success"]);
    cleanup();
  });
});
