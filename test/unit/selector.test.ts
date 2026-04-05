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

  it("returns null for selectors not at the start of the message", () => {
    expect(parseScenarioSelector("hello @mock[foo] there")).toBeNull();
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
