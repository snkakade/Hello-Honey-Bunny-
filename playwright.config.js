import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PLAYWRIGHT_PORT ?? 4321);
const previewUrl = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: "line",
  use: {
    baseURL: previewUrl,
    trace: "retain-on-failure"
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] }
    }
  ],
  webServer: {
    command: `VITE_GA_MEASUREMENT_ID=G-FG3ZSPHSCJ npm run preview -- --host 127.0.0.1 --port ${port}`,
    url: previewUrl,
    reuseExistingServer: true
  }
});
