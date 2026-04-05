import express from "express";

import { ScenarioStateStore } from "../runtime/state";
import type { ScenarioLoader } from "../scenarios/loader";
import { createResponsesHandler } from "./responses";

export interface AppOptions {
  loader: ScenarioLoader;
  store?: ScenarioStateStore;
  logger?: Pick<Console, "log" | "warn" | "error">;
}

export function createApp(options: AppOptions): express.Express {
  const { loader } = options;
  const store = options.store ?? new ScenarioStateStore();
  const logger = options.logger ?? console;

  const app = express();

  app.use(express.json({ limit: "4mb" }));

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      scenarios: loader.list().map((s) => s.id),
      diagnostics: loader.diagnostics(),
    });
  });

  app.get("/v1/scenarios", (_req, res) => {
    res.json({
      scenarios: loader.list().map((s) => ({
        id: s.id,
        description: s.description,
        stepCount: s.steps.length,
      })),
      diagnostics: loader.diagnostics(),
    });
  });

  app.post("/v1/responses", createResponsesHandler({ loader, store, logger }));

  return app;
}
