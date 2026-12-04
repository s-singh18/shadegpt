// End-to-end on mocks: the production build of the app (dev wallet + dev enclave allowed) and
// the agent (mock LLM, market and signals, fast ticks), each logging to a file the privacy test
// searches for canaries. Run `pnpm test:e2e` (builds first).
import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

export const E2E_DIR = path.join(os.tmpdir(), "shade-e2e");
const PORT = 3310;
const TOKEN = "e2e-internal-token-e2e-internal-token";

export default defineConfig({
  testDir: "e2e",
  timeout: 120_000,
  workers: 1,
  fullyParallel: false,
  reporter: [["list"]],
  use: { headless: true, baseURL: `http://localhost:${PORT}`, trace: "retain-on-failure" },
  webServer: [
    {
      command: `rm -rf ${E2E_DIR} && mkdir -p ${E2E_DIR} && exec node .next/standalone/app/server.js >> ${E2E_DIR}/app.log 2>&1`,
      port: PORT,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PORT: String(PORT),
        HOSTNAME: "localhost",
        DB_PATH: `${E2E_DIR}/shade.sqlite`,
        INTERNAL_TOKEN: TOKEN,
        SESSION_SECRET: "e2e-session-secret-e2e-session-secret",
        INSECURE_COOKIES: "1",
        ACCOUNT_KEY_CHECK: "off",
        ALLOW_DEV: "1",
      },
    },
    {
      command: `sleep 2 && exec ../agent/node_modules/.bin/tsx ../agent/src/main.ts >> ${E2E_DIR}/agent.log 2>&1`,
      url: "http://localhost:3311/healthz",
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        NODE_ENV: "development",
        APP_INTERNAL_URL: `http://localhost:${PORT}`,
        INTERNAL_TOKEN: TOKEN,
        AGENT_PORT: "3311",
        AGENT_DATA_DIR: `${E2E_DIR}/agent`,
        TICK_SECONDS: "2",
        TICK_JITTER_SECONDS: "0",
        EVAL_INTERVAL_OVERRIDE_SEC: "1",
        MOCK_LLM: "swap",
      },
    },
  ],
});
