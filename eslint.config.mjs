// @ts-check
import eslint from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: ["build/*", "coverage/*"] },
  {
    files: ["lib/**/*.ts", "tests/**/*.ts"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.eslint.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    extends: [
      eslint.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
      {
        rules: {
          "@typescript-eslint/array-type": "off",
          "@typescript-eslint/no-unused-vars": [
            "error",
            {
              argsIgnorePattern: "^_",
              caughtErrorsIgnorePattern: "^_",
              destructuredArrayIgnorePattern: "^_",
              varsIgnorePattern: "^_",
            },
          ],
          "@typescript-eslint/restrict-template-expressions": [
            "error",
            { allowNumber: true },
          ],
        },
      },
    ],
  },
  {
    // budgets for the library: the hot paths that pass them, the XML tag
    // scanners and the compiled date writer, say why where they do
    files: ["lib/**/*.ts"],
    rules: {
      complexity: ["error", 20],
      "max-depth": ["error", 4],
      "max-lines-per-function": [
        "error",
        { max: 240, skipBlankLines: true, skipComments: true },
      ],
    },
  },
);
