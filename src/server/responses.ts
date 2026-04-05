import type { Request, Response } from "express";

import { newResponseId } from "../protocol/ids";
import { RequestParseError, parseResponsesRequest } from "../protocol/request";
import { parseScenarioSelector } from "../protocol/selector";
import { SseWriter } from "../protocol/sse";
import { type ExecutorContext, type RequestMirror, ScenarioExecutor } from "../runtime/executor";
import type { ScenarioStateStore } from "../runtime/state";
import { ToolRegistry } from "../runtime/tools";
import type { ScenarioLoader } from "../scenarios/loader";
import type { Scenario } from "../scenarios/types";

export interface ResponsesHandlerOptions {
  loader: ScenarioLoader;
  store: ScenarioStateStore;
  logger?: Pick<Console, "log" | "warn" | "error">;
}

/**
 * Build the Express handler for `POST /v1/responses`.
 *
 * The handler consults the scenario loader and state store to decide whether
 * to start a fresh scenario, resume an in-flight one, or fall back to a safe
 * synthetic response for unknown selectors.
 */
export function createResponsesHandler(opts: ResponsesHandlerOptions) {
  const { loader, store } = opts;
  const logger = opts.logger ?? console;

  return async function handleResponses(req: Request, res: Response): Promise<void> {
    let parsed: ReturnType<typeof parseResponsesRequest>;
    try {
      parsed = parseResponsesRequest(req.body);
    } catch (err) {
      if (err instanceof RequestParseError) {
        res.status(400).json({ error: { message: err.message, type: "invalid_request" } });
        return;
      }
      throw err;
    }

    const decision = decideScenario({ parsed, loader, store });
    if (decision.kind === "error") {
      res.status(400).json({ error: { message: decision.message, type: "invalid_request" } });
      return;
    }

    const sse = new SseWriter(res);
    sse.init();

    const abortController = new AbortController();
    // Listen on the *response* for close, and ignore closes that happen after
    // we've finished writing — otherwise `req.on("close")` fires on normal
    // body-parser completion and we misreport every request as aborted.
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on("close", onClose);

    const tools = new ToolRegistry(parsed.tools);
    const context: ExecutorContext = {
      sse,
      scenario: decision.scenario,
      state: decision.state,
      tools,
      model: parsed.model,
      responseId: newResponseId(),
      createdAt: Math.floor(Date.now() / 1000),
      abortSignal: abortController.signal,
      requestMirror: buildRequestMirror(parsed.raw),
    };

    const executor = new ScenarioExecutor(context);
    try {
      const result = await executor.run();

      // Clean up scenario state depending on how the run ended.
      if (decision.kind === "fallback") {
        // Synthetic fallback — do not persist any state.
        store.clear(parsed.promptCacheKey);
      } else if (result.boundary === "completed") {
        if (result.scenarioExhausted && decision.state.pendingToolCallIds.size === 0) {
          store.clear(parsed.promptCacheKey);
        }
      } else if (
        result.boundary === "error" ||
        result.boundary === "cancelled" ||
        result.boundary === "end_of_scenario"
      ) {
        store.clear(parsed.promptCacheKey);
      }
      // hang / disconnect: leave state alone. The client will typically not
      // come back for a continuation, and if it does the stale state can be
      // replaced by a fresh selector.
    } catch (err) {
      logger.error("[responses] executor crashed", err);
      if (!sse.isClosed()) {
        try {
          sse.send("response.failed", {
            response: {
              id: context.responseId,
              object: "response",
              created_at: context.createdAt,
              status: "failed",
              model: context.model,
              output: [],
              error: {
                code: "internal_error",
                message: (err as Error).message ?? "internal error",
              },
            },
          });
          sse.end();
        } catch {
          sse.destroy();
        }
      }
    } finally {
      res.off("close", onClose);
    }
  };
}

// -----------------------------------------------------------------------------
// Scenario selection decision
// -----------------------------------------------------------------------------

type Decision =
  | {
      kind: "fresh" | "resume" | "fallback";
      scenario: Scenario;
      state: import("../runtime/state").ScenarioState;
    }
  | { kind: "error"; message: string };

function decideScenario(args: {
  parsed: ReturnType<typeof parseResponsesRequest>;
  loader: ScenarioLoader;
  store: ScenarioStateStore;
}): Decision {
  const { parsed, loader, store } = args;
  const key = parsed.promptCacheKey;

  // 1. Tool-result continuation: if there are trailing tool outputs and we
  //    have in-flight state for this key, try to resume it.
  if (parsed.trailingToolOutputs.length > 0) {
    const existing = store.get(key);
    if (existing) {
      // Mark each arriving tool output as satisfied. Extra outputs that
      // don't correspond to any pending call are tolerated — real clients
      // legitimately re-send outputs from earlier turns because the full
      // history lives in `input`.
      for (const output of parsed.trailingToolOutputs) {
        existing.pendingToolCallIds.delete(output.callId);
      }
      // Only resume if every pending call from the prior turn is now
      // satisfied. Partial continuations (client dropped / forgot some tool
      // outputs) would otherwise advance the scenario past steps that were
      // supposed to wait for them, silently corrupting multi-tool runs.
      if (existing.pendingToolCallIds.size === 0) {
        store.touch(existing);
        return { kind: "resume", scenario: existing.scenario, state: existing };
      }
      const missing = Array.from(existing.pendingToolCallIds).sort();
      const errorScenario = buildMissingToolOutputsScenario(missing);
      const state = store.start(key, errorScenario);
      return { kind: "fallback", scenario: errorScenario, state };
    }
    // Tool outputs without in-flight state: fall through to fresh selection
    // or fallback. The client may have lost the scenario across a restart.
  }

  // 2. Fresh selector in latest user message.
  const selection = parseScenarioSelector(parsed.latestUserText);
  if (selection) {
    const scenario = loader.get(selection.id);
    if (!scenario) {
      const fallback = buildUnknownScenario(
        `Unknown scenario id "${selection.id}"`,
        loader.list().map((s) => s.id),
      );
      const state = store.start(key, fallback);
      return { kind: "fallback", scenario: fallback, state };
    }
    const state = store.start(key, scenario);
    return { kind: "fresh", scenario, state };
  }

  // 3. No selector. Return a helpful fallback response so the client stream
  //    still terminates cleanly.
  const fallback = buildUnknownScenario(
    "No scenario selected. Prefix your message with @mock[scenario-id] to choose one.",
    loader.list().map((s) => s.id),
  );
  const state = store.start(key, fallback);
  return { kind: "fallback", scenario: fallback, state };
}

/**
 * Mirror a subset of request-level fields back onto emitted response objects
 * so scenario tests can assert that their request configuration round-tripped.
 * Unknown / malformed values fall through to the executor defaults.
 */
function buildRequestMirror(raw: Record<string, unknown>): RequestMirror {
  const isNumberOrNull = (v: unknown): number | null | undefined =>
    typeof v === "number" || v === null ? v : undefined;
  return {
    tools: Array.isArray(raw.tools) ? (raw.tools as unknown[]) : undefined,
    temperature: isNumberOrNull(raw.temperature),
    topP: isNumberOrNull(raw.top_p),
    maxOutputTokens: isNumberOrNull(raw.max_output_tokens),
    parallelToolCalls:
      typeof raw.parallel_tool_calls === "boolean" ? raw.parallel_tool_calls : undefined,
    toolChoice: raw.tool_choice,
    reasoning:
      typeof raw.reasoning === "object" && raw.reasoning !== null ? raw.reasoning : undefined,
    metadata:
      typeof raw.metadata === "object" && raw.metadata !== null && !Array.isArray(raw.metadata)
        ? (raw.metadata as Record<string, unknown>)
        : undefined,
  };
}

/**
 * Build a synthetic scenario that emits a short assistant message explaining
 * the selection problem and then completes cleanly. The backend never fails a
 * Responses request just because the scenario is unknown — it always emits a
 * valid stream so client parsers keep working.
 */
export function buildUnknownScenario(message: string, availableIds: string[]): Scenario {
  const body =
    availableIds.length > 0
      ? `${message}\n\nAvailable scenarios: ${availableIds.join(", ")}`
      : message;
  return {
    id: "__unknown__",
    description: "Synthetic fallback for unknown or missing scenario selectors.",
    steps: [
      { type: "text_start" },
      { type: "text_delta", text: body },
      { type: "text_end" },
      { type: "completed" },
    ],
  };
}

/**
 * Build a synthetic scenario that emits `response.failed` when a tool-result
 * continuation arrives with one or more pending tool calls still outstanding.
 *
 * A correct client must return `function_call_output` for every tool call
 * the scenario emitted before the backend can advance past the wait point.
 * Accepting a partial continuation would silently corrupt multi-tool runs,
 * so the mock refuses loudly and lists which call ids are still pending.
 */
export function buildMissingToolOutputsScenario(missingCallIds: string[]): Scenario {
  const list = missingCallIds.length > 0 ? missingCallIds.join(", ") : "(unknown)";
  return {
    id: "__missing_tool_outputs__",
    description:
      "Synthetic error emitted when a tool-result continuation is missing one or more pending tool outputs.",
    steps: [
      {
        type: "error",
        code: "missing_tool_outputs",
        message: `Continuation request is missing function_call_output for pending tool call(s): ${list}. The scenario requires every previously-emitted tool call to be satisfied before it can advance.`,
      },
    ],
  };
}
