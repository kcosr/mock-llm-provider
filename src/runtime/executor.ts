import { itemIdFromCallId, newCallId, newMessageItemId, newReasoningItemId } from "../protocol/ids";
import {
  type FunctionCallOutputItem,
  type MessageOutputItem,
  type OutputItem,
  type ReasoningOutputItem,
  type SseWriter,
  buildResponseObject,
} from "../protocol/sse";
import type { ReasoningDeltaStep, Scenario, ScenarioStep, TextDeltaStep } from "../scenarios/types";
import { chunkText } from "./chunker";
import type { ScenarioState } from "./state";
import { type ToolRegistry, ToolValidationError } from "./tools";

/** Terminal boundary of an executor run. */
export type ExecutionBoundary =
  | "completed"
  | "error"
  | "hang"
  | "disconnect"
  | "cancelled"
  | "end_of_scenario";

export interface ExecutionResult {
  boundary: ExecutionBoundary;
  /** True when the scenario has no more steps to execute on future requests. */
  scenarioExhausted: boolean;
  /** Pending tool call ids written to state during this run. */
  pendingToolCalls: string[];
}

/** Request-level fields mirrored back in emitted response objects. */
export interface RequestMirror {
  tools?: unknown[];
  temperature?: number | null;
  topP?: number | null;
  maxOutputTokens?: number | null;
  parallelToolCalls?: boolean;
  toolChoice?: unknown;
  reasoning?: unknown;
  metadata?: Record<string, unknown>;
}

export interface ExecutorContext {
  sse: SseWriter;
  scenario: Scenario;
  state: ScenarioState;
  tools: ToolRegistry;
  model: string;
  responseId: string;
  createdAt: number;
  /** Fired when the HTTP request is closed by the client. */
  abortSignal: AbortSignal;
  /**
   * Optional mirror of request-level fields. If provided, these are echoed
   * back on every emitted `response` object so scenario authors can assert
   * on what the client actually sent.
   */
  requestMirror?: RequestMirror;
  /**
   * Callback invoked when a terminal step is hit that needs to shorten
   * subsequent wait durations (e.g. tests that want fast hang recovery).
   * Defaults to a no-op.
   */
  onHang?: () => void;
}

/** Track an in-flight output item so we can emit the paired `done` event. */
interface OpenReasoning {
  index: number;
  itemId: string;
  summaryText: string;
}

interface OpenMessage {
  index: number;
  itemId: string;
  text: string;
}

interface OpenFunctionCall {
  index: number;
  itemId: string;
  callId: string;
  name: string;
  argsBuffer: string;
}

/**
 * Executes scenario steps for a single HTTP request and emits OpenAI
 * Responses-compatible SSE events. When a terminal step is reached, the
 * executor returns, leaving the request handler to finalize the response.
 */
export class ScenarioExecutor {
  private outputItems: OutputItem[] = [];
  private nextOutputIndex = 0;
  private openReasoning: OpenReasoning | null = null;
  private openMessage: OpenMessage | null = null;
  private openFunctionCall: OpenFunctionCall | null = null;
  private pendingToolCalls: string[] = [];

  constructor(private readonly ctx: ExecutorContext) {}

  async run(): Promise<ExecutionResult> {
    const { sse, scenario, state } = this.ctx;

    this.emitResponseLifecycle("response.created", "in_progress");
    this.emitResponseLifecycle("response.in_progress", "in_progress");

    while (state.nextStepIndex < scenario.steps.length) {
      if (this.ctx.abortSignal.aborted) {
        return this.result("disconnect");
      }
      const step = scenario.steps[state.nextStepIndex];
      const boundary = await this.runStep(step);
      // If the step returned null (meaning "continue") but the abort
      // signal fired during its await chain, it means an inner
      // interruptible op (chunk loop, runWait) short-circuited with
      // partial state. Leave nextStepIndex pointing at this step so a
      // resume (tool-result continuation) replays the whole step fresh,
      // instead of silently skipping the rest of its side effects —
      // e.g. the trailing chunks of a chunkBy text_delta. Terminal
      // boundaries (completed/error/disconnect/hang/cancelled) still
      // advance below, because the step is done either way.
      if (boundary === null && this.ctx.abortSignal.aborted) {
        return this.result("disconnect");
      }
      state.nextStepIndex++;
      if (boundary !== null) {
        return this.result(boundary);
      }
    }

    // No more steps. Emit a clean `completed` fallback so the client stream
    // ends in a valid state. This only happens if a scenario is missing its
    // terminal step — authors should normally be explicit.
    this.finalizeOpenItems();
    sse.send("response.completed", {
      response: buildResponseObject(this.responseFields(), "completed", this.outputItems),
    });
    sse.end();
    return this.result("end_of_scenario");
  }

  // ---------------------------------------------------------------------------
  // Step dispatch
  // ---------------------------------------------------------------------------

  /**
   * Run a single step. Returns a boundary to stop execution, or null to
   * continue with the next step.
   */
  private async runStep(step: ScenarioStep): Promise<ExecutionBoundary | null> {
    try {
      return await this.runStepInner(step);
    } catch (err) {
      if (err instanceof ScenarioHaltError) {
        return err.boundary;
      }
      throw err;
    }
  }

  private async runStepInner(step: ScenarioStep): Promise<ExecutionBoundary | null> {
    switch (step.type) {
      case "wait":
        await this.runWait(step.ms);
        return null;
      case "reasoning_start":
        this.openReasoningItem(step.itemId);
        return null;
      case "reasoning_delta":
        await this.appendReasoningDelta(step);
        return null;
      case "reasoning_end":
        this.closeReasoningItem();
        return null;
      case "text_start":
        this.openMessageItem(step.itemId);
        return null;
      case "text_delta":
        await this.appendTextDelta(step);
        return null;
      case "text_end":
        this.closeMessageItem();
        return null;
      case "tool_call":
        this.emitHighLevelToolCall(step.name, step.args, step.callId, step.itemId);
        return null;
      case "tool_call_start":
        this.openFunctionCallItem(step.name, step.callId, step.itemId);
        return null;
      case "tool_call_delta":
        this.appendFunctionCallDelta(step.callId, step.argumentsDelta);
        return null;
      case "tool_call_end":
        this.closeFunctionCallItem(step.callId);
        return null;
      case "completed":
        this.emitCompleted();
        return "completed";
      case "error":
        this.emitError(step.message, step.code);
        return "error";
      case "hang":
        await this.runHang();
        return "hang";
      case "disconnect":
        this.ctx.sse.destroy();
        return "disconnect";
      case "cancelled":
        this.emitCancelled();
        return "cancelled";
    }
  }

  // ---------------------------------------------------------------------------
  // Reasoning
  // ---------------------------------------------------------------------------

  private openReasoningItem(explicitId?: string): void {
    this.closeOpenItemsExcept("reasoning");
    const itemId = explicitId ?? newReasoningItemId();
    const index = this.nextOutputIndex++;
    this.openReasoning = { index, itemId, summaryText: "" };
    const item: ReasoningOutputItem = {
      id: itemId,
      type: "reasoning",
      summary: [],
    };
    this.ctx.sse.send("response.output_item.added", {
      output_index: index,
      item,
    });
    this.ctx.sse.send("response.reasoning_summary_part.added", {
      item_id: itemId,
      output_index: index,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    });
  }

  private async appendReasoningDelta(step: ReasoningDeltaStep): Promise<void> {
    if (!this.openReasoning) {
      this.openReasoningItem();
    }
    const reasoning = this.openReasoning as OpenReasoning;
    const chunks = step.chunkBy ? chunkText(step.text, step.chunkBy) : [step.text];
    for (let i = 0; i < chunks.length; i++) {
      if (this.ctx.abortSignal.aborted) return;
      const chunk = chunks[i];
      reasoning.summaryText += chunk;
      this.ctx.sse.send("response.reasoning_summary_text.delta", {
        item_id: reasoning.itemId,
        output_index: reasoning.index,
        summary_index: 0,
        delta: chunk,
      });
      if (step.intervalMs && i < chunks.length - 1) {
        await this.runWait(step.intervalMs);
      }
    }
  }

  private closeReasoningItem(): void {
    if (!this.openReasoning) return;
    const reasoning = this.openReasoning;
    this.ctx.sse.send("response.reasoning_summary_text.done", {
      item_id: reasoning.itemId,
      output_index: reasoning.index,
      summary_index: 0,
      text: reasoning.summaryText,
    });
    this.ctx.sse.send("response.reasoning_summary_part.done", {
      item_id: reasoning.itemId,
      output_index: reasoning.index,
      summary_index: 0,
      part: { type: "summary_text", text: reasoning.summaryText },
    });
    const finalized: ReasoningOutputItem = {
      id: reasoning.itemId,
      type: "reasoning",
      summary: [{ type: "summary_text", text: reasoning.summaryText }],
    };
    this.ctx.sse.send("response.output_item.done", {
      output_index: reasoning.index,
      item: finalized,
    });
    this.outputItems.push(finalized);
    this.openReasoning = null;
  }

  // ---------------------------------------------------------------------------
  // Assistant message text
  // ---------------------------------------------------------------------------

  private openMessageItem(explicitId?: string): void {
    this.closeOpenItemsExcept("message");
    const itemId = explicitId ?? newMessageItemId();
    const index = this.nextOutputIndex++;
    this.openMessage = { index, itemId, text: "" };
    const item: MessageOutputItem = {
      id: itemId,
      type: "message",
      role: "assistant",
      status: "in_progress",
      content: [],
    };
    this.ctx.sse.send("response.output_item.added", {
      output_index: index,
      item,
    });
    this.ctx.sse.send("response.content_part.added", {
      item_id: itemId,
      output_index: index,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
  }

  private async appendTextDelta(step: TextDeltaStep): Promise<void> {
    if (!this.openMessage) {
      this.openMessageItem();
    }
    const message = this.openMessage as OpenMessage;
    const chunks = step.chunkBy ? chunkText(step.text, step.chunkBy) : [step.text];
    for (let i = 0; i < chunks.length; i++) {
      if (this.ctx.abortSignal.aborted) return;
      const chunk = chunks[i];
      message.text += chunk;
      this.ctx.sse.send("response.output_text.delta", {
        item_id: message.itemId,
        output_index: message.index,
        content_index: 0,
        delta: chunk,
        logprobs: [],
      });
      if (step.intervalMs && i < chunks.length - 1) {
        await this.runWait(step.intervalMs);
      }
    }
  }

  private closeMessageItem(): void {
    if (!this.openMessage) return;
    const message = this.openMessage;
    this.ctx.sse.send("response.output_text.done", {
      item_id: message.itemId,
      output_index: message.index,
      content_index: 0,
      text: message.text,
      logprobs: [],
    });
    this.ctx.sse.send("response.content_part.done", {
      item_id: message.itemId,
      output_index: message.index,
      content_index: 0,
      part: { type: "output_text", text: message.text, annotations: [] },
    });
    const finalized: MessageOutputItem = {
      id: message.itemId,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: message.text, annotations: [] }],
    };
    this.ctx.sse.send("response.output_item.done", {
      output_index: message.index,
      item: finalized,
    });
    this.outputItems.push(finalized);
    this.openMessage = null;
  }

  // ---------------------------------------------------------------------------
  // Function / tool calls
  // ---------------------------------------------------------------------------

  private emitHighLevelToolCall(
    name: string,
    args: unknown,
    explicitCallId?: string,
    explicitItemId?: string,
  ): void {
    try {
      this.ctx.tools.validateArgs(name, args);
    } catch (err) {
      const message = err instanceof ToolValidationError ? err.message : String(err);
      this.emitError(`scenario tool_call validation failed: ${message}`, "invalid_tool_call");
      throw new ScenarioHaltError("error");
    }
    const callId = explicitCallId ?? newCallId();
    const itemId = explicitItemId ?? itemIdFromCallId(callId);
    const serialized = JSON.stringify(args ?? {});

    this.closeOpenItemsExcept(null);
    const index = this.nextOutputIndex++;
    const initialItem: FunctionCallOutputItem = {
      id: itemId,
      type: "function_call",
      status: "in_progress",
      call_id: callId,
      name,
      arguments: "",
    };
    this.ctx.sse.send("response.output_item.added", {
      output_index: index,
      item: initialItem,
    });
    this.ctx.sse.send("response.function_call_arguments.delta", {
      item_id: itemId,
      output_index: index,
      delta: serialized,
    });
    this.ctx.sse.send("response.function_call_arguments.done", {
      item_id: itemId,
      output_index: index,
      arguments: serialized,
    });
    const finalItem: FunctionCallOutputItem = {
      ...initialItem,
      status: "completed",
      arguments: serialized,
    };
    this.ctx.sse.send("response.output_item.done", {
      output_index: index,
      item: finalItem,
    });
    this.outputItems.push(finalItem);
    this.pendingToolCalls.push(callId);
    this.ctx.state.pendingToolCallIds.add(callId);
  }

  private openFunctionCallItem(name: string, callId: string, explicitItemId?: string): void {
    // Low-level mode: validate the tool exists but don't type-check args yet
    // (they may stream in across multiple deltas).
    if (!this.ctx.tools.has(name)) {
      this.emitError(
        `scenario tool_call_start references unknown tool "${name}"`,
        "invalid_tool_call",
      );
      throw new ScenarioHaltError("error");
    }
    this.closeOpenItemsExcept(null);
    const itemId = explicitItemId ?? itemIdFromCallId(callId);
    const index = this.nextOutputIndex++;
    this.openFunctionCall = { index, itemId, callId, name, argsBuffer: "" };
    const item: FunctionCallOutputItem = {
      id: itemId,
      type: "function_call",
      status: "in_progress",
      call_id: callId,
      name,
      arguments: "",
    };
    this.ctx.sse.send("response.output_item.added", {
      output_index: index,
      item,
    });
  }

  private appendFunctionCallDelta(callId: string, delta: string): void {
    if (!this.openFunctionCall || this.openFunctionCall.callId !== callId) {
      this.emitError(
        `tool_call_delta for callId "${callId}" has no matching tool_call_start`,
        "invalid_tool_call",
      );
      throw new ScenarioHaltError("error");
    }
    this.openFunctionCall.argsBuffer += delta;
    this.ctx.sse.send("response.function_call_arguments.delta", {
      item_id: this.openFunctionCall.itemId,
      output_index: this.openFunctionCall.index,
      delta,
    });
  }

  private closeFunctionCallItem(callId: string): void {
    if (!this.openFunctionCall || this.openFunctionCall.callId !== callId) {
      this.emitError(
        `tool_call_end for callId "${callId}" has no matching tool_call_start`,
        "invalid_tool_call",
      );
      throw new ScenarioHaltError("error");
    }
    const fc = this.openFunctionCall;
    this.ctx.sse.send("response.function_call_arguments.done", {
      item_id: fc.itemId,
      output_index: fc.index,
      arguments: fc.argsBuffer,
    });
    const finalItem: FunctionCallOutputItem = {
      id: fc.itemId,
      type: "function_call",
      status: "completed",
      call_id: fc.callId,
      name: fc.name,
      arguments: fc.argsBuffer,
    };
    this.ctx.sse.send("response.output_item.done", {
      output_index: fc.index,
      item: finalItem,
    });
    this.outputItems.push(finalItem);
    this.pendingToolCalls.push(fc.callId);
    this.ctx.state.pendingToolCallIds.add(fc.callId);
    this.openFunctionCall = null;
  }

  // ---------------------------------------------------------------------------
  // Terminal steps
  // ---------------------------------------------------------------------------

  private emitCompleted(): void {
    this.finalizeOpenItems();
    this.ctx.sse.send("response.completed", {
      response: buildResponseObject(this.responseFields(), "completed", this.outputItems),
    });
    this.ctx.sse.end();
  }

  private emitCancelled(): void {
    this.finalizeOpenItems();
    this.ctx.sse.send("response.completed", {
      response: buildResponseObject(this.responseFields(), "cancelled", this.outputItems),
    });
    this.ctx.sse.end();
  }

  private emitError(message: string | undefined, code: string | undefined): void {
    const error = {
      code: code ?? "scenario_error",
      message: message ?? "Scenario emitted an error step.",
    };
    this.ctx.sse.send("response.failed", {
      response: buildResponseObject(this.responseFields(), "failed", this.outputItems, { error }),
    });
    this.ctx.sse.end();
  }

  private async runHang(): Promise<void> {
    this.ctx.onHang?.();
    if (this.ctx.abortSignal.aborted) return;
    await new Promise<void>((resolve) => {
      const onAbort = () => resolve();
      this.ctx.abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private emitResponseLifecycle(
    event: "response.created" | "response.in_progress",
    status: "in_progress",
  ): void {
    this.ctx.sse.send(event, {
      response: buildResponseObject(this.responseFields(), status, []),
    });
  }

  private responseFields() {
    const mirror = this.ctx.requestMirror ?? {};
    return {
      id: this.ctx.responseId,
      model: this.ctx.model,
      createdAt: this.ctx.createdAt,
      tools: mirror.tools,
      temperature: mirror.temperature,
      topP: mirror.topP,
      maxOutputTokens: mirror.maxOutputTokens,
      parallelToolCalls: mirror.parallelToolCalls,
      toolChoice: mirror.toolChoice,
      reasoning: mirror.reasoning,
      metadata: mirror.metadata,
    };
  }

  private closeOpenItemsExcept(keep: "reasoning" | "message" | null): void {
    if (keep !== "reasoning" && this.openReasoning) {
      this.closeReasoningItem();
    }
    if (keep !== "message" && this.openMessage) {
      this.closeMessageItem();
    }
  }

  /**
   * Close any still-open output items prior to a terminal event. A scenario
   * that reaches `completed` (or `cancelled`) with an unclosed low-level
   * function call is an authoring mistake — but we still need to emit a valid
   * Responses envelope, so we synthesize the missing `arguments.done` and
   * `output_item.done` events from whatever was streamed so far.
   */
  private finalizeOpenItems(): void {
    this.closeReasoningItem();
    this.closeMessageItem();
    if (this.openFunctionCall) {
      this.closeFunctionCallItem(this.openFunctionCall.callId);
    }
  }

  private result(boundary: ExecutionBoundary): ExecutionResult {
    const scenarioExhausted = this.ctx.state.nextStepIndex >= this.ctx.scenario.steps.length;
    return {
      boundary,
      scenarioExhausted,
      pendingToolCalls: [...this.pendingToolCalls],
    };
  }

  private async runWait(ms: number): Promise<void> {
    if (ms <= 0) return;
    if (this.ctx.abortSignal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.ctx.abortSignal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      this.ctx.abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

/**
 * Thrown internally to short-circuit step execution when a step elected to
 * emit an error response. Callers catch it and treat it as a terminal boundary.
 */
export class ScenarioHaltError extends Error {
  constructor(public readonly boundary: ExecutionBoundary) {
    super(`scenario halted: ${boundary}`);
    this.name = "ScenarioHaltError";
  }
}
