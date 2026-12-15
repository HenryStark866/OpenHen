import { defineConfig } from "vitest/config";

// Las pruebas viven en test/ y no entran al build: tsconfig.json solo compila src/.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    restoreMocks: true,
    unstubEnvs: true,
  },
});
