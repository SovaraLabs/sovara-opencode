import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Tests never read the developer's `sovara login` session or Sovara settings.
export default defineConfig({
  test: { env: { HOME: mkdtempSync(join(tmpdir(), "sovara-opencode-test-")), SOVARA_SERVER_URL: "", SOVARA_API_KEY: "" } },
});
