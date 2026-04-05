import { randomBytes } from "node:crypto";

function randomSuffix(bytes = 12): string {
  return randomBytes(bytes).toString("hex");
}

export function newResponseId(): string {
  return `resp_${randomSuffix()}`;
}

export function newMessageItemId(): string {
  return `msg_${randomSuffix()}`;
}

export function newReasoningItemId(): string {
  return `rs_${randomSuffix()}`;
}

export function newFunctionCallItemId(): string {
  return `fc_${randomSuffix()}`;
}

export function newCallId(): string {
  return `call_${randomSuffix()}`;
}

/**
 * Derive a deterministic function_call item id from a logical callId.
 * Used when a scenario specifies `callId` but omits `itemId`. Only the exact
 * `call_` prefix is stripped so ids like `callback_1` stay intact.
 */
export function itemIdFromCallId(callId: string): string {
  const normalized = callId.replace(/^call_/, "");
  return `fc_${normalized}`;
}
