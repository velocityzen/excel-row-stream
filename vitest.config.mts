import { defineConfig } from "vitest/config";

// a property's time limit: Hegel runs every case of it inside one test
const PROPERTY_TIMEOUTS: Record<string, number> = {
  nightly: 1_800_000,
  fuzz: 14_400_000,
};

export default defineConfig({
  test: {
    coverage: {
      include: ["lib/**/*.ts"],
      thresholds: {
        statements: 95,
        branches: 90,
        functions: 95,
        lines: 95,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "properties",
          include: ["tests/properties/**/*.test.ts"],
          setupFiles: ["tests/properties/setup.ts"],
          // and a hang costs one deadline per shrink attempt
          testTimeout:
            PROPERTY_TIMEOUTS[process.env.PROPERTY_TESTS ?? ""] ?? 120_000,
        },
      },
    ],
  },
});
