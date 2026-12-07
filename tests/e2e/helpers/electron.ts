import { _electron as electron } from "@playwright/test";
import { createRequire } from "node:module";
import path from "node:path";
import { repoRoot } from "./harborEnv";

export function launchTestElectron(port: number, userDataDir: string) {
  const require = createRequire(path.join(repoRoot, "apps", "desktop", "package.json"));
  const env = { ...process.env };
  delete env.HARBOR_DEV_URL;
  const args = [path.join(repoRoot, "apps", "desktop", "electron", "main.mjs"), "--no-sandbox"];
  if (process.platform === "linux" && env.HARBOR_E2E_NATIVE_DESKTOP !== "1") {
    // Chromium still paints the BrowserWindow. Never fall back to the user's X/Wayland display.
    args.push("--ozone-platform=headless");
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    env.DBUS_SESSION_BUS_ADDRESS = "disabled:";
  }
  return electron.launch({
    executablePath: require("electron") as string,
    args,
    env: {
      ...env,
      HARBOR_HOST: "127.0.0.1",
      HARBOR_PORT: String(port),
      HARBOR_USER_DATA_DIR: userDataDir,
      HARBOR_ALLOW_MULTI_INSTANCE: "1",
    },
  });
}
