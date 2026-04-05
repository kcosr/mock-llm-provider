/**
 * Canonical step types for scripting mock LLM assistant turns.
 *
 * These mirror the step vocabulary declared in
 * docs/design/mock-provider-backend.md. Scenarios are authored in YAML and
 * parsed into the discriminated union below.
 */

import type { ChunkStrategy } from "../runtime/chunker";

export type WaitStep = {
  type: "wait";
  ms: number;
};

export type ReasoningStartStep = {
  type: "reasoning_start";
  itemId?: string;
};

export type ReasoningDeltaStep = {
  type: "reasoning_delta";
  text: string;
  /**
   * Optional chunking shorthand. When set, the executor splits `text` into
   * N chunks according to `chunkBy` and emits one SSE delta per chunk, with
   * a `wait` of `intervalMs` (default: 0) between chunks. `intervalMs`
   * without `chunkBy` is a schema error.
   */
  chunkBy?: ChunkStrategy;
  intervalMs?: number;
};

export type ReasoningEndStep = {
  type: "reasoning_end";
};

export type TextStartStep = {
  type: "text_start";
  itemId?: string;
};

export type TextDeltaStep = {
  type: "text_delta";
  text: string;
  /**
   * Optional chunking shorthand. When set, the executor splits `text` into
   * N chunks according to `chunkBy` and emits one SSE delta per chunk, with
   * a `wait` of `intervalMs` (default: 0) between chunks. `intervalMs`
   * without `chunkBy` is a schema error.
   */
  chunkBy?: ChunkStrategy;
  intervalMs?: number;
};

export type TextEndStep = {
  type: "text_end";
};

/**
 * High-level tool call step. Resolved against the request tool registry at
 * runtime, validated against the tool's JSON Schema, and expanded into the
 * canonical Responses function-call event sequence.
 */
export type ToolCallStep = {
  type: "tool_call";
  name: string;
  args: unknown;
  callId?: string;
  itemId?: string;
};

/**
 * Low-level tool call start. Used for exact wire-level chunking tests.
 */
export type ToolCallStartStep = {
  type: "tool_call_start";
  name: string;
  callId: string;
  itemId?: string;
};

export type ToolCallDeltaStep = {
  type: "tool_call_delta";
  callId: string;
  itemId?: string;
  argumentsDelta: string;
};

export type ToolCallEndStep = {
  type: "tool_call_end";
  callId: string;
  itemId?: string;
};

export type CompletedStep = {
  type: "completed";
};

export type ErrorStep = {
  type: "error";
  message?: string;
  code?: string;
};

export type HangStep = {
  type: "hang";
};

export type DisconnectStep = {
  type: "disconnect";
};

export type CancelledStep = {
  type: "cancelled";
};

export type ScenarioStep =
  | WaitStep
  | ReasoningStartStep
  | ReasoningDeltaStep
  | ReasoningEndStep
  | TextStartStep
  | TextDeltaStep
  | TextEndStep
  | ToolCallStep
  | ToolCallStartStep
  | ToolCallDeltaStep
  | ToolCallEndStep
  | CompletedStep
  | ErrorStep
  | HangStep
  | DisconnectStep
  | CancelledStep;

export type ScenarioStepType = ScenarioStep["type"];

export interface Scenario {
  id: string;
  description?: string;
  steps: ScenarioStep[];
  /** Absolute path the scenario was loaded from, if any. */
  sourcePath?: string;
}

/** Step types that end an HTTP response handling cycle. */
export const TERMINAL_STEP_TYPES: ReadonlySet<ScenarioStepType> = new Set([
  "completed",
  "error",
  "hang",
  "disconnect",
  "cancelled",
]);
