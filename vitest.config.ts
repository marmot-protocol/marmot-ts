import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Exercise public entrypoints from source even before the first package build.
  resolve: {
    alias: Object.fromEntries(
      ["client", "core", "databases/sqlite"].map((entry) => [
        "@internet-privacy/marmot-ts/" + entry,
        fileURLToPath(new URL("./src/" + entry + "/index.ts", import.meta.url)),
      ]),
    ),
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
