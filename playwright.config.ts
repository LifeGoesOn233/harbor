import { defineConfig } from "@playwright/test";

const chromeExec = process.env.HARBOR_PW_CHROME?.trim() || undefined;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "web",
      testMatch: /(?:workbench|daemon-profiles)\.spec\.ts/,
      use: {
        browserName: "chromium",
        launchOptions: chromeExec ? { executablePath: chromeExec } : undefined,
      },
    },
    {
      name: "ime-right-edge",
      testMatch: /ime-right-edge\.spec\.ts/,
      use: {
        browserName: "chromium",
        headless: true,
        deviceScaleFactor: 1,
        launchOptions: chromeExec ? { executablePath: chromeExec } : undefined,
      },
    },
    {
      name: "remote",
      testMatch: /remote-ssh\.spec\.ts/,
      use: {
        browserName: "chromium",
        launchOptions: chromeExec ? { executablePath: chromeExec } : undefined,
      },
    },
    {
      name: "node",
      testMatch: /remote-node\.spec\.ts/,
      use: {
        browserName: "chromium",
        launchOptions: chromeExec ? { executablePath: chromeExec } : undefined,
      },
    },
    {
      name: "electron",
      testMatch: /electron\.spec\.ts/,
    },
    {
      name: "capture",
      testMatch: /capture-ui\.spec\.ts/,
      use: {
        browserName: "chromium",
        launchOptions: chromeExec ? { executablePath: chromeExec } : undefined,
      },
    },
    {
      name: "real-agents",
      testMatch: /real-agents\.spec\.ts/,
      timeout: 180_000,
      use: {
        browserName: "chromium",
        launchOptions: chromeExec ? { executablePath: chromeExec } : undefined,
      },
    },
  ],
});
