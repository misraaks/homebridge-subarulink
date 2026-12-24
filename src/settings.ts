import type { PlatformConfig } from "homebridge";

export const PLATFORM_NAME = "SubaruLink";
export const PLUGIN_NAME = "homebridge-subarulink";

/**
 * Sanitizes a display/service name so it strictly conforms to Apple HomeKit /
 * `@homebridge/hap-nodejs` v2 naming rules (starts and ends with a letter or number,
 * contains only allowed characters, and is at least 2 characters long).
 */
export function sanitizeHapName(raw: string, fallback = "Subaru"): string {
  const cleaned = raw
    .replaceAll(/[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]+/gu, " ")
    .replaceAll(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .replaceAll(/\s+/g, " ")
    .trim();

  if (cleaned.length >= 2) {
    return cleaned;
  }
  if (cleaned.length === 1) {
    return `${fallback} ${cleaned}`;
  }
  return fallback;
}

export function parseBoundedNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === null || typeof raw === "boolean") {
    return fallback;
  }
  if (typeof raw === "string" && raw.trim() === "") {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, num));
}

function stripTagBlock(input: string, tagName: string): string {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let out = "";
  let pos = 0;
  const lower = input.toLowerCase();

  while (pos < input.length) {
    const start = lower.indexOf(openToken, pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    const nextChar = lower[start + openToken.length];
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      out += input.slice(pos, start + openToken.length);
      pos = start + openToken.length;
      continue;
    }
    out += `${input.slice(pos, start)} `;
    const openEnd = lower.indexOf(">", start + openToken.length);
    if (openEnd === -1) {
      break;
    }
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart === -1) {
      break;
    }
    const closeEnd = lower.indexOf(">", closeStart + closeToken.length);
    if (closeEnd === -1) {
      break;
    }
    pos = closeEnd + 1;
  }
  return out;
}

/**
 * Repeatedly strips HTML/XML tags (including script/style blocks) and removes any remaining
 * angle brackets so nested or malformed markup (e.g. `<scrip<script>t>`) cannot survive.
 */
export function stripHtmlMarkup(input: string): string {
  let current = input;
  let previous: string;
  do {
    previous = current;
    current = stripTagBlock(current, "script");
    current = stripTagBlock(current, "style");
    current = current.replaceAll(/<[^>]*>/g, " ");
  } while (current !== previous);
  return current.replaceAll(/[<>]/g, "");
}

/**
 * A 17-character VIN (letters and digits, never I, O or Q) containing at least one
 * digit and one letter, so ordinary words and numbers are left alone.
 */
const VIN_PATTERN =
  /\b(?=[A-HJ-NPR-Z0-9]{0,16}\d)(?=[A-HJ-NPR-Z0-9]{0,16}[A-HJ-NPR-Z])[A-HJ-NPR-Z0-9]{17}\b/gi;

/** Replaces any VIN in log text with `[VIN]`. */
export function redactVins(text: string): string {
  return text.replaceAll(VIN_PATTERN, "[VIN]");
}

/** Converts primitive scalar values (`string`, `number`, `boolean`, `bigint`) to string; returns `null` for objects/symbols/nullish. */
export function toScalarString(val: unknown): string | null {
  if (typeof val === "string") {
    return val;
  }
  if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") {
    return String(val);
  }
  return null;
}

/** Extracts an error message from Error instances, `{ message }` error-like objects, or primitive scalars. */
export function extractErrorText(err: unknown): string | null {
  if (err instanceof Error) {
    return err.message;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof err.message === "string"
  ) {
    return err.message;
  }
  return toScalarString(err);
}

/** Shows only the last 4 characters of an identifier (e.g. the MySubaru device ID) in logs. */
export function maskIdentifier(id: unknown): string {
  const s = toScalarString(id) ?? "";
  return s.length > 4 ? `…${s.slice(-4)}` : "…";
}

/**
 * Strips multi-line HTML error bodies, aiohttp RequestInfo dumps (containing cookies/headers),
 * and VINs, and collapses whitespace so Homebridge logs stay concise and single-line.
 */
export function formatLogError(err: unknown): string {
  const raw = extractErrorText(err) ?? "Unknown error";

  let msg = raw;
  let endpoint = "";
  const reqIdx = msg.indexOf("RequestInfo(");
  if (reqIdx !== -1) {
    const urlMatch = msg.slice(reqIdx).match(/url=URL\('https?:\/\/[^/]+([^']*)'\)/);
    if (urlMatch?.[1]) {
      endpoint = urlMatch[1];
    }
    msg = msg.slice(0, reqIdx);
  } else {
    const trailingEndpoint = msg.match(/\s\[(\/[^\s\]]+)\]\s*$/);
    if (trailingEndpoint?.[1] && trailingEndpoint.index !== undefined) {
      endpoint = trailingEndpoint[1];
      msg = msg.slice(0, trailingEndpoint.index);
    }
  }

  if (/<!DOCTYPE|<html/i.test(msg)) {
    const h1Match = msg.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const titleMatch = msg.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const summary = stripHtmlMarkup(h1Match?.[1] || titleMatch?.[1] || "")
      .replaceAll(/\s+/g, " ")
      .trim();
    const prefix = stripHtmlMarkup(msg.split(/<!DOCTYPE|<html/i)[0] ?? "")
      .replaceAll(/\s+/g, " ")
      .trim()
      .replace(/:+$/, "");
    if (summary) {
      msg = prefix ? `${prefix} (${summary})` : summary;
    } else {
      msg = prefix ? `${prefix} (HTML error response)` : "HTML error response";
    }
  } else if (/<[a-z!/][^>]*>/i.test(msg)) {
    msg = stripHtmlMarkup(msg);
  }

  msg = msg.replaceAll(/\s+/g, " ").trim().replace(/:+$/, "");
  if (endpoint && !msg.includes(endpoint)) {
    msg = `${msg} [${endpoint}]`;
  }
  msg = redactVins(msg);
  if (msg.length > 220) {
    msg = `${msg.slice(0, 217)}...`;
  }
  return msg || "Unknown error";
}

export type SubaruRemoteCommand =
  | "lock"
  | "unlock"
  | "remote_start"
  | "remote_stop"
  | "horn"
  | "horn_stop"
  | "lights"
  | "lights_stop"
  | "charge_start"
  | "update"
  | "fetch";

export interface SubaruLinkConfig extends PlatformConfig {
  name: string;
  username?: string;
  password?: string;
  pin?: string;
  country?: "USA" | "CAN";
  deviceId?: number;
  deviceName?: string;
  vin?: string;
  defaultPreset?: string;
  additionalPresets?: Array<string>;
  engineRunDurationMinutes?: number;
  useStatelessButtons?: boolean;
  /** Seconds to wait after one remote command finishes before sending the next (default 2). */
  commandGapSeconds?: number;
  /**
   * Advanced (not shown in the UI): ms an idle command queue waits before sending, so commands
   * fired together can be ordered by priority (default 500).
   */
  commandBatchWindowMs?: number;
  unlockMode?: "ALL_DOORS" | "DRIVERS_DOOR" | "TAILGATE_DOOR";
  exposeTailgateUnlockSwitch?: boolean;
  exposeHornSwitch?: boolean;
  exposeLightsSwitch?: boolean;
  exposeLocateSwitch?: boolean;
  exposeDoorWindowSensors?: boolean;
  fetchIntervalMinutes?: number;
  updateIntervalMinutes?: number;
  twoFactorContactMethod?: string;
  twoFactorCode?: string;
}

export interface DiscoveredVehicle {
  vin: string;
  name: string;
  model_year: string;
  model_name: string;
  api_gen: string;
  is_ev: boolean;
  has_remote: boolean;
  has_res: boolean;
  has_safety: boolean;
  has_subscription: boolean;
  has_tpms: boolean;
  has_sunroof?: boolean;
  climate_presets: Array<string>;
}

export interface SubaruCommandArgs {
  pin?: string;
  door?: string;
  preset?: string;
}

export interface VehicleTelemetry {
  vin: string;
  odometer?: number | null;
  dist_to_empty?: number | null;
  avg_fuel?: number | null;
  remaining_fuel_percent?: number | null;
  battery_voltage?: number | null;
  external_temp?: number | null;
  vehicle_state?: string | null;
  ev_charge_percent?: number | null;
  ev_plug_state?: boolean | string | null;
  ev_charger_state?: string | null;
  doors: Record<string, string>;
  windows: Record<string, string>;
  locks?: Record<string, string>;
  climate_presets?: Array<string>;
  raw: Record<string, never>;
}
