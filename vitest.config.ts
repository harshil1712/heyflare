import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          SESSION_SECRET: "test-session-secret-phase0",
        },
        // A second database, left unmigrated so the 0027 upgrade test can populate a 0026 schema.
        d1Databases: { DB_UPGRADE: "heyflare-upgrade-test" },
      },
    }),
  ],
  resolve: {
    alias: {
      "@shared": path.join(root, "src/shared"),
    },
  },
  test: {
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
  },
});
