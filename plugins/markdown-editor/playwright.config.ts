import { defineConfig } from "@playwright/test"
import { join } from "node:path"
import { homedir } from "node:os"
import { existsSync } from "node:fs"

const chromiumPath = join(
  homedir(),
  "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64",
  "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
)

// Run the harness separately (inside bb: `bb dev-servers start --name "md-editor harness"
// --command 'npx vite dev/ --port {port} --strictPort --host 127.0.0.1'`) and point
// MD_EDITOR_HARNESS_URL at it. Without the variable, Playwright starts vite itself.
const external = process.env.MD_EDITOR_HARNESS_URL

export default defineConfig({
  testDir: "./e2e",
  testIgnore: ["**/experiments/**"],
  use: {
    baseURL: external ?? "http://127.0.0.1:5199",
    ...(existsSync(chromiumPath) ? { launchOptions: { executablePath: chromiumPath } } : {}),
  },
  ...(external
    ? {}
    : {
        webServer: {
          command: "npx vite dev/ --port 5199 --strictPort --host 127.0.0.1",
          port: 5199,
          reuseExistingServer: !process.env.CI,
        },
      }),
})
