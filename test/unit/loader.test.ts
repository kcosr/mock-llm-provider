import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ScenarioLoader } from "../../src/scenarios/loader";

const silentLogger = {
  log: () => {},
  warn: () => {},
  error: () => {},
};

describe("ScenarioLoader", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-llm-loader-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("loads valid YAML scenarios from a directory", async () => {
    fs.writeFileSync(path.join(dir, "alpha.yaml"), "id: alpha\nsteps:\n  - type: completed\n");
    fs.writeFileSync(path.join(dir, "beta.yml"), "id: beta\nsteps:\n  - type: completed\n");
    const loader = new ScenarioLoader({ dir, logger: silentLogger });
    await loader.load();
    expect(loader.list().map((s) => s.id)).toEqual(["alpha", "beta"]);
    expect(loader.get("alpha")).toBeDefined();
  });

  it("skips non-YAML files", async () => {
    fs.writeFileSync(path.join(dir, "README.md"), "# hi");
    fs.writeFileSync(path.join(dir, "alpha.yaml"), "id: alpha\nsteps:\n  - type: completed\n");
    const loader = new ScenarioLoader({ dir, logger: silentLogger });
    await loader.load();
    expect(loader.list().map((s) => s.id)).toEqual(["alpha"]);
  });

  it("records a diagnostic for invalid YAML rather than throwing", async () => {
    fs.writeFileSync(path.join(dir, "bad.yaml"), "id: bad\nsteps: not-an-array\n");
    fs.writeFileSync(path.join(dir, "good.yaml"), "id: good\nsteps:\n  - type: completed\n");
    const loader = new ScenarioLoader({ dir, logger: silentLogger });
    await loader.load();
    expect(loader.get("good")).toBeDefined();
    expect(loader.get("bad")).toBeUndefined();
    const diags = loader.diagnostics();
    expect(diags).toHaveLength(1);
    expect(diags[0].path).toContain("bad.yaml");
  });

  it("does not blow up if the scenarios directory is missing", async () => {
    const loader = new ScenarioLoader({
      dir: path.join(dir, "nope"),
      logger: silentLogger,
    });
    await loader.load();
    expect(loader.list()).toEqual([]);
  });

  it("warns on duplicate scenario ids across files", async () => {
    fs.writeFileSync(path.join(dir, "a.yaml"), "id: dup\nsteps:\n  - type: completed\n");
    fs.writeFileSync(path.join(dir, "b.yaml"), "id: dup\nsteps:\n  - type: completed\n");
    const loader = new ScenarioLoader({ dir, logger: silentLogger });
    await loader.load();
    // Only one survives (the first loaded), and a diagnostic is recorded.
    expect(loader.get("dup")).toBeDefined();
    expect(loader.diagnostics().length).toBeGreaterThan(0);
  });
});
