import * as fs from "node:fs";
import { type Server, createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";

import { ScenarioStateStore } from "../../src/runtime/state";
import { ScenarioLoader } from "../../src/scenarios/loader";
import { createApp } from "../../src/server/app";

const silentLogger: Pick<Console, "log" | "warn" | "error"> = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Write scenario YAML files into a temp dir and build a test app bound to a
 * ScenarioLoader that reads from it. Returns the app plus the store and
 * cleanup hook.
 */
export async function createTestApp(yamlBySlug: Record<string, string>): Promise<{
  app: ReturnType<typeof createApp>;
  loader: ScenarioLoader;
  store: ScenarioStateStore;
  cleanup: () => void;
  dir: string;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-llm-test-"));
  for (const [slug, content] of Object.entries(yamlBySlug)) {
    fs.writeFileSync(path.join(dir, `${slug}.yaml`), content);
  }
  const loader = new ScenarioLoader({ dir, logger: silentLogger });
  await loader.load();
  const store = new ScenarioStateStore();
  const app = createApp({ loader, store, logger: silentLogger });
  return {
    app,
    loader,
    store,
    dir,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Bind a test app to an ephemeral HTTP listener and return a fetch-friendly
 * base URL. Used for streaming tests that need to inspect partial SSE data
 * before the scenario ends (e.g. `hang` / `disconnect`).
 */
export async function listenTestApp(yamlBySlug: Record<string, string>): Promise<{
  baseUrl: string;
  server: Server;
  loader: ScenarioLoader;
  store: ScenarioStateStore;
  cleanup: () => Promise<void>;
}> {
  const built = await createTestApp(yamlBySlug);
  const server = createServer(built.app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to resolve test server address");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    server,
    loader: built.loader,
    store: built.store,
    cleanup: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      built.cleanup();
    },
  };
}

/**
 * Stream an SSE response chunk-by-chunk and stop once `until` returns true on
 * the accumulated body. Returns whatever was read before the stop condition or
 * timeout fired — useful for observing partial output from scenarios that
 * never call response.completed (hang, disconnect, etc.).
 */
export async function readUntil(
  url: string,
  body: unknown,
  until: (accumulated: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let acc = "";
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.body) return acc;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) return acc;
      acc += decoder.decode(value, { stream: true });
      if (until(acc)) {
        controller.abort();
        return acc;
      }
    }
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      return acc;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build a Responses request body for a given user message + tools. Defaults
 * the model, prompt_cache_key, and streaming flag.
 */
export function buildRequestBody(opts: {
  userMessage?: string;
  promptCacheKey?: string;
  tools?: Array<{ name: string; parameters?: Record<string, unknown>; description?: string }>;
  extraInputItems?: unknown[];
  model?: string;
}): Record<string, unknown> {
  const input: unknown[] = [];
  if (opts.userMessage !== undefined) {
    input.push({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: opts.userMessage }],
    });
  }
  if (opts.extraInputItems) {
    input.push(...opts.extraInputItems);
  }
  return {
    model: opts.model ?? "mock-test-model",
    stream: true,
    prompt_cache_key: opts.promptCacheKey ?? "test-session",
    input,
    tools: (opts.tools ?? []).map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.parameters ?? {
        type: "object",
        properties: {},
        additionalProperties: true,
      },
    })),
  };
}
