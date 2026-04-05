# Agent Onboarding (mock-llm-provider)

This file is a lightweight, internal onboarding note for agents working in this repo. It is not part of the product output.

## Start Here

- Read `README.md` for the project goal, server usage, and scenario YAML reference.
- Scenario authoring safety rules live in `scenarios/README.md` — read these before adding any scenario that emits tool calls.
- Source code lives in `src/`, mirrored by tests in `test/unit` (pure logic) and `test/integration` (HTTP + SSE round-trips).
- Canonical scenarios ship in `scenarios/*.yaml` and are hot-reloaded by the dev server on change.

## Conventions

- TypeScript, CommonJS modules (see `tsconfig.json` / `package.json` `"type": "commonjs"`).
- Single-package repo; no npm workspaces.
- Formatting and linting via Biome (`biome.json`); pre-commit hook runs `lint-staged`.
- Keep edits ASCII-only unless a file already uses Unicode. Scenario YAML files may contain Unicode deliberately (e.g. `emoji-char-stream.yaml`).
- Prefer small, focused changes; match existing file layout and naming.
- Scenario ids are kebab-case (`tool-call-then-answer`), match the YAML filename, and must be unique across the library.

## Testing Requirements

- Run `npm install` to install dependencies.
- Run `npm test` (or `npx vitest run`) for all functional changes.
- Run `npm run typecheck` if you touch types, exports, or the public runtime contract.
- Run `npm run lint` to check formatting and lint rules (`npm run lint:fix` to auto-fix).
- Run `npm run check` to run lint + typecheck + test together — this is the gate for committing.
- If you cannot run tests, call it out explicitly in your response.

Targeted runs during development:
- `npx vitest run test/unit/chunker.test.ts` — single file
- `npx vitest run -t "replays a chunked text_delta"` — single test by name
- `npx vitest` (no `run`) — watch mode

## Dev Server Debugging

- `npm run dev` starts the mock on `http://127.0.0.1:4010` with `tsx watch` — source edits under `src/` trigger an automatic restart.
- Scenario YAML files hot-reload on change (see `ScenarioLoader`), so adding / editing a scenario does not require a server restart. The reload log line is `[scenarios] loaded <id> from <file>.yaml`.
- `GET /v1/scenarios` returns the full list of loaded scenarios as JSON — useful for confirming a new scenario was picked up and validated.
- `GET /health` returns a tiny JSON summary.
- The request parser requires `prompt_cache_key` on every request. Missing it returns HTTP 400 with a clear error — OpenAI SDK clients set it from the session id automatically; manual `curl` callers must include it.
- The selector regex is line-anchored (multi-line): `@mock[<id>]` must be the first non-space/tab content on some line of the latest user message. Clients that prepend session-context preambles on earlier lines still resolve correctly; mid-sentence mentions do not.
- When a request falls through to the "unknown scenario" synthetic fallback, the mock emits a valid response envelope with an assistant message explaining the problem and listing available scenario ids — look for `Unknown scenario id` or `No scenario selected` in the response text.

## Scenario Authoring Notes

- Every new scenario goes in `scenarios/` with a matching `id:` field. The filename convention is `<id>.yaml`.
- **Tool calls emitted by scenarios are executed for real by the connected client.** Only reference read-only tools (`read`, `ls`, `grep`, `find`) in canonical scenarios unless the scenario is explicitly gated on a specific client app's tool registry (document this in the `description:`). See `scenarios/README.md` for the full safety rule.
- Scenarios with long `wait` steps or long chunked deltas (>~3s cumulative) MUST be added to the skip list in `test/integration/sdk-interop.test.ts` — otherwise the canonical sweep test will blow its vitest per-test timeout. The existing skip list has the rationale comment.
- When adding a new scenario, validate it against the schema before committing:
  ```bash
  npx tsx -e 'import { readFileSync } from "node:fs"; import { parse } from "yaml"; import { validateScenario } from "./src/scenarios/schema"; console.log(validateScenario(parse(readFileSync("scenarios/<new>.yaml", "utf8"))));'
  ```
- Scenarios that span multiple turns (reasoning → tool_call → `completed`, then continuation after `function_call_output`) must keep every pending tool call id satisfied by the continuation's trailing `function_call_output` items. The mock rejects partial continuations loudly with `buildMissingToolOutputsScenario`.

## Changelog

Location: `CHANGELOG.md` (root)

### Format

Use these sections under `## [Unreleased]`:
- `### Breaking Changes` - API / scenario-schema / wire-protocol changes requiring client updates
- `### Added` - New features, new scenarios, new step types
- `### Changed` - Changes to existing functionality
- `### Fixed` - Bug fixes
- `### Removed` - Removed features

### Rules

- New entries ALWAYS go under `## [Unreleased]`
- Append to existing subsections (e.g., `### Fixed`), do not create duplicates
- NEVER modify already-released version sections (e.g., `## [0.1.1]`)
- Use inline PR links: `([#123](<pr-url>))`

### Attribution

- Internal changes: `Fixed foo bar ([#123](<pr-url>))`
- External contributions: `Added feature X ([#456](<pr-url>) by [@user](https://github.com/user))`

## Releasing

### During Development

When preparing PRs for main, open the PR first to get the PR number, then update `CHANGELOG.md` under `## [Unreleased]` with that PR number and push a follow-up commit.

### When Ready to Release

1. Checkout and update main:
   ```bash
   git checkout main && git pull
   ```
2. Verify `## [Unreleased]` in `CHANGELOG.md` includes all changes.
3. Run the release script:
   ```bash
   node scripts/release.mjs patch   # 0.1.0 -> 0.1.1
   node scripts/release.mjs minor   # 0.1.0 -> 0.2.0
   node scripts/release.mjs major   # 0.1.0 -> 1.0.0
   ```

Notes:
- Requires the `gh` CLI and an authenticated GitHub session.
- Script expects a clean working tree, bumps version in `package.json` and `package-lock.json`, updates `CHANGELOG.md`, tags `vX.Y.Z`, pushes, and creates a prerelease.
- Run `npm run check` before releasing — the script does not run tests for you.
