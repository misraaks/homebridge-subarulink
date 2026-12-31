import os from "node:os";

import type { API, Logger } from "homebridge";

import type {
  DiscoveredVehicle,
  SubaruCommandArgs,
  SubaruRemoteCommand,
  VehicleTelemetry,
} from "../src/settings";
import { SubaruClient } from "../src/subaruClient";
import type { SubaruWireRecord } from "../src/subarulink";
import { asRecord, isRecord } from "../src/subarulink";

type HomebridgeApiCtor = new () => API;

async function loadHomebridgeApiCtor(): Promise<HomebridgeApiCtor> {
  const apiUrl = new URL("./api.js", import.meta.resolve("homebridge")).href;
  // oxlint-disable-next-line import/no-dynamic-require -- homebridge omits HomebridgeAPI from its package exports map
  const mod: unknown = await import(apiUrl);
  if (isRecord(mod) && typeof mod.HomebridgeAPI === "function") {
    return mod.HomebridgeAPI;
  }
  throw new Error("Failed to load HomebridgeAPI constructor from homebridge/dist/api.js");
}

const HomebridgeApiClass = await loadHomebridgeApiCtor();

export function createHomebridgeApi(): API {
  return new HomebridgeApiClass();
}

function isEmitter(target: object): target is { emit: (event: string) => boolean } {
  return "emit" in target && typeof target.emit === "function";
}

export function emitApiShutdown(api: API): void {
  if (!isEmitter(api)) {
    throw new Error("HomebridgeAPI instance missing emit()");
  }
  api.emit("shutdown");
}

function isHapValidatable(
  target: object,
): target is { _associatedHAPAccessory: { validateAccessory: (strict: boolean) => void } } {
  if (!("_associatedHAPAccessory" in target)) {
    return false;
  }
  const hapAcc = target._associatedHAPAccessory;
  return (
    typeof hapAcc === "object" &&
    hapAcc !== null &&
    "validateAccessory" in hapAcc &&
    typeof hapAcc.validateAccessory === "function"
  );
}

export function validateHapAccessory(accessory: object): void {
  if (!isHapValidatable(accessory)) {
    throw new Error("Missing _associatedHAPAccessory.validateAccessory() on PlatformAccessory");
  }
  accessory._associatedHAPAccessory.validateAccessory(false);
}

function isIdleWaitable(value: unknown): value is { whenIdle: () => Promise<void> } {
  return (
    typeof value === "object" &&
    value !== null &&
    "whenIdle" in value &&
    typeof value.whenIdle === "function"
  );
}

export async function waitRunnerIdle(target: object, runnerKey: string): Promise<void> {
  const entry = Object.entries(target).find(([k]) => k === runnerKey);
  const runner: unknown = entry?.[1];
  if (!isIdleWaitable(runner)) {
    throw new Error(`Runner "${runnerKey}" missing whenIdle()`);
  }
  await runner.whenIdle();
}

export function hasOwnTruthyProp(target: object, key: string): boolean {
  const entry = Object.entries(target).find(([k]) => k === key);
  return Boolean(entry?.[1]);
}

export function getOwnRecordProp(target: object, key: string): SubaruWireRecord {
  const entry = Object.entries(target).find(([k]) => k === key);
  return asRecord(entry?.[1]);
}

function isInitializablePlatform(target: object): target is {
  initializePlatform: () => Promise<void>;
} {
  return "initializePlatform" in target && typeof target.initializePlatform === "function";
}

export async function triggerInitializePlatform(platform: object): Promise<void> {
  if (!isInitializablePlatform(platform)) {
    throw new Error("Platform missing initializePlatform()");
  }
  await platform.initializePlatform();
}

function isPollingPlatform(target: object): target is {
  setupPollingTimers: (vehicles: Array<DiscoveredVehicle>) => void;
} {
  return "setupPollingTimers" in target && typeof target.setupPollingTimers === "function";
}

export function triggerSetupPollingTimers(
  platform: object,
  vehicles: Array<DiscoveredVehicle>,
): void {
  if (!isPollingPlatform(platform)) {
    throw new Error("Platform missing setupPollingTimers()");
  }
  platform.setupPollingTimers(vehicles);
}

export function parseJsonObject(raw: string): SubaruWireRecord {
  return asRecord(JSON.parse(raw));
}

export interface LogEntry {
  level: string;
  msg: string;
}

export type SilentLogger = Logger & {
  logs: Array<LogEntry>;
};

export function createSilentLogger(): SilentLogger {
  const logs: Array<LogEntry> = [];
  const push =
    (level: string) =>
    (...args: Array<unknown>) => {
      logs.push({ level, msg: args.map(String).join(" ") });
    };

  const base = push("info");
  const logger = Object.assign(base, {
    prefix: "SubaruLink",
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
    debug: push("debug"),
    success: push("info"),
    log: (_level: unknown, message?: string, ...parameters: Array<unknown>) => {
      push("info")(message ?? "", ...parameters);
    },
    logs,
  });
  return logger;
}

export function makeResponse(
  body: unknown,
  options: { status?: number; headers?: Record<string, string | Array<string>> } = {},
): Response {
  const { status = 200, headers = {} } = options;
  const hdrs = new Headers();
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) {
      for (const item of v) {
        hdrs.append(k, item);
      }
    } else {
      hdrs.set(k, v);
    }
  }
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (!hdrs.has("content-type") && typeof body !== "string") {
    hdrs.set("content-type", "application/json");
  }
  return new Response(text, { status, headers: hdrs });
}

export async function instantSleep(_ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    const err = new Error("Operation aborted");
    err.name = "AbortError";
    throw err;
  }
}

export function makeTestVehicle(overrides: Partial<DiscoveredVehicle> = {}): DiscoveredVehicle {
  return {
    vin: "JF2BTANC0R0000001",
    name: "Outback",
    model_year: "2024",
    model_name: "Outback Touring",
    api_gen: "g2",
    is_ev: false,
    has_remote: true,
    has_res: true,
    has_safety: true,
    has_subscription: true,
    has_tpms: true,
    has_sunroof: true,
    climate_presets: ["Full Heat", "Full Cool"],
    ...overrides,
  };
}

export function createStubClient(overrides: Partial<SubaruClient>): SubaruClient {
  const client = new SubaruClient(
    createSilentLogger(),
    { platform: "SubaruLink", name: "SubaruLink" },
    os.tmpdir(),
  );
  return Object.assign(client, overrides);
}

export interface DeferredCall {
  vin: string;
  command: SubaruRemoteCommand;
  args: SubaruCommandArgs;
}

export interface DeferredPendingCall extends DeferredCall {
  resolve: (value: boolean) => void;
  reject: (err: unknown) => void;
}

export interface DeferredBridge {
  calls: Array<DeferredCall>;
  pending: Array<DeferredPendingCall>;
  setTelemetry: (next: VehicleTelemetry) => void;
  waitForCalls: (minCount: number) => Promise<void>;
  waitForPending: (minCount: number) => Promise<void>;
  resolveNext: (value?: boolean) => void;
  rejectNext: (err: unknown) => void;
  bridge: SubaruClient;
}

export function createDeferredBridge(): DeferredBridge {
  const calls: Array<DeferredCall> = [];
  const pending: Array<DeferredPendingCall> = [];
  const callWaiters: Array<{ min: number; resolve: () => void }> = [];
  const pendingWaiters: Array<{ min: number; resolve: () => void }> = [];

  let telemetry: VehicleTelemetry = {
    vin: "JF2BTANC0R0000001",
    doors: {},
    windows: {},
    locks: { front_left_lock: "LOCKED" },
    raw: {},
  };

  const notifyWaiters = () => {
    for (let i = callWaiters.length - 1; i >= 0; i--) {
      const waiter = callWaiters[i];
      if (waiter && calls.length >= waiter.min) {
        callWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
    for (let i = pendingWaiters.length - 1; i >= 0; i--) {
      const waiter = pendingWaiters[i];
      if (waiter && pending.length >= waiter.min) {
        pendingWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };

  const bridge = createStubClient({
    hasActiveCommand: () => pending.length > 0,
    getTelemetry: async () => telemetry,
    executeCommand: (
      vin: string,
      command: SubaruRemoteCommand,
      args: SubaruCommandArgs = {},
    ): Promise<boolean> =>
      new Promise<boolean>((resolve, reject) => {
        calls.push({ vin, command, args });
        pending.push({ vin, command, args, resolve, reject });
        notifyWaiters();
      }),
    stop: async () => {},
  });

  return {
    calls,
    pending,
    setTelemetry(next) {
      telemetry = next;
    },
    waitForCalls(minCount) {
      if (calls.length >= minCount) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        callWaiters.push({ min: minCount, resolve });
      });
    },
    waitForPending(minCount) {
      if (pending.length >= minCount) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        pendingWaiters.push({ min: minCount, resolve });
      });
    },
    resolveNext(value = true) {
      const next = pending.shift();
      if (!next) {
        throw new Error("No pending bridge call to resolve");
      }
      next.resolve(value);
    },
    rejectNext(err: unknown) {
      const next = pending.shift();
      if (!next) {
        throw new Error("No pending bridge call to reject");
      }
      next.reject(err);
    },
    bridge,
  };
}

export async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

export function getHeaderRecord(headers: RequestInit["headers"]): Record<string, string> {
  if (!headers) {
    return {};
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  if ("forEach" in headers && typeof headers.forEach === "function") {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}
