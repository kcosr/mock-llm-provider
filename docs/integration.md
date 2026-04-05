# Integrating a client app with mock-llm-provider

This guide shows how to point an existing OpenAI Responses integration at the
mock backend so you can drive scripted scenarios through your real app stack.

## 1. Start the backend

```bash
npm install
npm run dev
```

By default the backend listens on `http://127.0.0.1:4010` and loads scenarios
from `./scenarios/*.yaml`. Override with `HOST`, `PORT`, `SCENARIOS_DIR`, or
`SCENARIOS_WATCH` env vars as needed.

```bash
SCENARIOS_DIR=/path/to/your/scenarios PORT=4010 npm run dev
```

## 2. Point your client at the mock

Any OpenAI Responses-compatible SDK will work. Only two knobs matter:

- **`baseURL`**: point at the mock's `/v1` path.
- **`apiKey`**: any non-empty string — the mock does not check it.

### OpenAI Node SDK

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:4010/v1",
  apiKey: "mock",
});

const stream = await client.responses.create({
  model: "mock-gpt-5",
  stream: true,
  prompt_cache_key: "session-abc", // required for scenario resumption
  input: [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "@mock[streamed-success] hello" },
      ],
    },
  ],
});

for await (const event of stream) {
  console.log(event.type, event);
}
```

This is the exact pattern our `test/integration/sdk-interop.test.ts` uses to
validate wire-protocol fidelity against the real SDK parser on every test
run, so if your app uses the OpenAI Node SDK this will work.

### Real apps with a provider abstraction

Most apps wrap the OpenAI SDK behind a provider abstraction that accepts a
per-provider `baseURL` override. Pick whatever hook your app already exposes:

- **Environment override**: e.g. `OPENAI_BASE_URL=http://127.0.0.1:4010/v1`.
- **Per-provider config**: set the `openai` provider's `baseUrl` to the mock
  URL in your local app config.
- **Model id trick**: bind a specific model id (e.g. `openai/gpt-5.4`) to a
  provider override whose `baseUrl` points at the mock, so the mock only
  activates for that model.

## 3. Essentials your client MUST send

The mock requires two fields on every request to behave correctly:

| Field              | Why                                                    |
| ------------------ | ------------------------------------------------------ |
| `prompt_cache_key` | Used as the per-session key for scenario resumption    |
| `input` items      | The latest user `input_text` is scanned for a selector |

If `prompt_cache_key` is absent the mock falls back to `user`, and then to the
literal string `"default"` — which means *every* request from every client
collapses onto one session, and tool-call continuations will not line up.

## 4. Tool name alignment

When a scenario emits a `tool_call`, the client on the other end **actually
runs the tool**. This means two things:

1. The scenario's tool name must match a name the client sends in its
   request `tools` array — otherwise the mock fails the scenario with
   `response.failed` because the tool isn't in the request registry.
2. Canonical scenarios must only use **read-only** tools (the ones shipped
   in this repo use pi-mono / the assistant app's read-only tools: `read`,
   `ls`, `grep`, `find`). Never author a canonical scenario that references
   `write`, `edit`, or `bash` — the client will execute them.

If your client uses different tool names, either rename the scenarios to
match or add an alias scenario. See [`scenarios/README.md`](../scenarios/README.md)
for the full guidance.

## 5. Drive a scenario

Prefix the latest user message with `@mock[<scenario-id>]`:

```
@mock[tool-call-then-answer] please inspect this file
```

The mock parses the selector off the start of the latest user `input_text`,
replays the matching scenario, and ignores the remainder for scenario
selection (though scenario authors can use it as input later if they want).

List available ids from your terminal:

```bash
curl http://127.0.0.1:4010/v1/scenarios | jq
```

## 6. Running the backend alongside your app

Simplest pattern: two terminals.

```bash
# terminal A
cd mock-llm-provider && npm run dev

# terminal B
cd your-app && OPENAI_BASE_URL=http://127.0.0.1:4010/v1 npm run dev
```

If your app's dev loop already manages background services, add the mock as
another process manager entry. Keep the ownership split: the mock should run
standalone and the app should only know about its `baseURL`.

## 7. SDK error-handling gotcha

The OpenAI Node SDK's `stream.finalResponse()` helper does **not** treat
`response.failed` as a terminal error. Its internal accumulator has no case
for that event, so it silently resolves `finalResponse()` with whatever
in-progress snapshot it last saw. If your app relies on `finalResponse()`
alone to detect failure, it will miss the `mid-stream-error` scenario (and
real-world provider errors that surface the same way).

The fix is to attach a handler for the failure event explicitly:

```ts
stream.on("response.failed", (event) => {
  console.error("stream failed:", event.response.error);
});
```

Or iterate and check the event type:

```ts
for await (const event of stream) {
  if (event.type === "response.failed") {
    throw new Error(`provider failed: ${event.response.error?.message}`);
  }
}
```

Our `mid-stream-error` scenario is the canonical fixture for reproducing
this class of bug in a client.

## 8. What the backend does NOT do

- No fake user messages — the mock only scripts assistant turns.
- No token / cost accounting — `usage` is always `null`.
- No auth — all requests succeed regardless of `Authorization` header.
- No multi-protocol support in v1 — OpenAI Responses streaming only.

If your app depends on realistic `usage` accounting or provider error shapes
specific to your provider's non-Responses API, the mock is not the right tool
for those specific tests.
