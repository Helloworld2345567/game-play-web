import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  workers: 1,
  // WebGL clock-driven tests can take over 30s with software rendering.
  timeout: 90_000,
  use: {
    ...base.use,
    baseURL: process.env.ROOM_TEST_URL ?? "http://127.0.0.1:18081",
    launchOptions: { executablePath: process.env.CHROME_BIN },
  },
  webServer: process.env.ROOM_TEST_URL ? undefined : {
    command: "node scripts/standalone-test-server.mjs",
    url: "http://127.0.0.1:18081/healthz",
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
    timeout: 180_000,
  },
});
