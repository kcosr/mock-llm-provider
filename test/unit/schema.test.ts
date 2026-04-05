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

  // ---- chunkBy / intervalMs shorthand ------------------------------------
  describe("chunkBy shorthand", () => {
    it("accepts text_delta with chunkBy=word and an intervalMs", () => {
      const scenario = validateScenario({
        id: "x",
        steps: [{ type: "text_delta", text: "Hello world", chunkBy: "word", intervalMs: 50 }],
      });
      const step = scenario.steps[0];
      expect(step.type).toBe("text_delta");
      if (step.type === "text_delta") {
        expect(step.chunkBy).toBe("word");
        expect(step.intervalMs).toBe(50);
      }
    });

    it("accepts reasoning_delta with chunkBy=char and a zero intervalMs", () => {
      const scenario = validateScenario({
        id: "x",
        steps: [{ type: "reasoning_delta", text: "hi", chunkBy: "char", intervalMs: 0 }],
      });
      const step = scenario.steps[0];
      if (step.type === "reasoning_delta") {
        expect(step.chunkBy).toBe("char");
        expect(step.intervalMs).toBe(0);
      }
    });

    it("accepts a delta with chunkBy but no intervalMs (emits N events back-to-back)", () => {
      const scenario = validateScenario({
        id: "x",
        steps: [{ type: "text_delta", text: "Hello world", chunkBy: "word" }],
      });
      const step = scenario.steps[0];
      if (step.type === "text_delta") {
        expect(step.chunkBy).toBe("word");
        expect(step.intervalMs).toBeUndefined();
      }
    });

    it("rejects unknown chunkBy values", () => {
      expect(() =>
        validateScenario({
          id: "x",
          steps: [{ type: "text_delta", text: "hi", chunkBy: "sentence" }],
        }),
      ).toThrow(/chunkBy must be one of word, char/);
    });

    it("rejects intervalMs without chunkBy", () => {
      expect(() =>
        validateScenario({
          id: "x",
          steps: [{ type: "text_delta", text: "hi", intervalMs: 50 }],
        }),
      ).toThrow(/intervalMs requires chunkBy/);
    });

    it("rejects a negative intervalMs", () => {
      expect(() =>
        validateScenario({
          id: "x",
          steps: [{ type: "text_delta", text: "hi", chunkBy: "word", intervalMs: -1 }],
        }),
      ).toThrow(/intervalMs must be >= 0/);
    });

    it("rejects a non-numeric intervalMs", () => {
      expect(() =>
        validateScenario({
          id: "x",
          steps: [{ type: "text_delta", text: "hi", chunkBy: "word", intervalMs: "slow" }],
        }),
      ).toThrow(/intervalMs must be a finite number/);
    });

    it("applies the same rules to reasoning_delta", () => {
      expect(() =>
        validateScenario({
          id: "x",
          steps: [{ type: "reasoning_delta", text: "hi", chunkBy: "rune" }],
        }),
      ).toThrow(/chunkBy must be one of/);
      expect(() =>
        validateScenario({
          id: "x",
          steps: [{ type: "reasoning_delta", text: "hi", intervalMs: 40 }],
        }),
      ).toThrow(/intervalMs requires chunkBy/);
    });
  });
});
