import { defineConfig } from "@playwright/test"
import { join } from "node:path"
import { homedir } from "node:os"

const chromiumPath = join(
  homedir(),
  "Library/Caches/ms-playwright/chromium-1223/chrome-mac-arm64",
  "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
)

export default defineConfig({
  testDir: ".",
  use: {
    baseURL: "http://localhost:5199",
    launchOptions: { executablePath: chromiumPath },
  },
  webServer: {
    command: "bunx vite dev/ --port 5199",
    port: 5199,
    reuseExistingServer: true,
    cwd: join(import.meta.dirname, "../.."),
  },
})
