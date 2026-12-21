// Focused on bugs that crash Homey apps (floating promises, misused async callbacks), not on style.
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [".homeybuild/**", ".test-build/**", "node_modules/**", "**/*.js", "**/*.mjs"],
  },
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.json", "./tsconfig.test.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      // Homey awaits async lifecycle overrides (onDeleted, onSettings, ...) even though the types say void.
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { inheritedMethods: false } }],
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-explicit-any": "error",
      // Warnings while existing apps still have `any` (mostly `homey: any` in api.ts); raise to error once clean.
      "@typescript-eslint/no-unsafe-assignment": "warn",
      "@typescript-eslint/no-unsafe-member-access": "warn",
      "@typescript-eslint/no-unsafe-call": "warn",
      "@typescript-eslint/no-unsafe-argument": "warn",
      "@typescript-eslint/no-unsafe-return": "warn",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/require-await": "off",
      // `.catch(this.error)` is the Homey idiom; the SDK binds log/error.
      "@typescript-eslint/unbound-method": "off",
      "no-console": "error",
    },
  },
  {
    // Developer probes run from a terminal.
    files: ["scripts/**/*.ts", "simulator/**/*.ts"],
    rules: { "no-console": "off" },
  },
  {
    files: ["tests/**/*.ts", "test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
    },
  },
);
