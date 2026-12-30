import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

JSON.parse(readFileSync("package.json", "utf8"));
JSON.parse(readFileSync("config.schema.json", "utf8"));

if (!existsSync("dist/index.js") || !existsSync("dist/index.d.ts")) {
  throw new Error("Missing compiled dist/index.js or dist/index.d.ts");
}

const packInfo = JSON.parse(
  execFileSync("pnpm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  }),
);
const packEntry = Array.isArray(packInfo) ? packInfo[0] : packInfo;
const files = new Set(packEntry.files.map((f) => f.path));

const requiredFiles = [
  "dist/index.js",
  "dist/commandQueue.js",
  "dist/intentRunner.js",
  "dist/subaruClient.js",
  "dist/subarulink/index.js",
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
