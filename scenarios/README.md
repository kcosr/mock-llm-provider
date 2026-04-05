# Canonical scenario library

YAML files in this directory are loaded by the mock backend at startup and
hot-reloaded on change. Each file is one scenario; the filename is arbitrary
but convention is `<scenario-id>.yaml` matching the `id:` field inside.

## Safety: scenarios must only reference read-only tools

**Tool calls emitted by scenarios are executed for real by the connected
client.** When the mock emits `tool_call: { name: "bash", args: { command:
"rm -rf /" } }`, the assistant on the other end will actually run it. This
repo's scenarios are shipped to developers running them against live apps
with real file systems and real shells, so the only safe default is:

> **Scenarios in this library must only use read-only tools.**

The pi-mono coding agent (and the assistant app built on it) exposes these
read-only tools, which are the only names scenarios should reference:

| Tool   | Purpose                          | Required args       |
| ------ | -------------------------------- | ------------------- |
| `read` | Read a file's contents           | `path`              |
| `ls`   | List a directory                 | (none; `path?`)     |
| `grep` | Search files for a pattern       | `pattern`           |
| `find` | Locate files by glob             | `pattern`           |

Do **not** author canonical scenarios that reference `write`, `edit`,
`edit-diff`, `bash`, or any other mutating / arbitrary-execution tool. If
you need to test those paths, do it in a throwaway fork or ad-hoc scenario
file outside this directory with a client you control — never ship it in
the canonical library.

## Selecting a scenario from a chat message

Prefix the user message with `@mock[<id>]`:

```
@mock[streamed-success] hi there
@mock[grep-then-answer] find TODOs
```

The backend parses the selector off the latest user `input_text`, looks up
the scenario, and replays it.

## Adding a new scenario

1. Create a YAML file with a unique `id:` and a `steps:` array.
2. Reload (hot reload is on by default, or send `SIGHUP` / restart).
3. Drive it from a test or a real client with `@mock[<id>]`.

See the top-level [`docs/workflow.md`](../docs/workflow.md) for the full
bug → scenario → regression loop.
