import cloudflareLint from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflareLint],
  env: cloudflareLint.env,
  ignorePatterns: [...cloudflareLint.ignorePatterns, "dist/**", ".agents/**"],
  plugins: ["node"],
  options: {
    denyWarnings: true,
    reportUnusedDisableDirectives: "error",
    typeAware: true,
  },
  rules: {
    "import/no-dynamic-require": ["error", { esmodule: true }],
    "node/no-process-env": "error",
  },
  overrides: [
    {
      files: ["src/**/*.ts"],
      rules: {
        "typescript/no-require-imports": "error",
      },
    },
    {
      files: ["src/subarulink/controller.ts"],
      rules: {
        "import/no-namespace": "off",
      },
    },
    {
      files: ["scripts/**/*.mjs"],
      rules: {
        "no-console": "off",
        "typescript/use-unknown-in-catch-callback-variable": "off",
      },
    },
    {
      files: ["scripts/smoke-test.mjs", "scripts/test-2fa-live.mjs"],
      rules: {
        "import/no-dynamic-require": "off",
        "node/no-process-env": "off",
      },
    },
  ],
});
