# mock-llm-provider

> Scripted OpenAI Responses mock backend. Replay streaming, reasoning, and tool calls from YAML scenarios to reproduce client bugs deterministically.

A standalone HTTP server that speaks the OpenAI Responses streaming API well
enough for real provider SDKs to parse it, but replays **pre-authored YAML
scenarios** instead of talking to a model. Point any OpenAI-compatible client
at `http://127.0.0.1:4010/v1` and drive assistant behavior from a chat message:

```
@mock[tool-call-then-answer] inspect this file
```

The backend looks up the scenario, streams back its scripted assistant turn
(reasoning blocks, text deltas, tool calls, failures, hangs, disconnects —
whatever the YAML says), and survives tool-result round-trips so multi-turn
flows work end-to-end.

## Why use it

- **Reproduce wire-protocol bugs offline.** Partial deltas, hung streams,
  dropped tool outputs, mid-stream errors — any pathological shape you can
  describe in YAML becomes a permanent regression fixture.
- **Keep the real client stack.** Unlike a client-side replay harness, this
  goes through your actual provider SDK (the OpenAI Node SDK, pi-ai, etc.),
  so it exercises real parsers, accumulators, and tool-calling logic.
- **Deterministic and fast.** No flaky model calls, no rate limits, no API
  keys to rotate, no cost per run. Scenarios run in milliseconds (or on a
  scripted schedule with `wait` steps for visible pacing).
- **Hot-reload authoring loop.** Edit a YAML file, save, fire the scenario
  from your UI — the backend picks up the change automatically.

## How it works

```mermaid
flowchart LR
  subgraph ClientApp["Client app"]
    UI["User message<br/>@mock[scenario-id] ..."]
    SDK["OpenAI SDK / pi-ai"]
  end

  subgraph Mock["mock-llm-provider"]
    Parse["Request parser<br/>(extract @mock[...] selector)"]
    Loader["Scenario loader<br/>./scenarios/*.yaml"]
    State["Per-session state<br/>(prompt_cache_key)"]
    Exec["Step executor"]
    SSE["SSE writer<br/>(Responses event envelope)"]
  end

  UI --> SDK
  SDK -- "POST /v1/responses" --> Parse
  Parse --> Loader
  Parse --> State
  Loader --> Exec
  State --> Exec
  Exec --> SSE
  SSE -- "streamed events" --> SDK
  SDK --> UI
```

Each scenario is a flat list of canonical steps that map one-to-one onto
OpenAI Responses SSE events. A scripted turn may cross multiple HTTP requests
when it emits a tool call:

```mermaid
sequenceDiagram
  participant C as Client
  participant M as mock-llm-provider
  participant T as Tool (real)

  C->>M: POST /v1/responses<br/>@mock[tool-call-then-answer]
  M->>M: parse selector<br/>start scenario state
  M-->>C: response.created
  M-->>C: reasoning deltas
  M-->>C: function_call item (read README.md)
  M-->>C: response.completed
  Note over M: state persists<br/>pending: call_abc

  C->>T: execute read("README.md")
  T-->>C: file contents

  C->>M: POST /v1/responses<br/>+ function_call_output (call_abc)
  M->>M: match call_id<br/>resume scenario
  M-->>C: response.created
  M-->>C: text deltas ("final answer")
  M-->>C: response.completed
  Note over M: state cleared
```

The backend keys scenario state by `prompt_cache_key` (which every modern
OpenAI client sets automatically from its session id), so parallel sessions
never collide.

## Quick start

```bash
npm install
npm run dev
```

The server listens on `http://127.0.0.1:4010`. Point a client at `/v1`:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:4010/v1",
  apiKey: "mock", // the mock ignores the value but the SDK requires one
});

const stream = await client.responses.create({
  model: "scenarios",
  stream: true,
  prompt_cache_key: "my-session",
  input: [
    {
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

Full step-by-step integration guide (including how to wire this into apps
behind a provider abstraction) lives in
[`docs/integration.md`](docs/integration.md).

## Driving a scenario

Prefix the **latest user message** with `@mock[<scenario-id>]`:

```
@mock[reasoning-then-answer] walk me through the plan
```

The backend parses the selector off the start of the message, looks up the
scenario in `./scenarios/`, and replays it. The rest of the message text is
discarded for selection purposes (the scenario doesn't see it).

If the id is unknown or no selector is present, the backend still emits a
valid Responses envelope carrying a short assistant message listing the
available scenarios — client parsers always see a well-formed stream.

### Session key

Every request must include `prompt_cache_key`. The backend keys scenario
state by this field so continuations (tool-result round-trips) can find
their in-flight scenario. Requests without it are rejected with `400
invalid_request` — this is deliberate, because silent fallbacks would let
unrelated conversations collide on shared state.

OpenAI SDK clients (and pi-ai) populate `prompt_cache_key` automatically
from their session id, so this is only a concern for raw `curl` testing.

## Scenario authoring

Scenarios live in `./scenarios/*.yaml`, one file per id. The filename is
free-form but convention is `<scenario-id>.yaml` matching the `id:` field.
Each scenario is a flat list of steps executed in order.

### Step types

| Step | Purpose |
|------|---------|
| `wait` | Sleep `ms` milliseconds (respects client abort) |
| `reasoning_start` | Begin a reasoning summary block |
| `reasoning_delta` | Append `text` to the current reasoning summary |
| `reasoning_end` | Finalize the reasoning item |
| `text_start` | Begin an assistant message |
| `text_delta` | Stream `text` into the current message |
| `text_end` | Finalize the message item |
| `tool_call` | High-level: validate + emit a full function call |
| `tool_call_start` | Exact mode: open a streaming function call |
| `tool_call_delta` | Exact mode: append raw argument chunks |
| `tool_call_end` | Exact mode: close the function call |
| `completed` | Emit `response.completed` and end the stream |
| `error` | Emit `response.failed` with a scripted error |
| `hang` | Stop emitting, keep the SSE connection open |
| `disconnect` | Tear down the connection without `response.completed` |
| `cancelled` | Emit `response.completed` with `status: "cancelled"` |

### High-level tool calls

The normal way to script a tool call is the high-level form. The backend
looks up the tool name in the request's `tools` array, validates the args
against the tool's JSON Schema, and emits the canonical Responses
`function_call` event sequence:

```yaml
- type: tool_call
  name: "read"
  args:
    path: "README.md"
```

If the tool name isn't in the request or the args fail schema validation,
the scenario fails with `response.failed` rather than emitting an invalid
tool call. Pin `callId` / `itemId` explicitly when you need stable ids for
assertions or continuation matching.

> **Safety**: canonical scenarios must only reference **read-only** tools.
> Tool calls are executed for real by the connected client — a scenario
> that calls `bash` or `write` will actually run it. See
> [`scenarios/README.md`](scenarios/README.md) for the full rationale and
> the list of allowed tools.

### Exact streaming-control mode

For tests that need wire-level control over argument chunking (e.g.
reproducing a client's partial-delta rendering bug), use the low-level
trio of `tool_call_start` / `tool_call_delta` / `tool_call_end`:

```yaml
- type: tool_call_start
  name: "read"
  callId: "call_1"
  itemId: "fc_call_1"
- type: tool_call_delta
  callId: "call_1"
  argumentsDelta: "{\"path\":\""
- type: wait
  ms: 120
- type: tool_call_delta
  callId: "call_1"
  argumentsDelta: "README.md\"}"
- type: tool_call_end
  callId: "call_1"
```

### Tool-result continuations

After a scenario emits a tool call and sends `response.completed`, the
client executes the tool and sends a follow-up request with a
`function_call_output` item at the tail of `input`. The backend matches
by `call_id` against the pending set for the current `prompt_cache_key`
and resumes the scenario at the next step.

Partial continuations are rejected: if a scenario emits two tool calls
and the client returns only one output, the mock emits `response.failed`
with code `missing_tool_outputs` rather than advancing the scenario
incorrectly.

### Timing control

Every step can be preceded by a `wait` step to pace the stream:

```yaml
- type: text_delta
  text: "Hello"
- type: wait
  ms: 150
- type: text_delta
  text: " world"
```

Practical numbers:

| Effect | Per-chunk wait |
|--------|----------------|
| Character-by-character typing | 20–40ms |
| Word-by-word | 40–80ms |
| Natural rhythm with punctuation pauses | 60–120ms + 250–500ms at commas/periods |
| Explicit "thinking" gap | 800–1500ms |
| Test hang detection | 5000ms+ |

### `chunkBy` shorthand for paced text

Writing `text_delta` + `wait` pairs for every word gets verbose fast. Both
`text_delta` and `reasoning_delta` accept an optional `chunkBy` + `intervalMs`
shorthand that splits the text at runtime and emits one SSE delta per chunk
with waits in between:

```yaml
- type: text_delta
  text: "Streaming text is surprisingly tricky to get right."
  chunkBy: word     # "word" | "char"
  intervalMs: 70    # wait between chunks; omit for back-to-back emission
```

- **`chunkBy: word`** splits on whitespace, keeping leading whitespace
  attached to the following word — mimics how real LLMs stream tokens.
- **`chunkBy: char`** emits one SSE event per user-perceived character
  (grapheme cluster, via `Intl.Segmenter`). Composite glyphs — ZWJ emoji
  like 👨‍👩‍👧, regional-indicator flags like 🇺🇸, skin-tone modifiers
  like 👋🏽, keycaps like 1️⃣, and combining-mark sequences like `e` +
  U+0301 — stay together as a single chunk, so a client that re-renders
  on every delta never sees half-formed glyphs.
- **`intervalMs`** is the gap between consecutive chunks. `intervalMs`
  without `chunkBy` is a schema error — the validator rejects it rather
  than letting ambiguous intent through.
- Without `chunkBy`, a delta is emitted as one SSE event exactly as before
  (backward compatible with every existing scenario).

Mix the shorthand with explicit `wait` steps to get variable pacing — e.g.
paced words within a sentence, a longer pause at a paragraph break:

```yaml
- type: text_delta
  text: "First sentence with steady word pacing."
  chunkBy: word
  intervalMs: 70
- type: wait
  ms: 500                 # longer pause between sentences
- type: text_delta
  text: "Second sentence continues at the same word rate."
  chunkBy: word
  intervalMs: 70
```

See `scenarios/paced-stream.yaml` (15 steps, ~8s runtime) and
`scenarios/paced-tool-then-answer.yaml` (33 steps including tool call,
~14s runtime) for full examples.

## Canonical scenario library

| Id | Tool | Exercises |
|----|------|-----------|
| `streamed-success` | — | Happy-path streamed assistant text |
| `reasoning-then-answer` | — | Reasoning summary plus streamed final answer |
| `long-delay-answer` | — | Reasoning, long pause, then short answer |
| `mid-stream-error` | — | Partial text then `response.failed` |
| `paced-stream` | — | ~10s visibly-paced reasoning + two paragraphs |
| `tool-call-then-answer` | `read` | Tool call → continuation → final answer |
| `tool-call-then-hang` | `read` | Tool call followed by a hung SSE stream |
| `tool-call-then-disconnect` | `ls` | Tool call followed by a hard socket disconnect |
| `tool-call-interrupt` | `read` | Exact-mode partial tool call then hang |
| `grep-then-answer` | `grep` | Grep tool call → continuation with results |
| `find-then-answer` | `find` | Find tool call → continuation with located files |
| `paced-tool-then-answer` | `read` | ~14s visibly-paced reasoning + tool + reasoning + answer |

All tool-using scenarios reference pi-mono's read-only tools (`read`, `ls`,
`grep`, `find`) so they're safe to run against real clients.

## HTTP endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/v1/responses` | OpenAI Responses-compatible streaming endpoint |
| `GET` | `/health` | Health check + loaded scenario ids + loader diagnostics |
| `GET` | `/v1/scenarios` | Scenario metadata for tooling (id, description, step count) |

## Configuration

Environment variables:

| Variable | Default | Purpose |
|----------|---------|---------|
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `4010` | Bind port |
| `SCENARIOS_DIR` | `./scenarios` | Absolute path to scenario directory |
| `SCENARIOS_WATCH` | `1` | Set to `0` to disable hot reload |

## Commands

- `npm run dev` — start the server with `tsx watch`
- `npm run build` — compile TypeScript into `dist/`
- `npm run start` — run the built JS entrypoint
- `npm run test` — run unit + integration + SDK-interop tests
- `npm run check` — lint, typecheck, and test in one go
- `npm run lint` — biome lint check
- `npm run lint:fix` — biome lint + autofix
- `npm run format` — biome format write

## Testing

The suite covers three layers:

- **Unit tests** for the parser, selector, schema validator, loader, state
  store, and tool registry.
- **Protocol tests** that hit `POST /v1/responses` directly, parse the SSE
  output, and assert on framing, event ordering, `sequence_number`
  monotonicity, and terminal boundary behavior for every scenario shape.
- **SDK interop tests** that point the real OpenAI Node SDK at an in-process
  mock instance and assert `stream.finalResponse()` shape matches the
  scripted scenario. This catches wire-format drift that synthetic parsing
  tests would miss.

Run with `npm run check`.

## Docs

- **[Documentation Index](docs/index.md)**
- **[Client Integration Guide](docs/integration.md)** — baseURL override,
  SDK examples, required request fields, and the `response.failed`
  handling gotcha in the OpenAI Node SDK
- **[Bug → Scenario → Regression Workflow](docs/workflow.md)** — how to
  turn a reproduced client bug into a permanent scenario fixture
- **[Backend Design Doc](docs/design/mock-provider-backend.md)** — full
  wire-protocol contract, step semantics, phase roadmap

## Status

Early v0 — the canonical step vocabulary, scenario loader, and streaming
executor are stable, and the test suite pins the wire contract against the
real OpenAI SDK parser on every run. Designed to be paired with a specific
client app for iterative bug reproduction; extensions (new step types,
additional wire protocols, richer selector syntax) land as real use cases
surface them.
