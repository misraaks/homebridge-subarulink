import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { asRecord, isRecord } from "../src/subarulink/index.ts";

JSON.parse(readFileSync("package.json", "utf8"));
JSON.parse(readFileSync("config.schema.json", "utf8"));

if (!existsSync("dist/index.js") || !existsSync("dist/index.d.ts")) {
  throw new Error("Missing compiled dist/index.js or dist/index.d.ts");
}

const packRaw: unknown = JSON.parse(
  execFileSync("pnpm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  }),
);
const packEntry = asRecord(Array.isArray(packRaw) ? packRaw[0] : packRaw);
const packFiles = Array.isArray(packEntry.files) ? packEntry.files : [];
const files = new Set(
  packFiles.flatMap((entry) =>
    isRecord(entry) && typeof entry.path === "string" ? [entry.path] : [],
  ),
);

const requiredFiles = [
  "dist/index.js",
  "dist/commandQueue.js",
  "dist/intentRunner.js",
  "dist/subaruClient.js",
  "dist/subarulink/index.js",
  "scripts/interactive-auth.mjs",
  "config.schema.json",
  "NOTICE",
];

for (const req of requiredFiles) {
  if (!files.has(req)) {
    throw new Error(`Missing required file in npm tarball: ${req}`);
  }
}

for (const f of files) {
  if (f.endsWith(".map") || f.endsWith(".py") || f.endsWith(".pyc") || f.startsWith(".")) {
    throw new Error(`Unexpected artifact in npm tarball: ${f}`);
  }
}

console.log(`Verified ${files.size} files in npm tarball.`);
