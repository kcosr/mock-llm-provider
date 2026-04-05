# Bug → Scenario → Regression Workflow

This doc describes the loop for turning a reproduced client bug into a
permanent regression scenario in this repo.

The goal is that every pathological wire-protocol bug we hit in a real app
becomes a named scenario with protocol tests that protect against drift.

## The loop

```
  ┌──────────────┐   ┌────────────────┐   ┌──────────────────┐   ┌────────────────┐
  │ 1. Reproduce │ → │ 2. Capture raw │ → │ 3. Author a YAML │ → │ 4. Add protocol│
  │    the bug   │   │    provider    │   │    scenario that │   │    test that   │
  │    in-app    │   │    events      │   │    replays it    │   │    pins it     │
  └──────────────┘   └────────────────┘   └──────────────────┘   └────────────────┘
                                                                          │
                                                                          ▼
                                                              ┌──────────────────────┐
                                                              │ 5. Fix the client    │
                                                              │    (or accept it)    │
                                                              │    with the scenario │
                                                              │    as the fixture    │
                                                              └──────────────────────┘
```

## 1. Reproduce the bug against a real provider

Hit the bug in your client app against the *real* OpenAI Responses endpoint
first. Two reasons:

- It proves the bug is real and not a mock artifact.
- It gives you real wire events to copy from when authoring the scenario.

## 2. Capture the raw provider events

The SSE stream is the source of truth. Capture it in whichever way is least
invasive for your app:

- **`curl` the provider directly** with the same request body your app sent,
  and save the response to a file.
- **Tap your provider SDK's `onPayload` / response-inspection hook** if it
  has one, and `JSON.stringify` the raw events.
- **Use `mitmproxy` / similar** to snoop on the app's outbound HTTPS traffic.

What you want at the end is an ordered list of events: their `event:` name,
their payload, and roughly when each fired relative to the others. You do
not need the full payloads verbatim — just enough to recreate the shape of
the turn (which items appear, in what order, with what deltas, and where the
pathology happens).

## 3. Author a scenario that replays it

Create `./scenarios/<bug-id>.yaml`. Pick a human-readable id that will age
well (e.g. `tool-call-then-hang`, not `bug-1234`). Populate `description`
with a one-line summary linking back to the original incident if one exists.

Prefer the high-level step forms (`text_start` / `text_delta`, `tool_call`)
unless the bug is specifically about wire-level chunking — in which case use
`tool_call_start` / `tool_call_delta` / `tool_call_end` so you can reproduce
the exact partial deltas.

For bugs in the *spaces between events*, use `wait` with the observed
delays. For bugs triggered by stream termination, use `hang`, `disconnect`,
`cancelled`, or `error` as the final step.

Reload the backend (hot reload is on by default) and drive the scenario from
your app with `@mock[<bug-id>] ...`. Confirm you can reproduce the client
bug against the mock. If you can't, the capture is incomplete — go back to
step 2.

## 4. Pin the scenario with a protocol test

Add a test to `test/integration/canonical-scenarios.test.ts` that:

1. Loads the real `./scenarios/` directory (the helper already does this).
2. Drives the new scenario id via `supertest` or `listenTestApp` +
   `readUntil` (for hanging scenarios).
3. Asserts the emitted events match what the client bug needs — at minimum
   the presence, ordering, and terminal boundary.

Protocol tests protect the scenario from drift. If a later change to the
executor accidentally reorders or renames an event, the pinned test will
fail instead of the bug being silently re-masked.

If the bug affects wire format broadly (not just one scenario), also
consider adding an assertion to `test/integration/sdk-interop.test.ts` so
the real OpenAI Node SDK parser validates the fix.

## 5. Fix (or document) the client

With the scenario in place, you now have a permanent, offline reproduction.
Fix the client against the mock, land the fix, and leave the scenario in
place as the regression fixture.

If the bug is "works as intended" or wontfix, still land the scenario and
note the decision in the scenario's `description` field so nobody later
thinks it's a bug waiting to be fixed.

## Safety: read-only tools only

**Scenarios are executed by a real client.** When the mock emits a tool
call, whichever assistant is connected actually runs it against its real
file system / shell. That means canonical scenarios in this repo must only
reference **read-only** tools. The pi-mono coding agent (and the assistant
app built on it) exposes these:

- `read` — read a file
- `ls` — list a directory
- `grep` — search file contents
- `find` — locate files by glob

Do **not** author canonical scenarios that reference `write`, `edit`,
`edit-diff`, `bash`, or any other mutating / arbitrary-execution tool.
Reproduce those code paths with ad-hoc scenarios outside `scenarios/` against
a client you fully control.

## Scenario hygiene

A few conventions keep the library useful as it grows:

- **One file per id.** The loader refuses duplicate ids and records a
  diagnostic. Do not cram multiple scenarios into one file.
- **Keep scenarios small.** A scenario should exercise one class of bug.
  Split compound cases into separate ids.
- **Use explicit terminal steps.** Always end with `completed`, `error`,
  `hang`, `disconnect`, or `cancelled`. Relying on the fallback
  `end_of_scenario` completion is a smell.
- **Prefer deterministic ids over generated ones.** When a scenario
  `tool_call` step sets an explicit `callId`, you get stable ids across
  runs — which makes protocol tests and continuation requests easier to
  write.
- **Canonical scenarios go at repo root `./scenarios/`.** Don't nest them
  under `src/`.

## Example: turning a hung-turn report into a scenario

Report: "After the model calls `read_file`, the client sits forever waiting
for the next token and never times out."

1. Reproduce against the real provider — confirm the model really does call
   `read_file` and then stop emitting.
2. Capture the turn. Events observed:
   ```
   response.output_item.added     (function_call, call_id=call_1)
   response.function_call_arguments.delta "{\"path\":"
   response.function_call_arguments.delta "\"README.md\"}"
   response.function_call_arguments.done
   response.output_item.done
   (silence)
   ```
3. Author `scenarios/tool-call-then-hang.yaml` (already in the canonical
   library). The `hang` terminal step is the key — it keeps the SSE
   connection open and stops emitting.
4. Pin it: `test/integration/canonical-scenarios.test.ts` asserts the
   scenario loads and its shape is stable. For hang-specific behavior
   assertions, `test/integration/responses.test.ts` uses `readUntil` to
   observe partial output before abandoning the request.
5. Fix the client's hung-turn detection / timeout. The scenario stays as
   the regression fixture.
