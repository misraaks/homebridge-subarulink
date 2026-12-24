#!/usr/bin/env node
/**
 * Optional Interactive CLI helper for testing credentials, migrating an existing
 * `subarulink.cfg`, or completing Two-Factor Authentication (2FA) interactively
 * from the Homebridge terminal.
 *
 * Usage:
 *   node scripts/interactive-auth.mjs [--storage-path /path/to/homebridge]
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const DIST_CLIENT_PATH = path.join(PLUGIN_ROOT, "dist", "subaruClient.js");

const require = createRequire(import.meta.url);

function resolveStorageDir(argv) {
  const idx = argv.indexOf("--storage-path");
  if (idx >= 0 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  if (fs.existsSync("/var/lib/homebridge")) {
    try {
      fs.accessSync("/var/lib/homebridge", fs.constants.W_OK);
      return "/var/lib/homebridge";
    } catch {
      // Not writable by current user; fall back to ~/.homebridge
    }
  }
  return path.join(os.homedir(), ".homebridge");
}

function expandHome(inputPath) {
  if (!inputPath) {
    return "";
  }
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function emitConsoleLog(level) {
  return (...args) => {
    const msg = args.map(String).join(" ");
    if (level === "error") {
      console.error(`[ERROR] ${msg}`);
    } else if (level === "warn") {
      console.warn(`[WARN] ${msg}`);
    } else if (level !== "debug") {
      console.log(`[INFO] ${msg}`);
    }
  };
}

function createConsoleLogger() {
  return Object.assign(emitConsoleLog("info"), {
    info: emitConsoleLog("info"),
    warn: emitConsoleLog("warn"),
    error: emitConsoleLog("error"),
    debug: emitConsoleLog("debug"),
    success: emitConsoleLog("info"),
    log: emitConsoleLog("info"),
  });
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function ask(question) {
  return new Promise((resolve) => {
    rl.question(question, (ans) => resolve(ans.trim()));
  });
}

async function main() {
  if (!fs.existsSync(DIST_CLIENT_PATH)) {
    console.error("Missing compiled dist/subaruClient.js. Run `pnpm run build` first.");
    process.exitCode = 1;
    rl.close();
    return;
  }

  const { SubaruClient } = require("../dist/subaruClient.js");
  const { formatLogError } = require("../dist/settings.js");
  let client;

  try {
    console.log("==========================================================");
    console.log("  Homebridge SubaruLink - Interactive Setup & 2FA Helper  ");
    console.log("==========================================================\n");

    const storagePath = resolveStorageDir(process.argv.slice(2));
    const defaultCfgPath = path.join(storagePath, "subarulink", "subarulink.cfg");

    const promptHint = fs.existsSync(defaultCfgPath)
      ? `Enter path to an existing subarulink.cfg [press Enter to use ${defaultCfgPath}, or type 'manual']: `
      : "If you have an existing subarulink.cfg file, enter its path to import (or press Enter to enter details manually): ";

    const rawCfgInput = await ask(promptHint);
    let existingCfgPath = "";
    if (rawCfgInput.toLowerCase() === "manual") {
      existingCfgPath = "";
    } else if (rawCfgInput) {
      existingCfgPath = expandHome(rawCfgInput);
    } else if (fs.existsSync(defaultCfgPath)) {
      existingCfgPath = defaultCfgPath;
    }

    let username = "";
    let password = "";
    let pin = "";
    let country = "USA";
    let deviceId = Math.floor(Date.now() / 1000);
    let deviceName = "homebridge-subarulink";
    let defaultVin = "";

    if (existingCfgPath && fs.existsSync(existingCfgPath)) {
      const raw = JSON.parse(fs.readFileSync(existingCfgPath, "utf8"));
      username = raw.username || "";
      password = raw.password || "";
      pin = String(raw.pin || "");
      country = (raw.country || "USA").toUpperCase();
      const parsedId = Number(raw.device_id);
      if (Number.isInteger(parsedId) && parsedId > 0) {
        deviceId = parsedId;
      }
      deviceName = raw.device_name || deviceName;
      defaultVin = raw.default_vin || raw.default || "";
      console.log(`\nImported configuration from ${existingCfgPath}!`);
      console.log(`Preserved registered deviceId: ${deviceId} (device_name: ${deviceName})`);
      if (!username) {
        username = await ask("MySubaru Username (email): ");
      }
      if (!password) {
        password = await ask("MySubaru Password: ");
      }
      if (!pin) {
        pin = await ask("MySubaru 4-digit PIN: ");
      }
    } else {
      if (existingCfgPath) {
        console.log(
          `Config file not found at "${existingCfgPath}". Proceeding with manual entry.\n`,
        );
      }
      username = await ask("MySubaru Username (email): ");
      password = await ask("MySubaru Password: ");
      pin = await ask("MySubaru 4-digit PIN: ");
      const countryInput = await ask("Country (USA or CAN) [default: USA]: ");
      if (countryInput) {
        country = countryInput.toUpperCase();
      }
    }

    client = new SubaruClient(
      createConsoleLogger(),
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username,
        password,
        pin,
        country: country === "CAN" ? "CAN" : "USA",
        deviceId,
        deviceName,
        vin: defaultVin,
      },
      storagePath,
    );

    console.log("\nConnecting to MySubaru API...");
    const initRes = await client.initialize();

    if (initRes.status === "2fa_required") {
      console.log("\nDevice is not yet registered with MySubaru. 2FA verification is required.");
      console.log("Available contact methods:", JSON.stringify(initRes.contactMethods, null, 2));
      const methodKey = await ask(
        'Enter "email", "sms", or an exact contact method key (e.g., userName or phone) from above: ',
      );
      const reqRes = await client.request2fa(methodKey);
      if (!reqRes.success) {
        throw new Error(
          `${reqRes.message || `Failed to request 2FA code for "${methodKey}".`} Available contact methods: ${JSON.stringify(reqRes.contactMethods)}`,
        );
      }
      const dest = reqRes.destination ? ` (${reqRes.destination})` : "";
      console.log(
        `Verification code sent via "${reqRes.contactMethod}"${dest}! Check your email or SMS.`,
      );
      const code = await ask("Enter the 6-digit verification code: ");
      const verifyRes = await client.submit2fa(code);
      console.log("2FA Verification result:", verifyRes);
      if (!verifyRes.success) {
        throw new Error(verifyRes.message || "2FA verification failed.");
      }
    } else if (initRes.status !== "connected") {
      throw new Error(initRes.message || `Unexpected connection status: ${initRes.status}`);
    }

    const vehicles = await client.discoverVehicles();
    console.log("\nSuccessfully authenticated! Discovered Vehicles:");
    for (const v of vehicles) {
      console.log(`- ${v.name} (${v.model_year} ${v.model_name}) [VIN: ${v.vin}]`);
      console.log(
        `  API Gen: ${v.api_gen} | Subscription: ${v.has_subscription} | Remote Lock/Wake: ${v.has_remote} | Remote Start: ${v.has_res} | EV: ${v.is_ev}`,
      );
      console.log(`  Available Climate Presets: ${v.climate_presets.join(", ") || "None"}`);
    }

    console.log("\n==========================================================");
    console.log("Use these values in your Homebridge SubaruLink settings:");
    console.log(`  "deviceId": ${initRes.deviceId}`);
    console.log(`  "deviceName": "${deviceName}"`);
    console.log("==========================================================\n");
  } catch (error) {
    console.error("\nError during setup:", formatLogError(error));
    process.exitCode = 1;
  } finally {
    await client?.stop().catch(() => {});
    rl.close();
  }
}

main().catch((error) => {
  console.error("\nFatal setup error:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
  rl.close();
});
