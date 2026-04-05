import { describe, expect, it } from "vitest";

import type { ToolDefinition } from "../../src/protocol/request";
import { ToolRegistry, ToolValidationError } from "../../src/runtime/tools";

function registryOf(...tools: ToolDefinition[]): ToolRegistry {
  return new ToolRegistry(new Map(tools.map((t) => [t.name, t])));
}

const readTool: ToolDefinition = {
  name: "read",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
};

describe("ToolRegistry", () => {
  it("validates args that match the schema", () => {
    const reg = registryOf(readTool);
    expect(() => reg.validateArgs("read", { path: "README.md" })).not.toThrow();
  });

  it("rejects args that are missing required fields", () => {
    const reg = registryOf(readTool);
    expect(() => reg.validateArgs("read", {})).toThrow(ToolValidationError);
  });

  it("rejects args with the wrong type", () => {
    const reg = registryOf(readTool);
    expect(() => reg.validateArgs("read", { path: 42 })).toThrow(/schema validation/);
  });

  it("rejects calls to tools not present in the request", () => {
    const reg = registryOf(readTool);
    expect(() => reg.validateArgs("unknown_tool", {})).toThrow(
      /is not present in the request tools registry/,
    );
  });
});
