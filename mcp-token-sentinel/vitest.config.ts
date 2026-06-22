import { defineConfig } from "vitest/config";

export default defineConfig({
  // Pin an inline (empty) PostCSS config so Vite does not walk up the directory
  // tree and load the parent project's postcss.config.mjs.
  css: {
    postcss: {},
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    reporters: "default",
  },
});
