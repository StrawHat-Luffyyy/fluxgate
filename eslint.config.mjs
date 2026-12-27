import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Only rules that find bugs, so that a failure is worth stopping for. The dashboard has its
// own configuration in frontend/.
export default defineConfig({
  files: ["{src,tests,scripts}/**/*.ts"],
  linterOptions: { reportUnusedDisableDirectives: "off" },
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { project: "./tsconfig.check.json", tsconfigRootDir: import.meta.dirname },
  },
  plugins: { "@typescript-eslint": tseslint.plugin },
  rules: {
    // Nothing handles the rejection of a promise that nobody waits for, which ends the process.
    "@typescript-eslint/no-floating-promises": "error",
    // Such as an async function where a condition is expected. Async event handlers are allowed.
    "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { arguments: false } }],
    "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
  },
});
