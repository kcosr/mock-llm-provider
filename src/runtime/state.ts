import type { Scenario } from "../scenarios/types";

/**
 * Per-session scenario state, keyed by `prompt_cache_key`.
 *
 * A scenario is created when a fresh `@mock[...]` selector is seen on a user
 * message. It is resumed when a follow-up request arrives carrying trailing
 * `function_call_output` items for the same key.
 */
export interface ScenarioState {
  scenarioId: string;
  scenario: Scenario;
  /** Next step index to execute. */
  nextStepIndex: number;
  /** Pending tool calls awaiting function_call_output (by callId). */
  pendingToolCallIds: Set<string>;
  /** When the state was first created. */
  createdAt: number;
  /** Last time the state advanced. */
  updatedAt: number;
}

export interface ScenarioStateStoreOptions {
  /**
   * Soft cap on the number of tracked sessions. When the cap is exceeded the
   * least-recently-updated entries are evicted. Default: 1000. This is a
   * safety net for long-running servers with many unique `prompt_cache_key`s.
   */
  maxEntries?: number;
}

export class ScenarioStateStore {
  private readonly byKey = new Map<string, ScenarioState>();
  private readonly maxEntries: number;

  constructor(options: ScenarioStateStoreOptions = {}) {
    this.maxEntries = options.maxEntries ?? 1000;
  }

  /** Replace any existing state for a key with a fresh scenario. */
  start(key: string, scenario: Scenario): ScenarioState {
    const now = Date.now();
    const state: ScenarioState = {
      scenarioId: scenario.id,
      scenario,
      nextStepIndex: 0,
      pendingToolCallIds: new Set(),
      createdAt: now,
      updatedAt: now,
    };
    // Remove any prior value for this key so Map preserves insertion order as
    // recency order — the oldest entry is always `byKey.keys().next().value`.
    this.byKey.delete(key);
    this.byKey.set(key, state);
    this.evictIfOverCap();
    return state;
  }

  get(key: string): ScenarioState | undefined {
    return this.byKey.get(key);
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  clear(key: string): void {
    this.byKey.delete(key);
  }

  /** Mark a state as recently used and bump it to the tail of the recency list. */
  touch(state: ScenarioState): void {
    state.updatedAt = Date.now();
    // Find the key for this state and re-insert to refresh recency ordering.
    for (const [key, value] of this.byKey) {
      if (value === state) {
        this.byKey.delete(key);
        this.byKey.set(key, state);
        return;
      }
    }
  }

  /** Number of tracked sessions. */
  size(): number {
    return this.byKey.size;
  }

  /** Test / diagnostics: clear all state. */
  reset(): void {
    this.byKey.clear();
  }

  private evictIfOverCap(): void {
    while (this.byKey.size > this.maxEntries) {
      const oldest = this.byKey.keys().next();
      if (oldest.done) return;
      this.byKey.delete(oldest.value);
    }
  }
}
