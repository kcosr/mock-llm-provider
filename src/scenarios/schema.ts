import type { Scenario, ScenarioStep, ScenarioStepType } from "./types";

/**
 * Raised when a scenario YAML document fails validation. The `path` describes
 * the dotted location within the document for diagnostics.
 */
export class ScenarioValidationError extends Error {
  constructor(
    message: string,
    public readonly path: string[] = [],
  ) {
    const prefix = path.length > 0 ? `${path.join(".")}: ` : "";
    super(`${prefix}${message}`);
    this.name = "ScenarioValidationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(obj: Record<string, unknown>, key: string, path: string[]): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ScenarioValidationError("must be a non-empty string", [...path, key]);
  }
  return value;
}

function optionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string[],
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ScenarioValidationError("must be a string", [...path, key]);
  }
  return value;
}

function requireNumber(obj: Record<string, unknown>, key: string, path: string[]): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ScenarioValidationError("must be a finite number", [...path, key]);
  }
  return value;
}

const VALID_CHUNK_STRATEGIES = new Set(["word", "char"] as const);

function validateChunking(
  raw: Record<string, unknown>,
  path: string[],
): { chunkBy?: "word" | "char"; intervalMs?: number } {
  const chunkByRaw = raw.chunkBy;
  const intervalRaw = raw.intervalMs;
  let chunkBy: "word" | "char" | undefined;
  let intervalMs: number | undefined;

  if (chunkByRaw !== undefined) {
    if (typeof chunkByRaw !== "string" || !VALID_CHUNK_STRATEGIES.has(chunkByRaw as never)) {
      throw new ScenarioValidationError(
        `chunkBy must be one of ${[...VALID_CHUNK_STRATEGIES].join(", ")}`,
        [...path, "chunkBy"],
      );
    }
    chunkBy = chunkByRaw as "word" | "char";
  }

  if (intervalRaw !== undefined) {
    if (typeof intervalRaw !== "number" || !Number.isFinite(intervalRaw)) {
      throw new ScenarioValidationError("intervalMs must be a finite number", [
        ...path,
        "intervalMs",
      ]);
    }
    if (intervalRaw < 0) {
      throw new ScenarioValidationError("intervalMs must be >= 0", [...path, "intervalMs"]);
    }
    if (chunkBy === undefined) {
      throw new ScenarioValidationError(
        "intervalMs requires chunkBy — set chunkBy to control how the text is split",
        [...path, "intervalMs"],
      );
    }
    intervalMs = intervalRaw;
  }

  return { chunkBy, intervalMs };
}

const VALID_STEP_TYPES: ReadonlySet<ScenarioStepType> = new Set([
  "wait",
  "reasoning_start",
  "reasoning_delta",
  "reasoning_end",
  "text_start",
  "text_delta",
  "text_end",
  "tool_call",
  "tool_call_start",
  "tool_call_delta",
  "tool_call_end",
  "completed",
  "error",
  "hang",
  "disconnect",
  "cancelled",
]);

function validateStep(raw: unknown, path: string[]): ScenarioStep {
  if (!isRecord(raw)) {
    throw new ScenarioValidationError("step must be a mapping", path);
  }
  const type = raw.type;
  if (typeof type !== "string") {
    throw new ScenarioValidationError("step.type must be a string", path);
  }
  if (!VALID_STEP_TYPES.has(type as ScenarioStepType)) {
    throw new ScenarioValidationError(`unknown step type: ${type}`, path);
  }

  switch (type as ScenarioStepType) {
    case "wait": {
      const ms = requireNumber(raw, "ms", path);
      if (ms < 0) {
        throw new ScenarioValidationError("wait.ms must be >= 0", path);
      }
      return { type: "wait", ms };
    }
    case "reasoning_start":
      return { type: "reasoning_start", itemId: optionalString(raw, "itemId", path) };
    case "reasoning_delta": {
      const { chunkBy, intervalMs } = validateChunking(raw, path);
      return {
        type: "reasoning_delta",
        text: requireString(raw, "text", path),
        ...(chunkBy ? { chunkBy } : {}),
        ...(intervalMs !== undefined ? { intervalMs } : {}),
      };
    }
    case "reasoning_end":
      return { type: "reasoning_end" };
    case "text_start":
      return { type: "text_start", itemId: optionalString(raw, "itemId", path) };
    case "text_delta": {
      const { chunkBy, intervalMs } = validateChunking(raw, path);
      return {
        type: "text_delta",
        text: requireString(raw, "text", path),
        ...(chunkBy ? { chunkBy } : {}),
        ...(intervalMs !== undefined ? { intervalMs } : {}),
      };
    }
    case "text_end":
      return { type: "text_end" };
    case "tool_call": {
      const name = requireString(raw, "name", path);
      if (!("args" in raw)) {
        throw new ScenarioValidationError("tool_call.args is required", path);
      }
      return {
        type: "tool_call",
        name,
        args: raw.args,
        callId: optionalString(raw, "callId", path),
        itemId: optionalString(raw, "itemId", path),
      };
    }
    case "tool_call_start":
      return {
        type: "tool_call_start",
        name: requireString(raw, "name", path),
        callId: requireString(raw, "callId", path),
        itemId: optionalString(raw, "itemId", path),
      };
    case "tool_call_delta":
      return {
        type: "tool_call_delta",
        callId: requireString(raw, "callId", path),
        itemId: optionalString(raw, "itemId", path),
        argumentsDelta: requireString(raw, "argumentsDelta", path),
      };
    case "tool_call_end":
      return {
        type: "tool_call_end",
        callId: requireString(raw, "callId", path),
        itemId: optionalString(raw, "itemId", path),
      };
    case "completed":
      return { type: "completed" };
    case "error":
      return {
        type: "error",
        message: optionalString(raw, "message", path),
        code: optionalString(raw, "code", path),
      };
    case "hang":
      return { type: "hang" };
    case "disconnect":
      return { type: "disconnect" };
    case "cancelled":
      return { type: "cancelled" };
  }
}

export function validateScenario(raw: unknown, sourcePath?: string): Scenario {
  if (!isRecord(raw)) {
    throw new ScenarioValidationError("scenario document must be a mapping");
  }
  const id = requireString(raw, "id", []);
  const description = optionalString(raw, "description", []);
  if (!Array.isArray(raw.steps)) {
    throw new ScenarioValidationError("steps must be an array", ["steps"]);
  }
  const steps = raw.steps.map((step, index) => validateStep(step, ["steps", String(index)]));
  return { id, description, steps, sourcePath };
}
