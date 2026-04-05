import type { Response } from "express";

/**
 * Low-level SSE writer for OpenAI Responses-compatible streams.
 *
 * Frames each event as:
 *
 *     event: <name>\n
 *     data: <json>\n
 *     \n
 *
 * Manages a monotonic `sequence_number` included in each event payload to
 * match the OpenAI Responses SSE envelope.
 */
export class SseWriter {
  private sequence = 0;
  private headersSent = false;
  private closed = false;

  constructor(private readonly res: Response) {}

  /** Write SSE headers and flush them so the client can begin parsing. */
  init(): void {
    if (this.headersSent) return;
    this.res.setHeader("Content-Type", "text/event-stream");
    this.res.setHeader("Cache-Control", "no-cache, no-transform");
    this.res.setHeader("Connection", "keep-alive");
    this.res.setHeader("X-Accel-Buffering", "no");
    // Express adds flushHeaders; guard for raw node responses in tests.
    if (typeof this.res.flushHeaders === "function") {
      this.res.flushHeaders();
    }
    this.headersSent = true;
  }

  /** Emit a single named event with JSON payload. */
  send(eventName: string, data: Record<string, unknown>): number {
    if (this.closed) return this.sequence;
    const seq = this.sequence++;
    const payload = {
      type: eventName,
      sequence_number: seq,
      ...data,
    };
    this.res.write(`event: ${eventName}\n`);
    this.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return seq;
  }

  /** Gracefully end the stream. */
  end(): void {
    if (this.closed) return;
    this.closed = true;
    this.res.end();
  }

  /**
   * Abruptly sever the underlying connection without a `response.completed`
   * event. Used by the `disconnect` step to exercise client reconnect paths.
   */
  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    const socket = this.res.socket;
    if (socket) {
      socket.destroy();
    } else {
      this.res.end();
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}

// -----------------------------------------------------------------------------
// Responses event payload shapes
// -----------------------------------------------------------------------------

export type OutputItem = ReasoningOutputItem | MessageOutputItem | FunctionCallOutputItem;

export interface ReasoningOutputItem {
  id: string;
  type: "reasoning";
  summary: Array<{ type: "summary_text"; text: string }>;
}

export interface MessageOutputItem {
  id: string;
  type: "message";
  role: "assistant";
  status: "in_progress" | "completed" | "incomplete";
  content: Array<{ type: "output_text"; text: string; annotations: unknown[] }>;
}

export interface FunctionCallOutputItem {
  id: string;
  type: "function_call";
  status: "in_progress" | "completed";
  call_id: string;
  name: string;
  arguments: string;
}

export interface ResponseObjectFields {
  id: string;
  model: string;
  createdAt: number;
  /** Mirror of the request's `tools` field. */
  tools?: unknown[];
  /** Mirror of request fields that clients may inspect on the response. */
  temperature?: number | null;
  topP?: number | null;
  maxOutputTokens?: number | null;
  parallelToolCalls?: boolean;
  toolChoice?: unknown;
  reasoning?: unknown;
  metadata?: Record<string, unknown>;
}

/** Build a `response` object for created / in_progress / completed / failed events. */
export function buildResponseObject(
  fields: ResponseObjectFields,
  status: "in_progress" | "completed" | "cancelled" | "failed" | "incomplete",
  output: OutputItem[],
  extras: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: fields.id,
    object: "response",
    created_at: fields.createdAt,
    status,
    model: fields.model,
    output,
    parallel_tool_calls: fields.parallelToolCalls ?? true,
    tool_choice: fields.toolChoice ?? "auto",
    tools: fields.tools ?? [],
    temperature: fields.temperature ?? 1,
    top_p: fields.topP ?? 1,
    max_output_tokens: fields.maxOutputTokens ?? null,
    previous_response_id: null,
    reasoning: fields.reasoning ?? { effort: null, summary: null },
    metadata: fields.metadata ?? {},
    incomplete_details: null,
    error: null,
    usage: null,
    ...extras,
  };
}
