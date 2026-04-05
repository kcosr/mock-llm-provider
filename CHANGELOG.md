# Changelog

## [Unreleased]

### Breaking Changes

### Added

### Changed

### Fixed

### Removed

## [0.1.1] - 2026-04-05

### Breaking Changes

### Added

- Added `chunkBy` shorthand on `text_delta` and `reasoning_delta` steps for visibly paced streaming: `chunkBy: word` splits on whitespace runs, `chunkBy: char` splits into grapheme clusters, and `intervalMs` controls the gap between emitted chunks. See `src/runtime/chunker.ts` and the README section "`chunkBy` shorthand for paced text" ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added `chunker.ts` runtime module with `chunkText(text, strategy)` — word chunking keeps leading whitespace attached to the following word (mirrors real LLM token shape), char chunking segments by user-perceived character via `Intl.Segmenter({ granularity: "grapheme" })` so composite glyphs (ZWJ emoji, regional-indicator flags, skin-tone modifiers, keycap sequences, combining marks) arrive on the wire as single `response.output_text.delta` events ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added canonical scenario `paced-stream.yaml` — long visibly-streamed response with word-by-word pacing, reasoning block, paragraph waits. Intended for UI smoke tests and demo screenshots ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added canonical scenario `paced-tool-then-answer.yaml` — reasoning + chunked low-level tool call + post-tool reasoning + streamed answer, all word-paced. Exercises `tool_call_start` / `tool_call_delta` / `tool_call_end` with visible pacing ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added canonical scenario `emoji-char-stream.yaml` — regression demo for grapheme-cluster chunking. Labelled cases for astral emoji, precomposed/decomposed combining marks, regional-indicator flags, skin-tone modifiers, ZWJ family sequences, keycap sequences, and inline prose with embedded ZWJ clusters ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added canonical scenario `interleaved-reasoning-tools.yaml` — reproduction fixture for client bugs around reasoning blocks surrounding multiple tool calls. Two reasoning phases, two tool calls per phase, then a final streamed answer; each phase ends on `response.completed` so the client must drive continuations with matching `function_call_output` items ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added canonical scenario `attachment-and-questions.yaml` — demonstrates two assistant-app plugin tools (`attachment_send` shipping a small base64 markdown file, then `questions_ask` presenting a short text + select + textarea questionnaire) across three HTTP turns. Requires the assistant-app tool registry on the client side ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added unit tests for the chunker including ZWJ family, regional-indicator flag, skin-tone modifier, keycap, and decomposed combining-mark cases (`test/unit/chunker.test.ts`) ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added integration test for mid-chunk client disconnect followed by tool-result resume (`test/integration/responses.test.ts`): asserts `nextStepIndex` stays on the interrupted chunked `text_delta` and the resume stream replays the full text ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added unit tests for the multi-line selector anchor (`test/unit/selector.test.ts`): selector on a line after a context preamble resolves; mid-sentence mentions on any line still reject; leading spaces/tabs on the selector's line tolerated; first line-anchored selector wins when several are present ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added `test/fixtures/scenarios.ts` shared inline YAML fixtures for integration tests ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added `test/integration/chunked-streaming.test.ts` and `test/integration/coverage.test.ts` covering `chunkBy` SSE wire output and broader scenario-library sweeps ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added `AGENTS.md` for agent onboarding (repo conventions, testing, dev server debugging, scenario authoring, changelog and release process) ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Added `scripts/release.mjs` release script mirroring the codapter workflow — version bump in `package.json`/`package-lock.json`, CHANGELOG promotion from `[Unreleased]` to dated version, tag, push, and GitHub prerelease creation via `gh` ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).

### Changed

- Changed `chunkBy: char` semantics from "one chunk per Unicode code point" (the original `Array.from` implementation) to "one chunk per grapheme cluster" via `Intl.Segmenter`. Composite glyphs — ZWJ emoji like 👨‍👩‍👧, regional-indicator flags like 🇺🇸, skin-tone modifiers like 👋🏽, keycap sequences like 1️⃣, and combining-mark sequences like `e` + U+0301 — now stay together as a single SSE delta, so a client that re-renders on every delta never sees half-formed intermediate glyphs ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Changed the scenario selector regex from `/^\s*@mock[...]/` to `/^[ \t]*@mock[...]/m` so the selector can sit on any line (not just the start of the message). Clients that prepend session-context preambles — e.g. a mobile app injecting a `<context type="list" ...>` block ahead of the user's text — now resolve scenarios correctly. Mid-sentence mentions of `@mock[...]` on any line still reject ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Updated the README description of `chunkBy: char` to reflect grapheme-cluster semantics and call out the specific composite glyph cases that now stay intact ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).

### Fixed

- Fixed mid-step abort in `ScenarioExecutor.run()` silently skipping interrupted chunked `text_delta` / `reasoning_delta` steps on resume. The run loop used to advance `state.nextStepIndex` unconditionally after every step that returned null (continue), but the chunk loop's early-return on `abortSignal.aborted` also returns null — so a client disconnecting mid-chunk would cause `nextStepIndex` to jump past the interrupted delta, and a later tool-result continuation would replay the scenario from the step *after* the delta, silently losing the trailing chunks. The fix checks `abortSignal.aborted` after every step and leaves `nextStepIndex` in place when a non-terminal step was interrupted, so resume replays the whole step fresh in its own self-contained SSE envelope. A regression test at `test/integration/responses.test.ts` pins this behavior end-to-end ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).
- Removed a stale `biome-ignore lint/suspicious/noAssignInExpressions` suppression in `chunker.ts` — biome's current rule already exempts the `(match = re.exec(text)) !== null` idiom, so the suppression was flagged as "has no effect" on every lint run ([#1](https://github.com/kcosr/mock-llm-provider/pull/1)).

### Removed
