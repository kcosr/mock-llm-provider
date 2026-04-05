import { describe, expect, it } from "vitest";

import { ScenarioStateStore } from "../../src/runtime/state";
import type { Scenario } from "../../src/scenarios/types";

const scenarioA: Scenario = {
  id: "a",
  steps: [{ type: "completed" }],
};

const scenarioB: Scenario = {
  id: "b",
  steps: [{ type: "completed" }],
};

describe("ScenarioStateStore", () => {
  it("stores, fetches and clears scenario state by key", () => {
    const store = new ScenarioStateStore();
    const state = store.start("sess-1", scenarioA);
    expect(state.scenarioId).toBe("a");
    expect(store.get("sess-1")?.scenarioId).toBe("a");
    expect(store.has("sess-1")).toBe(true);

    store.clear("sess-1");
    expect(store.get("sess-1")).toBeUndefined();
  });

  it("replaces existing state when a new scenario starts on the same key", () => {
    const store = new ScenarioStateStore();
    store.start("k", scenarioA);
    const replaced = store.start("k", scenarioB);
    expect(store.get("k")).toBe(replaced);
    expect(replaced.scenarioId).toBe("b");
  });

  it("tracks nextStepIndex independently per state", () => {
    const store = new ScenarioStateStore();
    const a = store.start("k1", scenarioA);
    const b = store.start("k2", scenarioB);
    a.nextStepIndex = 2;
    expect(b.nextStepIndex).toBe(0);
  });

  it("evicts the least-recently-started entry when maxEntries is exceeded", () => {
    const store = new ScenarioStateStore({ maxEntries: 2 });
    store.start("one", scenarioA);
    store.start("two", scenarioB);
    store.start("three", scenarioA);
    expect(store.has("one")).toBe(false);
    expect(store.has("two")).toBe(true);
    expect(store.has("three")).toBe(true);
    expect(store.size()).toBe(2);
  });

  it("touch() refreshes an entry so it survives subsequent evictions", () => {
    const store = new ScenarioStateStore({ maxEntries: 2 });
    const first = store.start("one", scenarioA);
    store.start("two", scenarioB);
    store.touch(first); // bump "one" back to most-recent
    store.start("three", scenarioA);
    expect(store.has("one")).toBe(true);
    expect(store.has("two")).toBe(false);
    expect(store.has("three")).toBe(true);
  });
});
