/**
 * Parser for incoming OpenAI Responses-compatible requests.
 *
 * Extracts:
 *   - the latest user input_text (for scenario selection)
 *   - trailing function_call_output items (for scenario resumption)
 *   - prompt_cache_key (the stable per-session key)
 *   - tool definitions registry
 */

export interface ToolOutput {
  callId: string;
  output: string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export interface ParsedRequest {
  /** Stable per-session key used to resume in-flight scenarios. */
  promptCacheKey: string;
  /** Model id sent by the client (echoed back in response events). */
  model: string;
  /** The latest user input_text, in order of input items (last wins). */
  latestUserText: string | null;
  /** Trailing function_call_output items (tool-result continuation signal). */
  trailingToolOutputs: ToolOutput[];
  /** All tool definitions from the request, indexed by name. */
  tools: Map<string, ToolDefinition>;
  /** Whether the request asked for streaming. */
  stream: boolean;
  /** Raw request body (for debugging / diagnostics). */
  raw: Record<string, unknown>;
}

export class RequestParseError extends Error {
  constructor(
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = "RequestParseError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractStringFromContent(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "input_text" || part.type === "text") {
      if (typeof part.text === "string") parts.push(part.text);
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

function normalizeTools(raw: unknown): Map<string, ToolDefinition> {
  const registry = new Map<string, ToolDefinition>();
  if (!Array.isArray(raw)) return registry;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    // Responses API form: { type: "function", name, description, parameters }
    // ChatCompletions legacy: { type: "function", function: { name, description, parameters } }
    const inner = isRecord(item.function) ? item.function : item;
    const name = inner.name;
    if (typeof name !== "string" || name.length === 0) continue;
    const parameters = isRecord(inner.parameters) ? inner.parameters : {};
    const description = typeof inner.description === "string" ? inner.description : undefined;
    registry.set(name, { name, description, parameters });
  }
  return registry;
}

export function parseResponsesRequest(body: unknown): ParsedRequest {
  if (!isRecord(body)) {
    throw new RequestParseError("request body must be a JSON object");
  }

  const model = typeof body.model === "string" ? body.model : "mock-model";
  const stream = body.stream !== false; // default to streaming

  // `prompt_cache_key` is the sole per-session identity used to track
  // scenario state across tool-result continuations. Any fallback (e.g. to
  // `user` or a hardcoded default) would silently collide state across
  // unrelated conversations, so missing / empty values are rejected here.
  if (typeof body.prompt_cache_key !== "string" || body.prompt_cache_key.length === 0) {
    throw new RequestParseError(
      "prompt_cache_key is required — mock-llm-provider keys scenario state by this field. " +
        "OpenAI SDK clients set it automatically from their session id; manual callers must include it explicitly.",
      "prompt_cache_key",
    );
  }
  const promptCacheKey = body.prompt_cache_key;

  const tools = normalizeTools(body.tools);

  // `input` may be a string (simple form) or an array of items.
  const input = body.input;
  let latestUserText: string | null = null;
  const trailingToolOutputs: ToolOutput[] = [];

  if (typeof input === "string") {
    latestUserText = input;
  } else if (Array.isArray(input)) {
    // Walk the array: track the last user input_text we see, and collect
    // trailing function_call_output items from the end of the array.
    //
    // The OpenAI Responses API treats `type: "message"` as implicit — many
    // clients (including pi-ai's convertResponsesMessages) emit user items
    // as `{ role, content }` with no `type` field at all. Accept both shapes
    // so the scenario selector still resolves against them.
    for (const item of input) {
      if (!isRecord(item)) continue;
      const isMessageItem = item.type === "message" || item.type === undefined;
      if (isMessageItem && item.role === "user") {
        const text = extractStringFromContent(item.content);
        if (text !== null) latestUserText = text;
      } else if (item.type === "input_text" && typeof item.text === "string") {
        // Some clients flatten input to bare content parts.
        latestUserText = item.text;
      }
    }

    // Walk from the tail to find the contiguous run of function_call_output.
    for (let i = input.length - 1; i >= 0; i--) {
      const item = input[i];
      if (!isRecord(item)) break;
      if (item.type !== "function_call_output") break;
      const callId = item.call_id ?? item.callId;
      const output = item.output;
      if (typeof callId !== "string") continue;
      trailingToolOutputs.unshift({
        callId,
        output: typeof output === "string" ? output : JSON.stringify(output ?? null),
      });
    }
  }

  return {
    promptCacheKey,
    model,
    latestUserText,
    trailingToolOutputs,
    tools,
    stream,
    raw: body,
  };
}
