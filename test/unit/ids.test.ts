import { describe, expect, it } from "vitest";

import { itemIdFromCallId } from "../../src/protocol/ids";

describe("itemIdFromCallId", () => {
  it("strips an exact `call_` prefix and keeps the remainder", () => {
    expect(itemIdFromCallId("call_abc")).toBe("fc_abc");
  });

  it("passes through callIds that don't begin with `call_`", () => {
    // Regression: an earlier regex stripped `^call_?`, which over-matched and
    // turned `callback_1` into `back_1`.
    expect(itemIdFromCallId("callback_1")).toBe("fc_callback_1");
    expect(itemIdFromCallId("xyz")).toBe("fc_xyz");
  });

  it("handles ids that start with `call` but no underscore", () => {
    expect(itemIdFromCallId("call1")).toBe("fc_call1");
  });
});
