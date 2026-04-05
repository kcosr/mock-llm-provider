import { createServer } from "node:http";
import * as path from "node:path";

import { ScenarioLoader } from "../scenarios/loader";
import { createApp } from "./app";

async function main(): Promise<void> {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || "4010");
  const scenariosDir = path.resolve(
    process.env.SCENARIOS_DIR || path.join(process.cwd(), "scenarios"),
  );
  const watch = process.env.SCENARIOS_WATCH !== "0";

  const loader = new ScenarioLoader({ dir: scenariosDir, watch });
  await loader.load();
  if (watch) {
    await loader.watch();
  }

  const app = createApp({ loader });
  const server = createServer(app);

  server.listen(port, host, () => {
    console.log(`mock-llm-provider listening on http://${host}:${port}`);
    console.log(`  scenarios dir: ${scenariosDir}`);
    console.log(
      `  scenarios: ${
        loader
          .list()
          .map((s) => s.id)
          .join(", ") || "(none)"
      }`,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`\n[${signal}] shutting down`);
    await loader.close();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("fatal: failed to start mock-llm-provider", err);
  process.exit(1);
});
