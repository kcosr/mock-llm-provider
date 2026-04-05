import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";

import { buildRequestBody, createTestApp } from "../helpers/app";
import { eventNames, findEvents, parseSseEvents, requireEvent } from "../helpers/sse";

/**
 * Integration tests for the `chunkBy` / `intervalMs` shorthand on
 * `text_delta` and `reasoning_delta` steps. The asserts cover three things:
 *
 *   1. A single authored delta expands into N emitted SSE events.
 *   2. The concatenation of all emitted chunks equals the original text.
 *   3. Backward compatibility: deltas without `chunkBy` still emit exactly
 *      one event — otherwise existing scenarios would suddenly change shape.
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

describe("chunkBy shorthand — word mode", () => {
  const chunkedTextYaml = `
id: chunked-text
steps:
  - type: text_start
  - type: text_delta
    text: "Hello world this is a short paced sentence."
    chunkBy: word
    intervalMs: 0
  - type: text_end
  - type: completed
`;

  it("expands one authored text_delta into N SSE delta events", async () => {
    const { app } = await setup({ "chunked-text": chunkedTextYaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[chunked-text] go" }));

    const events = parseSseEvents(res.text);
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );

    // "Hello world this is a short paced sentence." splits into 8 tokens.
    expect(deltas).toHaveLength(8);
    expect(deltas.join("")).toBe("Hello world this is a short paced sentence.");
  });

  it("carries the same item_id / output_index on every emitted chunk", async () => {
    const { app } = await setup({ "chunked-text": chunkedTextYaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[chunked-text] go" }));

    const events = parseSseEvents(res.text);
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => e.data as { item_id: string; output_index: number; content_index: number },
    );
    const first = deltas[0];
    for (const d of deltas) {
      expect(d.item_id).toBe(first.item_id);
      expect(d.output_index).toBe(first.output_index);
      expect(d.content_index).toBe(first.content_index);
    }
  });

  it("text_delta without chunkBy still emits exactly one event (backward compat)", async () => {
    const legacyYaml = `
id: legacy-text
steps:
  - type: text_start
  - type: text_delta
    text: "one big delta"
  - type: text_end
  - type: completed
`;
    const { app } = await setup({ "legacy-text": legacyYaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[legacy-text] go" }));

    const events = parseSseEvents(res.text);
    const deltas = findEvents(events, "response.output_text.delta");
    expect(deltas).toHaveLength(1);
    expect((deltas[0].data as { delta: string }).delta).toBe("one big delta");
  });

  it("emits sequence_numbers that stay monotonic across all chunked deltas", async () => {
    const { app } = await setup({ "chunked-text": chunkedTextYaml });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[chunked-text] go" }));
    const events = parseSseEvents(res.text);
    const seqs = events.map((e) => (e.data as { sequence_number: number }).sequence_number);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBe(seqs[i - 1] + 1);
    }
  });

  it("preserves whitespace faithfully across chunks so the final message text is exact", async () => {
    const tricky = `
id: tricky-ws
steps:
  - type: text_start
  - type: text_delta
    text: "  leading spaces, trailing space  and  doubles  "
    chunkBy: word
    intervalMs: 0
  - type: text_end
  - type: completed
`;
    const { app } = await setup({ "tricky-ws": tricky });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[tricky-ws] go" }));
    const events = parseSseEvents(res.text);
    const completed = requireEvent(events, "response.completed");
    const output = (
      completed.data as {
        response: {
          output: Array<{ type: string; content: Array<{ type: string; text: string }> }>;
        };
      }
    ).response.output;
    const message = output.find((i) => i.type === "message");
    const text = message?.content.find((c) => c.type === "output_text")?.text;
    expect(text).toBe("  leading spaces, trailing space  and  doubles  ");
  });
});

describe("chunkBy shorthand — char mode", () => {
  const charScenario = `
id: char-stream
steps:
  - type: text_start
  - type: text_delta
    text: "hi 👋 world"
    chunkBy: char
    intervalMs: 0
  - type: text_end
  - type: completed
`;

  it("emits one SSE event per Unicode code point and keeps surrogate pairs intact", async () => {
    const { app } = await setup({ "char-stream": charScenario });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[char-stream] go" }));
    const events = parseSseEvents(res.text);
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );

    // "hi 👋 world" has 10 code points: h, i, space, 👋, space, w, o, r, l, d.
    expect(deltas).toHaveLength(10);
    expect(deltas.join("")).toBe("hi 👋 world");
    expect(deltas).toContain("👋");
  });
});

describe("chunkBy shorthand — reasoning_delta", () => {
  const chunkedReasoning = `
id: chunked-reasoning
steps:
  - type: reasoning_start
  - type: reasoning_delta
    text: "Let me think this through carefully."
    chunkBy: word
    intervalMs: 0
  - type: reasoning_end
  - type: text_start
  - type: text_delta
    text: "done"
  - type: text_end
  - type: completed
`;

  it("chunks reasoning summaries the same way text is chunked", async () => {
    const { app } = await setup({ "chunked-reasoning": chunkedReasoning });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[chunked-reasoning] go" }));
    const events = parseSseEvents(res.text);
    const deltas = findEvents(events, "response.reasoning_summary_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    // 6 words → 6 delta events.
    expect(deltas).toHaveLength(6);
    expect(deltas.join("")).toBe("Let me think this through carefully.");
  });

  it("places reasoning chunks ahead of message chunks in the final event order", async () => {
    const { app } = await setup({ "chunked-reasoning": chunkedReasoning });
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[chunked-reasoning] go" }));
    const names = eventNames(parseSseEvents(res.text));
    const lastReasoning = names.lastIndexOf("response.reasoning_summary_text.delta");
    const firstText = names.indexOf("response.output_text.delta");
    expect(lastReasoning).toBeGreaterThan(-1);
    expect(firstText).toBeGreaterThan(-1);
    expect(lastReasoning).toBeLessThan(firstText);
  });
});

describe("chunkBy shorthand — intervalMs timing", () => {
  it("applies a measurable wait between chunks when intervalMs is set", async () => {
    const pacedYaml = `
id: paced-min
steps:
  - type: text_start
  - type: text_delta
    text: "one two three four five"
    chunkBy: word
    intervalMs: 50
  - type: text_end
  - type: completed
`;
    const { app } = await setup({ "paced-min": pacedYaml });
    const start = Date.now();
    await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[paced-min] go" }));
    const elapsed = Date.now() - start;

    // 5 words → 4 inter-chunk waits of 50ms each = 200ms minimum. Give
    // some slack for request overhead but verify it's clearly > 150ms so
    // we know the waits are being honored (and not accidentally skipped).
    expect(elapsed).toBeGreaterThanOrEqual(150);
  });
});
