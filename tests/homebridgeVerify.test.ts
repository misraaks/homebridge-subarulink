import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { asRecord } from "../src/subarulink";
import { parseJsonObject } from "./helpers";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

interface HomebridgeRunResult {
  started: boolean;
  code: number | null;
  shutdownMs: number;
  homeWrites: Array<string>;
  pluginLoaded: boolean;
  out: string;
}

interface HomebridgePlatformConfig {
  platform: string;
  name?: string;
  username?: string;
  password?: string;
  pin?: string;
  country?: string;
}

describe("Offline Homebridge Certified Plugin self-check", () => {
  it("satisfies package.json, config.schema.json, and zero .env published-file invariants", () => {
    const pkg = parseJsonObject(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    const schema = parseJsonObject(
      fs.readFileSync(path.join(PLUGIN_ROOT, "config.schema.json"), "utf8"),
    );

    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
    expect(typeof pkg.homepage === "string" && pkg.homepage.startsWith("https://")).toBe(true);
    const bugs = asRecord(pkg.bugs);
    expect(typeof bugs.url === "string" && bugs.url.startsWith("https://github.com/")).toBe(true);
    expect(pkg.keywords).toContain("homebridge-plugin");
    expect(pkg.keywords).toContain("supports-hap");

    const scripts = asRecord(pkg.scripts);
    for (const forbidden of ["preinstall", "install", "postinstall"]) {
      expect(scripts[forbidden]).toBeUndefined();
    }
    expect(scripts.prepack).toBe("vp run build");

    expect(schema.pluginAlias).toBe("SubaruLink");
    expect(schema.pluginType).toBe("platform");
    const props = asRecord(asRecord(schema.schema).properties);
    expect(asRecord(asRecord(props.pin)["x-schema-form"]).type).toBe("password");
    expect(asRecord(props.useStatelessButtons).default).toBe(false);
    expect(asRecord(props.commandGapSeconds).default).toBe(2);
    expect(Array.isArray(asRecord(props.twoFactorContactMethod).oneOf)).toBe(true);

    const scanFiles = [path.join(PLUGIN_ROOT, "scripts", "interactive-auth.mjs")];
    const walkDist = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkDist(full);
        } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
          scanFiles.push(full);
        }
      }
    };
    walkDist(path.join(PLUGIN_ROOT, "dist"));
    for (const file of scanFiles) {
      const content = fs.readFileSync(file, "utf8");
      expect(/\.env\b/.test(content)).toBe(false);
    }
  });

  it("boots real Homebridge offline across no-config, platform-only, and minimal-required with clean SIGTERM", async () => {
    const hbBin = path.join(PLUGIN_ROOT, "node_modules", "homebridge", "bin", "homebridge");
    const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-fetch-stub-"));
    const stubFile = path.join(stubDir, "stub-fetch.mjs");
    fs.writeFileSync(
      stubFile,
      `globalThis.fetch = async (url, init = {}) => {
        if (init.signal?.aborted) {
          const e = new Error('Aborted'); e.name = 'AbortError'; throw e;
        }
        throw new TypeError('Offline CI stub network error for ' + String(url));
      };\n`,
      "utf8",
    );

    const runHbScenario = (
      name: string,
      platformCfg: HomebridgePlatformConfig | null,
    ): Promise<HomebridgeRunResult> =>
      new Promise((resolve, reject) => {
        const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), `hb-verify-${name}-`));
        const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), `hb-home-${name}-`));
        const cfg = {
          bridge: {
            name: "Test Bridge",
            username: "CC:22:3D:E3:CE:30",
            port: 0,
            pin: "031-45-154",
          },
          accessories: [],
          platforms: platformCfg ? [platformCfg] : [],
        };
        fs.writeFileSync(path.join(storageDir, "config.json"), JSON.stringify(cfg, null, 2));

        const proc = spawn(
          process.execPath,
          ["--import", stubFile, hbBin, "-U", storageDir, "-P", PLUGIN_ROOT],
          {
            stdio: "pipe",
            env: {
              ...process.env,
              HOME: fakeHome,
              npm_config_logs_max: "0",
            },
          },
        );

        let out = "";
        let started = false;
        let sigtermSentAt = 0;
        const onData = (d: Buffer) => {
          const s = d.toString();
          out += s;
          if (
            !started &&
            (s.includes("Homebridge is running on port") || s.includes("Setup Payload:"))
          ) {
            started = true;
            setTimeout(() => {
              sigtermSentAt = Date.now();
              proc.kill("SIGTERM");
            }, 500);
          }
        };
        proc.stdout.on("data", onData);
        proc.stderr.on("data", onData);

        const failTimer = setTimeout(() => {
          proc.kill("SIGKILL");
          fs.rmSync(storageDir, { recursive: true, force: true });
          fs.rmSync(fakeHome, { recursive: true, force: true });
          reject(new Error(`Homebridge scenario "${name}" timed out.\nLogs:\n${out}`));
        }, 15_000);

        proc.on("exit", (code) => {
          clearTimeout(failTimer);
          const shutdownMs = sigtermSentAt ? Date.now() - sigtermSentAt : -1;
          const homeWrites = fs
            .readdirSync(fakeHome, { recursive: true })
            .map((entry) => String(entry).replaceAll("\\", "/"))
            .filter((norm) => norm !== ".npm" && !norm.startsWith(".npm/"));
          const pluginLoaded =
            /Initializing SubaruLink platform/i.test(out) || /^\s*\[SubaruLink\]/m.test(out);
          fs.rmSync(storageDir, { recursive: true, force: true });
          fs.rmSync(fakeHome, { recursive: true, force: true });
          resolve({ started, code, shutdownMs, homeWrites, pluginLoaded, out });
        });
      });

    try {
      const [noCfg, platOnly, minReq] = await Promise.all([
        runHbScenario("no-config", null),
        runHbScenario("platform-only", { platform: "SubaruLink" }),
        runHbScenario("minimal-required", {
          platform: "SubaruLink",
          name: "SubaruLink",
          username: "testuser@example.com",
          password: "testpassword",
          pin: "5555",
          country: "USA",
        }),
      ]);

      expect(noCfg.started).toBe(true);
      expect(noCfg.pluginLoaded).toBe(false);
      expect(noCfg.code).toBe(0);
      expect(noCfg.homeWrites).toEqual([]);

      expect(platOnly.started).toBe(true);
      expect(platOnly.pluginLoaded).toBe(true);
      expect(platOnly.out).toContain("not fully configured");
      expect(platOnly.code).toBe(0);
      expect(platOnly.homeWrites).toEqual([]);

      expect(minReq.started).toBe(true);
      expect(minReq.pluginLoaded).toBe(true);
      expect(minReq.code).toBe(0);
      expect(minReq.shutdownMs).toBeGreaterThanOrEqual(0);
      expect(minReq.shutdownMs).toBeLessThan(5000);
      expect(minReq.homeWrites).toEqual([]);
    } finally {
      fs.rmSync(stubDir, { recursive: true, force: true });
    }
  });
});
