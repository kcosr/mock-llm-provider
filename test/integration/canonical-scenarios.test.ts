import * as path from "node:path";

import request from "supertest";
import { describe, expect, it } from "vitest";

import { ScenarioStateStore } from "../../src/runtime/state";
import { ScenarioLoader } from "../../src/scenarios/loader";
import { createApp } from "../../src/server/app";
import { buildRequestBody } from "../helpers/app";
import { eventNames, findEvents, parseSseEvents, requireEvent } from "../helpers/sse";

const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

const SCENARIOS_DIR = path.resolve(__dirname, "../../scenarios");

/**
 * Load the real ./scenarios directory that ships with the repo. Any drift
 * between the canonical scenario library and the runtime contract will trip
 * these tests.
 */
async function buildAppWithCanonicalScenarios() {
  const loader = new ScenarioLoader({ dir: SCENARIOS_DIR, logger: silentLogger });
  await loader.load();
  return {
    loader,
    app: createApp({ loader, store: new ScenarioStateStore(), logger: silentLogger }),
  };
}

describe("canonical scenario library", () => {
  it("loads every shipped scenario without validation errors", async () => {
    const { loader } = await buildAppWithCanonicalScenarios();
    expect(loader.diagnostics()).toEqual([]);
    const ids = loader.list().map((s) => s.id);
    // All documented canonical scenarios must be present.
    expect(ids).toEqual(
      expect.arrayContaining([
        "streamed-success",
        "reasoning-then-answer",
        "tool-call-then-answer",
        "tool-call-then-hang",
        "tool-call-then-disconnect",
        "mid-stream-error",
        "long-delay-answer",
        "tool-call-interrupt",
      ]),
    );
  });

  it("streamed-success emits a clean completed envelope", async () => {
    const { app } = await buildAppWithCanonicalScenarios();
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[streamed-success] hi" }));
    const events = parseSseEvents(res.text);
    expect(eventNames(events)[0]).toBe("response.created");
    expect(eventNames(events)[eventNames(events).length - 1]).toBe("response.completed");
  });

  it("reasoning-then-answer emits reasoning before the text item", async () => {
    const { app } = await buildAppWithCanonicalScenarios();
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[reasoning-then-answer] hi" }));
    const events = parseSseEvents(res.text);
    const completed = requireEvent(events, "response.completed");
    const types = (
      completed.data as { response: { output: Array<{ type: string }> } }
    ).response.output.map((i) => i.type);
    expect(types).toEqual(["reasoning", "message"]);
  });

  it("tool-call-then-answer emits a function call on the first request and resumes on the second", async () => {
    const readTool = {
      name: "read",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    };
    const { app } = await buildAppWithCanonicalScenarios();
    const key = "canonical-resume";

    const first = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[tool-call-then-answer] please read",
          promptCacheKey: key,
          tools: [readTool],
        }),
      );
    const firstEvents = parseSseEvents(first.text);
    expect(eventNames(firstEvents)).toContain("response.function_call_arguments.done");
    expect(eventNames(firstEvents)).toContain("response.completed");

    const continuation = await request(app)
      .post("/v1/responses")
      .send(
        buildRequestBody({
          userMessage: "@mock[tool-call-then-answer] please read",
          promptCacheKey: key,
          tools: [readTool],
          extraInputItems: [
            {
              type: "function_call",
              call_id: "call_tc_then_answer_1",
              name: "read",
              arguments: '{"path":"README.md"}',
            },
            {
              type: "function_call_output",
              call_id: "call_tc_then_answer_1",
              output: "file text",
            },
          ],
        }),
      );
    const events = parseSseEvents(continuation.text);
    expect(eventNames(events)).toContain("response.completed");
    const deltas = findEvents(events, "response.output_text.delta").map(
      (e) => (e.data as { delta: string }).delta,
    );
    expect(deltas.join("")).toMatch(/Based on the file contents/);
  });

  it("mid-stream-error emits response.failed with the scripted error code", async () => {
    const { app } = await buildAppWithCanonicalScenarios();
    const res = await request(app)
      .post("/v1/responses")
      .send(buildRequestBody({ userMessage: "@mock[mid-stream-error] go" }));
    const events = parseSseEvents(res.text);
    const failed = requireEvent(events, "response.failed");
    const data = failed.data as { response: { error: { code: string } } };
    expect(data.response.error.code).toBe("rate_limited");
  });
});
