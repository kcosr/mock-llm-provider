import { promises as fs } from "node:fs";
import * as path from "node:path";

import chokidar, { type FSWatcher } from "chokidar";
import { parse as parseYaml } from "yaml";

import { ScenarioValidationError, validateScenario } from "./schema";
import type { Scenario } from "./types";

export interface LoaderDiagnostics {
  path: string;
  error: string;
}

export interface ScenarioLoaderOptions {
  /** Absolute path to scenarios root directory. */
  dir: string;
  /** Optional logger. Defaults to console. */
  logger?: Pick<Console, "log" | "warn" | "error">;
  /** Watch for changes and hot reload. Default false (tests use false). */
  watch?: boolean;
}

/**
 * In-memory scenario registry. Loads YAML files once on startup, optionally
 * watches for changes and refreshes affected scenarios.
 */
export class ScenarioLoader {
  private readonly scenariosById = new Map<string, Scenario>();
  private readonly scenariosByPath = new Map<string, Scenario>();
  private readonly diagnosticsByPath = new Map<string, LoaderDiagnostics>();
  private readonly logger: Pick<Console, "log" | "warn" | "error">;
  private watcher?: FSWatcher;

  constructor(private readonly options: ScenarioLoaderOptions) {
    this.logger = options.logger ?? console;
  }

  /** Load all YAML files from the scenarios directory once. */
  async load(): Promise<void> {
    this.scenariosById.clear();
    this.scenariosByPath.clear();
    this.diagnosticsByPath.clear();

    const dir = this.options.dir;
    let entries: string[] = [];
    try {
      entries = await fs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.logger.warn(`[scenarios] directory does not exist: ${dir}`);
        return;
      }
      throw err;
    }

    const files = entries
      .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
      .map((name) => path.join(dir, name));

    for (const file of files) {
      await this.loadFile(file);
    }

    this.logger.log(`[scenarios] loaded ${this.scenariosById.size} scenario(s) from ${dir}`);
  }

  /** Start watching the scenarios directory for changes. */
  async watch(): Promise<void> {
    if (this.watcher) return;
    const dir = this.options.dir;
    this.watcher = chokidar.watch(dir, {
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 20 },
    });
    this.watcher
      .on("add", (p) => {
        if (this.isScenarioFile(p)) void this.loadFile(p);
      })
      .on("change", (p) => {
        if (this.isScenarioFile(p)) void this.loadFile(p);
      })
      .on("unlink", (p) => this.removeFile(p));
  }

  async close(): Promise<void> {
    await this.watcher?.close();
    this.watcher = undefined;
  }

  get(id: string): Scenario | undefined {
    return this.scenariosById.get(id);
  }

  list(): Scenario[] {
    return Array.from(this.scenariosById.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  diagnostics(): LoaderDiagnostics[] {
    return Array.from(this.diagnosticsByPath.values());
  }

  private isScenarioFile(p: string): boolean {
    return p.endsWith(".yaml") || p.endsWith(".yml");
  }

  private async loadFile(file: string): Promise<void> {
    try {
      const content = await fs.readFile(file, "utf8");
      let raw: unknown;
      try {
        raw = parseYaml(content);
      } catch (err) {
        throw new ScenarioValidationError(`invalid YAML: ${(err as Error).message}`);
      }
      const scenario = validateScenario(raw, file);
      // Replace any prior scenario from this file.
      this.removeFile(file, { silent: true });
      // If another file already owns this id, warn and refuse the new one.
      const existing = this.scenariosById.get(scenario.id);
      if (existing && existing.sourcePath !== file) {
        this.diagnosticsByPath.set(file, {
          path: file,
          error: `duplicate scenario id "${scenario.id}" already registered from ${existing.sourcePath}`,
        });
        this.logger.warn(
          `[scenarios] ${file}: duplicate id "${scenario.id}" (already from ${existing.sourcePath})`,
        );
        return;
      }
      this.scenariosById.set(scenario.id, scenario);
      this.scenariosByPath.set(file, scenario);
      this.diagnosticsByPath.delete(file);
      this.logger.log(`[scenarios] loaded ${scenario.id} from ${path.basename(file)}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.diagnosticsByPath.set(file, { path: file, error: message });
      this.logger.error(`[scenarios] failed to load ${file}: ${message}`);
    }
  }

  private removeFile(file: string, opts: { silent?: boolean } = {}): void {
    const existing = this.scenariosByPath.get(file);
    if (existing) {
      this.scenariosById.delete(existing.id);
      this.scenariosByPath.delete(file);
      if (!opts.silent) {
        this.logger.log(`[scenarios] removed ${existing.id} (${path.basename(file)})`);
      }
    }
    this.diagnosticsByPath.delete(file);
  }
}
