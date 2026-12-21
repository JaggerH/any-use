import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@omni-use/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@omni-use/mcp": fileURLToPath(new URL("./packages/mcp/src/index.ts", import.meta.url)),
      "@omni-use/driver-browser": fileURLToPath(new URL("./packages/driver-browser/src/index.ts", import.meta.url)),
      "@omni-use/driver-desktop": fileURLToPath(new URL("./packages/driver-desktop/src/index.ts", import.meta.url)),
      "@omni-use/driver-android": fileURLToPath(new URL("./packages/driver-android/src/index.ts", import.meta.url)),
      "@omni-use/driver-ios": fileURLToPath(new URL("./packages/driver-ios/src/index.ts", import.meta.url)),
      "@omni-use/relay": fileURLToPath(new URL("./packages/relay/src/index.ts", import.meta.url))
    }
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 15000,
    hookTimeout: 15000
  }
});
