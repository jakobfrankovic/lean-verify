import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
  resolve: {
    alias: {
      "@lean-verify/core": path.resolve(__dirname, "packages/core/src/index.ts"),
    },
  },
});
