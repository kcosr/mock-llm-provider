import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";

import type { ToolDefinition } from "../protocol/request";

export class ToolValidationError extends Error {
  constructor(
    message: string,
    public readonly tool: string,
    public readonly errors?: ErrorObject[] | null,
  ) {
    super(message);
    this.name = "ToolValidationError";
  }
}

/**
 * Per-request tool registry.
 *
 * Holds the tool definitions sent by the client in the Responses request, and
 * validates scripted `tool_call` step arguments against their declared JSON
 * Schema before the executor emits a wire-level function call.
 */
export class ToolRegistry {
  private readonly ajv: Ajv;
  private readonly validators = new Map<string, ValidateFunction>();

  constructor(private readonly tools: Map<string, ToolDefinition>) {
    this.ajv = new Ajv({ strict: false, allErrors: true, useDefaults: false });
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  listNames(): string[] {
    return Array.from(this.tools.keys());
  }

  /**
   * Validate arguments against a registered tool schema.
   * Throws {@link ToolValidationError} if the tool is unknown or the
   * arguments do not satisfy the schema.
   */
  validateArgs(name: string, args: unknown): void {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolValidationError(
        `tool "${name}" is not present in the request tools registry`,
        name,
      );
    }
    let validator = this.validators.get(name);
    if (!validator) {
      try {
        validator = this.ajv.compile(tool.parameters as object);
      } catch (err) {
        throw new ToolValidationError(
          `tool "${name}" has an invalid parameters schema: ${(err as Error).message}`,
          name,
        );
      }
      this.validators.set(name, validator);
    }
    const ok = validator(args);
    if (!ok) {
      const detail = this.ajv.errorsText(validator.errors, { separator: "; " });
      throw new ToolValidationError(
        `tool "${name}" args failed schema validation: ${detail}`,
        name,
        validator.errors,
      );
    }
  }
}
