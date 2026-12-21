import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@omni-use/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@omni-use/mcp": fileURLToPath(new URL("./packages/mcp/src/index.ts", import.meta.url))
    }
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 15000,
    hookTimeout: 15000
  }
});
