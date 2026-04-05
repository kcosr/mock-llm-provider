import { describe, expect, it } from "vitest";

import { parseScenarioSelector } from "../../src/protocol/selector";

describe("parseScenarioSelector", () => {
  it("returns null for an empty or missing message", () => {
    expect(parseScenarioSelector("")).toBeNull();
    expect(parseScenarioSelector(null)).toBeNull();
    expect(parseScenarioSelector(undefined)).toBeNull();
  });

  it("parses a simple selector and remainder", () => {
    expect(parseScenarioSelector("@mock[streamed-success] hello")).toEqual({
      id: "streamed-success",
      remainder: "hello",
    });
  });

  it("tolerates leading whitespace and trailing spaces before the remainder", () => {
    expect(parseScenarioSelector("   @mock[foo]   bar baz")).toEqual({
      id: "foo",
      remainder: "bar baz",
    });
  });

  it("returns null for selectors not at the start of a line", () => {
    // Mid-sentence mention must not trigger. Single-line input with text
    // before the selector still fails.
    expect(parseScenarioSelector("hello @mock[foo] there")).toBeNull();
  });

  it("resolves a selector that sits on a line after a context preamble", () => {
    // Mobile clients (and anyone else) can prepend a session-context
    // block ahead of the user's message. The selector is anchored to
    // the start of *any* line, so a preamble followed by `@mock[...]`
    // on its own line still resolves. This is the real-world case
    // that motivated the multi-line anchor.
    const message = '<context type="list" id="today">…</context>\n@mock[streamed-success] hi';
    expect(parseScenarioSelector(message)).toEqual({
      id: "streamed-success",
      remainder: "hi",
    });
  });

  it("tolerates leading spaces / tabs on the selector's line", () => {
    expect(parseScenarioSelector("prelude\n  \t@mock[foo] bar")).toEqual({
      id: "foo",
      remainder: "bar",
    });
  });

  it("returns null when the selector is mid-line on a later line", () => {
    // Multi-line anchoring must NOT degrade into "anywhere". A line
    // that mentions `@mock[...]` mid-sentence (e.g. quoting docs or
    // explaining usage) must still be rejected.
    expect(parseScenarioSelector("first line\nhello @mock[foo] world")).toBeNull();
  });

  it("picks the first line-anchored selector when several appear", () => {
    // If two valid selectors sit on different lines, the first one
    // wins — matches how real users think about the prefix.
    expect(parseScenarioSelector("@mock[foo] a\n@mock[bar] b")).toEqual({
      id: "foo",
      remainder: "a\n@mock[bar] b",
    });
  });

  it("allows dashes, underscores, dots and slashes in ids", () => {
    expect(parseScenarioSelector("@mock[tool.call-interrupt_v2/beta]")?.id).toBe(
      "tool.call-interrupt_v2/beta",
    );
  });

  it("returns an empty remainder when the selector is the only content", () => {
    expect(parseScenarioSelector("@mock[foo]")).toEqual({ id: "foo", remainder: "" });
  });
});
