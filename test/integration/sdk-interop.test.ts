import * as fs from "node:fs";
import * as path from "node:path";

import OpenAI from "openai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildRequestBody, listenTestApp } from "../helpers/app";

/**
 * End-to-end smoke tests: point the real OpenAI Node SDK at the mock and
 * assert it parses every canonical event path without its accumulator
 * throwing. These tests validate wire-protocol fidelity in a way the
 * synthetic SSE parser tests cannot — any drift between our event shapes and
 * what the SDK's streaming parser expects will trip here, even when the raw
 * event dump still looks plausible to a human.
 *
 * The SDK's strict accumulator requires, among other things:
 *   - `response.created` to be the literal first event
 *   - `content_part.added` before any `output_text.delta` for an item
 *   - `output_item.added` to carry a function_call item with `arguments: ""`
 *     before any `function_call_arguments.delta` can append to it
 *   - `output_index` / `content_index` to point at items the SDK has already
 *     seen via `output_item.added` / `content_part.added`
 */

const STREAMED_SUCCESS = `
id: streamed-success
steps:
  - type: text_start
  - type: text_delta
    text: "Hello from the mock"
  - type: text_end
  - type: completed
`;

const TOOL_CALL_THEN_ANSWER = `
id: tool-call-then-answer
steps:
  - type: tool_call
    name: "read"
    args:
      path: "README.md"
    callId: "call_interop_1"
  - type: completed
  - type: text_start
  - type: text_delta
    text: "Read it, done."
  - type: text_end
  - type: completed
`;

const REASONING_THEN_ANSWER = `
id: reasoning-then-answer
steps:
  - type: reasoning_start
  - type: reasoning_delta
    text: "Thinking..."
  - type: reasoning_end
  - type: text_start
  - type: text_delta
    text: "Answer."
  - type: text_end
  - type: completed
`;

const MULTI_ITEM_RESPONSE = `
id: multi-item-response
steps:
  - type: reasoning_start
  - type: reasoning_delta
    text: "Plan the work."
  - type: reasoning_end
  - type: text_start
  - type: text_delta
    text: "Here is the plan. "
  - type: text_delta
    text: "Calling a tool next."
  - type: text_end
  - type: tool_call
    name: "read"
    args:
      path: "README.md"
    callId: "call_multi_1"
  - type: completed
`;

const MULTI_TOOL_CALLS = `
id: multi-tool-calls
steps:
  - type: tool_call
    name: "read"
    args:
      path: "a.txt"
    callId: "call_multi_a"
  - type: tool_call
    name: "read"
    args:
      path: "b.txt"
    callId: "call_multi_b"
  - type: completed
`;

const CHUNKED_TOOL_CALL = `
id: chunked-tool-call
steps:
  - type: tool_call_start
    name: "read"
    callId: "call_chunked"
    itemId: "fc_call_chunked"
  - type: tool_call_delta
    callId: "call_chunked"
    argumentsDelta: "{\\"pa"
  - type: tool_call_delta
    callId: "call_chunked"
    argumentsDelta: "th\\":\\""
  - type: tool_call_delta
    callId: "call_chunked"
    argumentsDelta: "README"
  - type: tool_call_delta
    callId: "call_chunked"
    argumentsDelta: ".md\\"}"
  - type: tool_call_end
    callId: "call_chunked"
  - type: completed
`;

const MID_STREAM_ERROR = `
id: mid-stream-error
steps:
  - type: text_start
  - type: text_delta
    text: "starting"
  - type: error
    code: "rate_limited"
    message: "Too fast"
`;

const CANCELLED_TURN = `
id: cancelled-turn
steps:
  - type: text_start
  - type: text_delta
    text: "partial answer"
  - type: text_end
  - type: cancelled
`;

const READ_TOOL = {
  type: "function" as const,
  name: "read",
  description: "Read a file from disk",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
  strict: true,
};

/**
 * Tool set used by the parameterized canonical-scenario loop — mirrors the
 * read-only tools pi-mono / the assistant client exposes so every canonical
 * scenario that references a tool resolves against this set.
 */
const PI_MONO_READ_ONLY_TOOLS = [
  READ_TOOL,
  {
    type: "function" as const,
    name: "ls",
    description: "List a directory",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, limit: { type: "number" } },
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: "function" as const,
    name: "grep",
    description: "Search file contents",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        ignoreCase: { type: "boolean" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: "function" as const,
    name: "find",
    description: "Locate files by glob",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        limit: { type: "number" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    strict: false,
  },
];

describe("OpenAI SDK interop", () => {
  let harness: Awaited<ReturnType<typeof listenTestApp>> | null = null;
  let client: OpenAI;

  beforeEach(async () => {
    harness = await listenTestApp({
      "streamed-success": STREAMED_SUCCESS,
      "tool-call-then-answer": TOOL_CALL_THEN_ANSWER,
      "reasoning-then-answer": REASONING_THEN_ANSWER,
      "multi-item-response": MULTI_ITEM_RESPONSE,
      "multi-tool-calls": MULTI_TOOL_CALLS,
      "chunked-tool-call": CHUNKED_TOOL_CALL,
      "mid-stream-error": MID_STREAM_ERROR,
      "cancelled-turn": CANCELLED_TURN,
    });
    client = new OpenAI({
      baseURL: `${harness.baseUrl}/v1`,
      apiKey: "mock",
    });
  });

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  // ---------------------------------------------------------------------------
  // Simple turns
  // ---------------------------------------------------------------------------

  it("parses a streamed-success turn end-to-end", async () => {
    const body = buildRequestBody({
      userMessage: "@mock[streamed-success] say hi",
      promptCacheKey: "sdk-1",
    });
    const stream = await client.responses.create({
      model: body.model as string,
      input: body.input as never,
      prompt_cache_key: body.prompt_cache_key as string,
      stream: true,
    });

    const events: string[] = [];
    const deltaPieces: string[] = [];
    let finalResponse: { status?: string; output?: Array<{ type: string }> } | undefined;

    for await (const event of stream) {
      events.push(event.type);
      if (event.type === "response.output_text.delta") {
        deltaPieces.push(event.delta);
      } else if (event.type === "response.completed") {
        finalResponse = event.response;
      }
    }

    expect(events[0]).toBe("response.created");
    expect(events).toContain("response.in_progress");
    expect(events).toContain("response.output_item.added");
    expect(events).toContain("response.content_part.added");
    expect(events).toContain("response.output_text.delta");
    expect(events).toContain("response.output_text.done");
    expect(events).toContain("response.content_part.done");
    expect(events).toContain("response.output_item.done");
    expect(events[events.length - 1]).toBe("response.completed");

    expect(deltaPieces.join("")).toBe("Hello from the mock");
    expect(finalResponse?.status).toBe("completed");
    expect(finalResponse?.output).toHaveLength(1);
    expect(finalResponse?.output?.[0].type).toBe("message");
  });

  it("parses a reasoning + answer turn end-to-end", async () => {
    const body = buildRequestBody({
      userMessage: "@mock[reasoning-then-answer] go",
      promptCacheKey: "sdk-reasoning",
    });
    const stream = await client.responses.create({
      model: body.model as string,
      input: body.input as never,
      prompt_cache_key: body.prompt_cache_key as string,
      stream: true,
    });

    const types: string[] = [];
    for await (const event of stream) {
      types.push(event.type);
    }

    expect(types).toContain("response.reasoning_summary_part.added");
    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).toContain("response.reasoning_summary_text.done");
    expect(types).toContain("response.output_text.delta");
    expect(types[types.length - 1]).toBe("response.completed");
  });

  // ---------------------------------------------------------------------------
  // SDK final-response aggregation
  // ---------------------------------------------------------------------------

  it("stream.finalResponse() aggregates message text content correctly", async () => {
    const stream = client.responses.stream({
      model: "mock",
      stream: true,
      prompt_cache_key: "sdk-final-msg",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[streamed-success] hi" }],
        },
      ],
    });
    const finalResponse = await stream.finalResponse();
    expect(finalResponse.status).toBe("completed");
    expect(finalResponse.output).toHaveLength(1);
    const message = finalResponse.output[0];
    expect(message.type).toBe("message");
    if (message.type === "message") {
      expect(message.content).toHaveLength(1);
      const part = message.content[0];
      expect(part.type).toBe("output_text");
      if (part.type === "output_text") {
        expect(part.text).toBe("Hello from the mock");
      }
    }
  });

  it("stream.finalResponse() aggregates function call arguments correctly", async () => {
    const stream = client.responses.stream({
      model: "mock",
      stream: true,
      prompt_cache_key: "sdk-final-fc",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[tool-call-then-answer] read it" }],
        },
      ],
      tools: [READ_TOOL],
    });
    const finalResponse = await stream.finalResponse();
    expect(finalResponse.status).toBe("completed");
    expect(finalResponse.output).toHaveLength(1);
    const fc = finalResponse.output[0];
    expect(fc.type).toBe("function_call");
    if (fc.type === "function_call") {
      expect(fc.call_id).toBe("call_interop_1");
      expect(fc.name).toBe("read");
      expect(JSON.parse(fc.arguments)).toEqual({ path: "README.md" });
    }
  });

  // ---------------------------------------------------------------------------
  // Multi-item responses
  // ---------------------------------------------------------------------------

  it("parses a multi-item response with reasoning + message + function_call in a single turn", async () => {
    const stream = client.responses.stream({
      model: "mock",
      stream: true,
      prompt_cache_key: "sdk-multi-item",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[multi-item-response] go" }],
        },
      ],
      tools: [READ_TOOL],
    });
    const finalResponse = await stream.finalResponse();
    expect(finalResponse.status).toBe("completed");
    const types = finalResponse.output.map((item) => item.type);
    expect(types).toEqual(["reasoning", "message", "function_call"]);

    const message = finalResponse.output[1];
    if (message.type === "message") {
      const part = message.content[0];
      if (part.type === "output_text") {
        expect(part.text).toBe("Here is the plan. Calling a tool next.");
      }
    }

    const fc = finalResponse.output[2];
    if (fc.type === "function_call") {
      expect(fc.call_id).toBe("call_multi_1");
      expect(JSON.parse(fc.arguments)).toEqual({ path: "README.md" });
    }
  });

  it("parses multiple sibling function calls in one response", async () => {
    const stream = client.responses.stream({
      model: "mock",
      stream: true,
      prompt_cache_key: "sdk-multi-fc",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[multi-tool-calls] go" }],
        },
      ],
      tools: [READ_TOOL],
    });
    const finalResponse = await stream.finalResponse();
    expect(finalResponse.status).toBe("completed");
    expect(finalResponse.output).toHaveLength(2);
    const ids: string[] = [];
    const args: Array<Record<string, unknown>> = [];
    for (const item of finalResponse.output) {
      expect(item.type).toBe("function_call");
      if (item.type === "function_call") {
        ids.push(item.call_id);
        args.push(JSON.parse(item.arguments));
      }
    }
    expect(ids).toEqual(["call_multi_a", "call_multi_b"]);
    expect(args).toEqual([{ path: "a.txt" }, { path: "b.txt" }]);
  });

  // ---------------------------------------------------------------------------
  // Low-level argument chunking
  // ---------------------------------------------------------------------------

  it("concatenates chunked function_call_arguments deltas into the final args string", async () => {
    const stream = client.responses.stream({
      model: "mock",
      stream: true,
      prompt_cache_key: "sdk-chunked",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[chunked-tool-call] go" }],
        },
      ],
      tools: [READ_TOOL],
    });

    const deltaCount = { fc: 0 };
    stream.on("response.function_call_arguments.delta", () => {
      deltaCount.fc++;
    });
    const finalResponse = await stream.finalResponse();

    expect(finalResponse.status).toBe("completed");
    expect(deltaCount.fc).toBeGreaterThanOrEqual(4);

    const fc = finalResponse.output[0];
    expect(fc.type).toBe("function_call");
    if (fc.type === "function_call") {
      expect(fc.id).toBe("fc_call_chunked");
      expect(fc.call_id).toBe("call_chunked");
      expect(JSON.parse(fc.arguments)).toEqual({ path: "README.md" });
    }
  });

  // ---------------------------------------------------------------------------
  // Error and cancelled terminal boundaries
  // ---------------------------------------------------------------------------

  it("surfaces response.failed as a terminal event without corrupting the SDK accumulator", async () => {
    // The SDK's streaming accumulator does NOT have a case for
    // `response.failed`, so it passes the event through to iterators but
    // does not update its snapshot. `finalResponse()` then resolves with
    // whichever in-progress snapshot it last saw. This is a useful finding:
    // clients relying on `finalResponse()` alone will silently miss failures.
    // They must listen for the `response.failed` event.
    const stream = client.responses.stream({
      model: "mock",
      stream: true,
      prompt_cache_key: "sdk-error",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[mid-stream-error] go" }],
        },
      ],
    });

    const types: string[] = [];
    let seenFailedError: { code?: string; message?: string } | null = null;
    for await (const event of stream) {
      types.push(event.type);
      if (event.type === "response.failed") {
        const failedResponse = event.response as {
          error?: { code?: string; message?: string };
        };
        seenFailedError = failedResponse.error ?? null;
      }
    }

    expect(types).toContain("response.failed");
    expect(types).not.toContain("response.completed");
    expect(seenFailedError?.code).toBe("rate_limited");
    expect(seenFailedError?.message).toBe("Too fast");

    // finalResponse() resolves (does not throw) with the last in-progress
    // snapshot. The key thing we need to verify is that the SDK does not
    // throw a parser-corruption error here.
    const finalResponse = await stream.finalResponse();
    expect(finalResponse).toBeDefined();
  });

  it("handles a cancelled terminal boundary as a completed-status response", async () => {
    const stream = client.responses.stream({
      model: "mock",
      stream: true,
      prompt_cache_key: "sdk-cancelled",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "@mock[cancelled-turn] go" }],
        },
      ],
    });
    const finalResponse = await stream.finalResponse();
    // The mock emits `response.completed` with status cancelled so client
    // parsers always see a terminal event.
    expect(finalResponse.status).toBe("cancelled");
    expect(finalResponse.output).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Parameterized canonical scenario coverage
  // ---------------------------------------------------------------------------

  it("streams every terminal-completed canonical scenario through the SDK without throwing", async () => {
    // Load the canonical scenario library directly so each YAML under
    // ./scenarios is exercised by the real SDK parser at least once.
    const canonicalDir = path.resolve(__dirname, "../../scenarios");
    const files = fs
      .readdirSync(canonicalDir)
      .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));

    // Scenarios we skip in this sweep:
    //   - hang / disconnect terminals can't be exercised through a simple
    //     `for await` without an external timeout — covered by responses.test.ts.
    //   - paced-*, emoji-char-stream, interleaved-reasoning-tools, and
    //     attachment-and-questions intentionally include long chunked
    //     reasoning / text streams and ~1s inter-phase `wait` steps for UI
    //     demos and reproduction fixtures; running them through this sweep
    //     would push cumulative runtime past vitest's default per-test
    //     timeout. Their protocol correctness is covered by the non-paced
    //     fixtures (same step types) and, for emoji-char-stream
    //     specifically, by test/unit/chunker.test.ts which asserts
    //     grapheme-cluster chunking directly.
    const skipIds = new Set([
      "tool-call-then-hang",
      "tool-call-then-disconnect",
      "tool-call-interrupt",
      "paced-stream",
      "paced-tool-then-answer",
      "emoji-char-stream",
      "interleaved-reasoning-tools",
      "attachment-and-questions",
    ]);

    // Build a dedicated harness that actually loads the real canonical
    // scenarios from disk (the outer harness only has the inline ones).
    const canonicalYamls: Record<string, string> = {};
    for (const file of files) {
      const id = file.replace(/\.ya?ml$/, "");
      canonicalYamls[id] = fs.readFileSync(path.join(canonicalDir, file), "utf8");
    }
    const localHarness = await listenTestApp(canonicalYamls);
    const localClient = new OpenAI({
      baseURL: `${localHarness.baseUrl}/v1`,
      apiKey: "mock",
    });

    try {
      for (const file of files) {
        const id = file.replace(/\.ya?ml$/, "");
        if (skipIds.has(id)) continue;

        const stream = localClient.responses.stream({
          model: "mock",
          stream: true,
          prompt_cache_key: `sdk-canonical-${id}`,
          input: [
            {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: `@mock[${id}] go` }],
            },
          ],
          tools: PI_MONO_READ_ONLY_TOOLS,
        });
        // For tool-call scenarios the first request ends in response.completed
        // with a pending function call, which the SDK treats as a valid
        // terminal response. That's the assertion: no parser exceptions and
        // a resolved finalResponse(). For mid-stream-error the stream ends
        // without response.completed, so finalResponse() rejects — exercise
        // iteration instead.
        if (id === "mid-stream-error") {
          // The SDK accumulator does not treat response.failed as terminal
          // (see the dedicated error-path test above). What matters here is
          // that iterating does not throw a parser corruption error.
          const types: string[] = [];
          for await (const event of stream) {
            types.push(event.type);
          }
          expect(types).toContain("response.failed");
          expect(await stream.finalResponse()).toBeDefined();
        } else {
          const finalResponse = await stream.finalResponse();
          expect(["completed", "cancelled"], `scenario ${id} final status`).toContain(
            finalResponse.status,
          );
        }
      }
    } finally {
      await localHarness.cleanup();
    }
  });
});
