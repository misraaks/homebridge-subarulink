import cloudflareLint from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

const sharedIgnorePatterns = ["**/node_modules/**", "dist/**", "coverage/**", ".agents/**"];

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  pack: {
    entry: ["src/**/*.ts"],
    unbundle: true,
    format: "esm",
    fixedExtension: false,
    platform: "node",
    target: "node22",
    deps: {
      neverBundle: ["homebridge"],
      onlyBundle: false,
    },
    clean: true,
    dts: true,
    sourcemap: false,
    shims: false,
  },
  lint: {
    extends: [cloudflareLint],
    env: cloudflareLint.env,
    plugins: ["node"],
    ignorePatterns: [...cloudflareLint.ignorePatterns, ...sharedIgnorePatterns],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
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
        files: ["scripts/**/*.{mjs,ts}"],
        rules: {
          "no-console": "off",
        },
      },
      {
        files: ["scripts/**/*.mjs"],
        rules: {
          "typescript/use-unknown-in-catch-callback-variable": "off",
        },
      },
      {
        files: ["tests/**/*.ts"],
        rules: {
          "import/no-dynamic-require": "off",
          "node/no-process-env": "off",
        },
      },
    ],
  },
  fmt: {
    ignorePatterns: [...sharedIgnorePatterns, "**/*.md", "pnpm-lock.yaml"],
    sortImports: true,
    sortPackageJson: true,
  },
  run: {
    tasks: {
      check: { command: "vp check --deny-warnings" },
      knip: { command: "knip" },
      build: { command: "vp pack" },
      "verify:pack": {
        command: "vpx scripts/verify-pack.ts",
        dependsOn: ["build"],
      },
      test: {
        command: "vp test",
        dependsOn: ["build"],
      },
      validate: {
        command: 'node -e ""',
        dependsOn: ["check", "knip", "build", "verify:pack", "test"],
        cache: false,
      },
    },
  },
  test: {
    pool: "threads",
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
