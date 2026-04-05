# Mock Provider Backend

## Overview

Build a standalone mock LLM backend that apps can target through an existing
provider SDK integration. The goal is to reproduce session rendering,
streaming, tool-call, and transcript bugs against the real app stack without a
client-only replay harness.

The first version targets OpenAI Responses-compatible streaming.

## Goals

- Reproduce real assistant-turn behavior through a real provider SDK path.
- Script per-turn assistant behavior:
  - reasoning / thinking blocks
  - streamed assistant text deltas
  - tool calls and argument deltas
  - tool results
  - delays between events
  - errors and incomplete turns
- Let users drive scenarios from normal chat messages.
- Keep the backend independently runnable and reusable across apps.

## Non-Goals

- Fake user messages emitted by the provider itself.
- Multiple wire protocols in v1.
- Provider-accurate token usage or cost accounting.

## Recommended First Integration

The first version should expose an OpenAI Responses-compatible API and be wired
into a client app by overriding the provider `baseUrl` for a known
OpenAI-Responses model.

For the assistant app that motivated this work, a concrete example is:

- model id: `openai/gpt-5.4`
- provider override: `openai`
- base URL override: `http://127.0.0.1:4010/v1`

## User Interaction Model

Each real user message drives exactly one scripted assistant turn.

If the scripted turn emits a tool call, the same turn may continue across one or
more provider HTTP requests as tool results come back upstream.

## Scenario Selection

Recommended v1 syntax:

- `@mock[tool-call-interrupt] inspect this file`

The backend should:

- parse the selector from the latest user message
- use the stripped remainder as scenario input where relevant
- leave the user-visible message unchanged

## Scenario State Key Rule

The backend must support scenario resumption across tool-result follow-up
requests.

V1 contract:

- use `prompt_cache_key` as the stable per-session key
- detect tool-result continuations from trailing `function_call_output` items in
  Responses `input`
- if a continuation arrives and there is an in-flight scenario for that
  `prompt_cache_key`, resume it
- otherwise, parse a fresh selector from the latest user `input_text` item and
  replace any stale in-flight scenario state for that key

## Scenario Storage

- `./scenarios/*.yaml`
- one file per scenario id
- hot-reload on file change is recommended in v1

Example:

```yaml
id: tool-call-interrupt
description: Tool call followed by a hung stream.

steps:
  - type: reasoning_start
  - type: reasoning_delta
    text: "Inspecting the repository state."
  - type: wait
    ms: 150
  - type: tool_call_start
    callId: "call_1"
    itemId: "fc_call_1"
    name: "read"
  - type: tool_call_delta
    callId: "call_1"
    itemId: "fc_call_1"
    argumentsDelta: "{\"path\":\"README.md\"}"
  - type: wait
    ms: 250
  - type: hang
```

Happy-path example:

```yaml
id: streamed-success
description: Reasoning plus a normal streamed final answer.

steps:
  - type: reasoning_start
  - type: reasoning_delta
    text: "Reviewing the request."
  - type: reasoning_end
  - type: text_start
  - type: text_delta
    text: "Done."
  - type: text_end
  - type: completed
```

## Canonical Step Types

- `wait`
- `reasoning_start`
- `reasoning_delta`
- `reasoning_end`
- `text_start`
- `text_delta`
- `text_end`
- `tool_call_start`
- `tool_call_delta`
- `tool_call_end`
- `completed`
- `error`
- `hang`
- `disconnect`
- `cancelled`

Compact helpers are out of scope for v1.

## Tool Call Identity

Responses function calls carry two ids:

- `callId`: logical function call id
- `itemId`: Responses output-item id

The backend should model both. For Responses compatibility, `itemId` should
start with `fc_`. If omitted, the backend may derive a deterministic default
such as `fc_<normalized_callId>`.

## Tool Definitions And Scripted Calls

The backend receives tool definitions from the client app in normal OpenAI
Responses request format through the `tools` field. That means scenarios do not
need to re-declare tool schemas.

Instead, the backend should:

1. parse `tools` into a request-local tool registry keyed by tool name
2. validate scripted tool calls against the provided schema
3. emit Responses `function_call` events only for tools that are present in the
   current request, unless an explicit non-strict mode is added later

### Normal authoring mode

The normal scenario authoring mode should be high-level:

```yaml
- type: tool_call
  name: "read"
  args:
    path: "README.md"
```

Tool names are entirely client-defined — the backend looks up whatever name
the scenario references in the request's `tools` array. The examples in this
doc use `read` because that is the name pi-mono / the assistant app uses for
its read-file capability. Substitute whatever names your client exposes.

At runtime, the backend should:

- find the named tool in the request `tools`
- validate `args` against the tool's `parameters` schema
- serialize the arguments to JSON
- emit the canonical Responses function-call sequence using generated or
  scenario-provided `callId` and `itemId`

If validation fails, the backend should fail the scenario clearly rather than
emitting an invalid tool call.

### Exact streaming-control mode

For scenarios that need exact wire-level control over argument chunking, the
backend should also support low-level steps:

- `tool_call_start`
- `tool_call_delta`
- `tool_call_end`

Those steps are for targeted streaming tests. The high-level `tool_call` form
should be the default authoring path for most scenarios.

### Tool result follow-up handling

After a scripted tool call is emitted, the backend should expect a later
provider request containing one or more `function_call_output` items in
`input`.

The backend should:

- match those outputs by `callId`
- resume the in-flight scenario for the current `prompt_cache_key`
- optionally inspect tool output payloads for future branching logic

For v1, the backend only needs to resume on matching tool outputs. Branching on
tool output contents can remain a later enhancement.

## Canonical Interruption Semantics

- `hang`: keep the SSE connection open and stop emitting events
- `disconnect`: close the SSE connection without `response.completed`
- `cancelled`: emit `response.completed` with `status: "cancelled"`
- `error`: emit `response.failed` or top-level `error`

## API Contract

### Endpoint

`POST /v1/responses`

### Minimum request fields to accept

- `model`
- `input`
- `stream`
- `tools`
- `temperature`
- `max_output_tokens`
- `reasoning`
- `store`

The backend may ignore fields it does not need, but it should not reject a
normal provider request for including them.

The `reasoning` field should be accepted in object form, for example:

```json
{
  "reasoning": {
    "effort": "medium",
    "summary": "auto"
  }
}
```

### Streaming requirements

The target client is the OpenAI Node SDK streaming parser, so SSE framing must
match standard OpenAI Responses streaming:

```text
event: response.output_text.delta
data: {"type":"response.output_text.delta","delta":"Hello"}

```

Each event must be framed as `event: <name>` plus `data: <json>` followed by a
blank line.

For tool calls, emit the standard Responses sequence:

1. `response.output_item.added` with a `function_call` item
2. zero or more `response.function_call_arguments.delta`
3. `response.function_call_arguments.done`
4. `response.output_item.done`

Unknown-scenario responses should still emit a complete valid Responses stream,
including `response.completed`.

## Repository / Lifecycle

This backend lives in its own repo.

The first version can be started manually during development. App-specific helper
scripts can be added later, but the backend should remain independently runnable.

## Phase 1: Scaffold And Contract Fixtures

Goal: establish the standalone repo, the contract surface, and the fixtures that
will keep the implementation honest.

- scaffold the standalone repo
- implement basic server boot, health endpoint, and project tooling
- define the scenario schema and validation rules
- capture real provider request fixtures via `onPayload`
- validate the request parser against those fixtures
- document the exact OpenAI Responses event subset this backend will support

Exit criteria:

- repo builds and tests cleanly
- request fixtures from a real app/provider path are checked into the repo
- the scenario schema is concrete enough to implement against

## Phase 2: Functional Mock Backend

Goal: reach a minimally working mock backend that can drive real assistant turns
through an existing provider SDK integration.

- implement `POST /v1/responses`
- implement scenario loading and hot reload
- implement scenario selection from the latest user message
- support scenario resumption across tool-result continuations
- emit valid Responses-compatible SSE streams for:
  - reasoning
  - text
  - tool calls
  - completed
  - error
  - hang / disconnect / cancelled behaviors
- return a valid unknown-scenario fallback response

Exit criteria:

- a real app can point its provider `baseUrl` at the backend and complete
  scripted turns
- tool-call scenarios continue correctly across follow-up provider requests
- the backend can reproduce both a normal completed turn and at least one
  pathological hanging or interrupted case

## Phase 3: Usable Scenario Coverage

Goal: make the backend genuinely useful for day-to-day debugging rather than
just technically functional.

- add the initial high-value scenario library
- include at least:
  - streamed success
  - reasoning then final answer
  - tool call then final answer
  - tool call then hang
  - tool call then disconnect
  - mid-stream error
  - long delayed final answer
- document scenario ids and expected user-visible behavior
- add protocol tests against the backend for those scenarios
- add tests that assert emitted SSE framing and event order

Exit criteria:

- common rendering and replay bug classes have named scenario coverage
- scenario files can be edited and reloaded quickly during local debugging
- protocol tests protect the backend contract from accidental drift

## Phase 4: Regression Workflow

Goal: make the backend part of a repeatable debugging and regression process for
real app consumers.

- add a documented app integration workflow using a `baseUrl` override
- add one or more example agent configs for consumer apps
- document the developer loop for running the backend alongside an app
- add a lightweight end-to-end workflow or smoke test using a real app client
- define a process for turning reproduced bugs into canonical scenarios
- optionally add helper scripts in consumer repos that launch their app and the
  backend together without coupling ownership

Exit criteria:

- a developer can reproduce a known bug with a documented scenario id and setup
- a developer can add a new scenario when a new bug is found
- at least one real consumer app has a documented or automated workflow using
  the backend for regression verification
