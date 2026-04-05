import { describe, expect, it } from "vitest";

import { ScenarioValidationError, validateScenario } from "../../src/scenarios/schema";

describe("validateScenario", () => {
  it("accepts a minimal happy-path scenario", () => {
    const scenario = validateScenario({
      id: "streamed-success",
      description: "ok",
      steps: [
        { type: "text_start" },
        { type: "text_delta", text: "hi" },
        { type: "text_end" },
        { type: "completed" },
      ],
    });
    expect(scenario.id).toBe("streamed-success");
    expect(scenario.steps).toHaveLength(4);
  });

  it("rejects a missing id", () => {
    expect(() => validateScenario({ steps: [] })).toThrow(ScenarioValidationError);
  });

  it("rejects a missing steps array", () => {
    expect(() => validateScenario({ id: "x" })).toThrow(/steps/);
  });

  it("rejects unknown step types", () => {
    expect(() => validateScenario({ id: "x", steps: [{ type: "launch_rocket" }] })).toThrow(
      /unknown step type/,
    );
  });

  it("rejects wait steps with non-numeric ms", () => {
    expect(() => validateScenario({ id: "x", steps: [{ type: "wait", ms: "slow" }] })).toThrow(
      /ms.*finite number/,
    );
  });

  it("rejects negative wait durations", () => {
    expect(() => validateScenario({ id: "x", steps: [{ type: "wait", ms: -5 }] })).toThrow(
      /ms must be >= 0/,
    );
  });

  it("rejects tool_call without args key", () => {
    expect(() =>
      validateScenario({
        id: "x",
        steps: [{ type: "tool_call", name: "read_file" }],
      }),
    ).toThrow(/tool_call.args is required/);
  });

  it("accepts exact-mode tool_call_start/_delta/_end", () => {
    const scenario = validateScenario({
      id: "x",
      steps: [
        { type: "tool_call_start", name: "read_file", callId: "call_1" },
        { type: "tool_call_delta", callId: "call_1", argumentsDelta: "{}" },
        { type: "tool_call_end", callId: "call_1" },
      ],
    });
    expect(scenario.steps).toHaveLength(3);
  });

  it("points the error path at the offending step", () => {
    try {
      validateScenario({
        id: "x",
        steps: [
          { type: "text_start" },
          { type: "text_delta" }, // missing text
        ],
      });
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ScenarioValidationError);
      expect((err as ScenarioValidationError).message).toContain("steps.1.text");
    }
  });
});
