// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Logger } from "homebridge";

import type {
  DiscoveredVehicle,
  SubaruCommandArgs,
  SubaruLinkConfig,
  SubaruRemoteCommand,
  VehicleTelemetry,
} from "./settings";
import {
  extractErrorText,
  formatLogError,
  maskIdentifier,
  parseBoundedNumber,
  toScalarString,
} from "./settings";
import type { FetchLike, StoredCookie, SubaruWireRecord, VehicleInfo } from "./subarulink";
import {
  apiConst,
  asRecord,
  AsyncMutex,
  Controller,
  CookieJar,
  IncompleteCredentials,
  InvalidCredentials,
  InvalidPIN,
  isAbortError,
  isRecord,
  isSubaruError,
  PINLockoutProtect,
  RemoteServiceFailure,
  sc,
  SUBARULINK_PORT_VERSION,
  SubaruException,
  TwoFactorAcceptedPendingPropagation,
  VehicleNotSupported,
} from "./subarulink";

const PENDING_2FA_SESSION_FILENAME = "2fa-session.json";
const PENDING_2FA_SESSION_VERSION = 1;
const PENDING_2FA_SESSION_TTL_SECONDS = 1800;
const PENDING_2FA_RESEND_SUPPRESS_SECONDS = 600;

const BAD_BINARY_VALUES = new Set<string>([
  ...sc.BAD_BINARY_SENSOR_VALUES.map((v) => String(v).toUpperCase()),
  "UNKNOWN",
  "NOT_EQUIPPED",
  "NONE",
  "",
]);

const BAD_NUMERIC_STRINGS = new Set<string>([
  ...sc.BAD_SENSOR_VALUES.filter((v) => v !== null).map(String),
  "UNKNOWN",
  "NOT_EQUIPPED",
  "NONE",
  "",
]);

export interface SubaruClientOptions {
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  nowMs?: () => number;
}

export type SubaruInitStatus =
  | "connected"
  | "2fa_required"
  | "2fa_code_sent"
  | "2fa_pending"
  | "2fa_request_failed"
  | "2fa_failed"
  | "failed";

export interface SubaruInitResult {
  status: SubaruInitStatus;
  deviceId: number;
  deviceRegistered: boolean;
  version?: string;
  contactMethods?: Record<string, string>;
  requestedMethod?: string;
  requestedDestination?: string;
  sessionPersisted?: boolean;
  message?: string;
}

interface Pending2faSessionPayload {
  version: number;
  username: string;
  country: string;
  device_id: number;
  created_at: number;
  expires_at: number;
  requested_method?: string;
  contact_methods: Record<string, string>;
  cookies: Array<StoredCookie>;
}

export function defaultApiHost(country: string): string {
  const key = String(country || sc.COUNTRY_USA)
    .trim()
    .toUpperCase();
  return key === sc.COUNTRY_CAN ? apiConst.API_SERVER.CAN : apiConst.API_SERVER.USA;
}

export function usableContactMethods(methods: unknown): Record<string, string> {
  if (!isRecord(methods)) {
    return {};
  }
  const usable: Record<string, string> = {};
  for (const [k, v] of Object.entries(methods)) {
    const rawStr = toScalarString(v);
    if (rawStr === null) {
      continue;
    }
    const val = rawStr.trim();
    if (val) {
      usable[String(k)] = val;
    }
  }
  return usable;
}

/**
 * Resolves dropdown aliases (`email`, `sms`) and raw MySubaru contact keys
 * (`userName`, `phone`, etc.) deterministically against usable non-empty methods.
 */
export function resolveContactMethod(
  requested: string,
  methods: Record<string, string | null | undefined>,
): string | null {
  const req = String(requested || "").trim();
  const usable = usableContactMethods(methods);
  if (!req || Object.keys(usable).length === 0) {
    return null;
  }

  const reqLower = req.toLowerCase();
  const entries = Object.entries(usable);

  // 1. Exact key match
  if (Object.hasOwn(usable, req)) {
    return req;
  }

  // 2. Case-insensitive key match
  const ciMatches = entries.filter(([k]) => k.toLowerCase() === reqLower).map(([k]) => k);
  if (ciMatches.length === 1) {
    return ciMatches[0] ?? null;
  }
  if (ciMatches.length > 1) {
    return null;
  }

  // 3. Dropdown alias: Email (canonical `userName` beats generic email/mail keys or `@` values)
  if (reqLower === "email" || reqLower === "e-mail" || reqLower === "mail") {
    const passes = [
      entries.filter(([k]) => k.toLowerCase() === "username").map(([k]) => k),
      entries
        .filter(([k]) => k.toLowerCase().includes("email") || k.toLowerCase().includes("mail"))
        .map(([k]) => k),
      entries.filter(([, v]) => v.includes("@")).map(([k]) => k),
    ];
    for (const matches of passes) {
      if (matches.length === 1) {
        return matches[0] ?? null;
      }
      if (matches.length > 1) {
        return null;
      }
    }
    return null;
  }

  // 4. Dropdown alias: SMS / Phone (canonical `phone` beats generic phone/sms/mobile keys)
  if (
    reqLower === "sms" ||
    reqLower === "text" ||
    reqLower === "phone" ||
    reqLower === "mobile" ||
    reqLower === "cell"
  ) {
    const passes = [
      entries.filter(([k]) => k.toLowerCase() === "phone").map(([k]) => k),
      entries
        .filter(([k]) => {
          const kl = k.toLowerCase();
          return kl.includes("phone") || kl.includes("sms") || kl.includes("mobile");
        })
        .map(([k]) => k),
    ];
    for (const matches of passes) {
      if (matches.length === 1) {
        return matches[0] ?? null;
      }
      if (matches.length > 1) {
        return null;
      }
    }
    return null;
  }

  return null;
}

export function computeConsumed2faCodeHash(deviceId: number, code: string): string {
  return crypto.createHash("sha256").update(`${deviceId}:${code.trim()}`).digest("hex");
}

function writeJsonFileAtomic0600(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2), "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw error;
  }
}

type ScalarTelemetryValue = string | number | boolean;

function firstValid(...candidates: Array<unknown>): ScalarTelemetryValue | null {
  for (const val of candidates) {
    if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
      continue;
    }
    const scalar = String(val);
    if (BAD_NUMERIC_STRINGS.has(scalar.trim().toUpperCase())) {
      continue;
    }
    if (
      ((typeof val === "string" || typeof val === "number") &&
        sc.BAD_SENSOR_VALUES.includes(val)) ||
      sc.BAD_SENSOR_VALUES.includes(scalar)
    ) {
      continue;
    }
    return val;
  }
  return null;
}

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === "boolean") {
    return null;
  }
  if (typeof val === "string" && val.trim() === "") {
    return null;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function isTransientAuthOrGatewayError(err: unknown): boolean {
  if (
    isAbortError(err) ||
    isSubaruError(err, IncompleteCredentials) ||
    isSubaruError(err, InvalidCredentials) ||
    isSubaruError(err, InvalidPIN) ||
    isSubaruError(err, PINLockoutProtect) ||
    isSubaruError(err, RemoteServiceFailure) ||
    isSubaruError(err, TwoFactorAcceptedPendingPropagation) ||
    isSubaruError(err, VehicleNotSupported)
  ) {
    return false;
  }
  const raw = (extractErrorText(err) ?? "").toUpperCase();
  return (
    raw.includes("HTTP 401") ||
    raw.includes("HTTP 403") ||
    raw.includes("HTTP 500") ||
    raw.includes("HTTP 502") ||
    raw.includes("HTTP 503") ||
    raw.includes("HTTP 504") ||
    raw.includes("VALIDATESESSION") ||
    raw.includes("SESSION")
  );
}

/**
 * Direct in-process TypeScript client for MySubaru Connected Services.
 * Stores all persistent state strictly inside `<storagePath>/subarulink/`.
 */
export class SubaruClient {
  private readonly log: Logger;
  private readonly config: SubaruLinkConfig;
  public readonly subaruStorageDir: string;
  public readonly stateFilePath: string;
  public readonly twoFactorSessionFilePath: string;

  private ctrl: Controller | null = null;
  private cookieJar: CookieJar | null = null;
  private abortController = new AbortController();
  private readonly initLock = new AsyncMutex();
  private initialized = false;
  private stopping = false;
  private activeCommands = 0;
  private legacyRuntimeNoticed = false;
  private resolvedDeviceId?: number;
  private readonly options?: SubaruClientOptions;

  constructor(
    log: Logger,
    config: SubaruLinkConfig,
    storagePath: string,
    options?: SubaruClientOptions,
  ) {
    this.log = log;
    this.config = config;
    this.subaruStorageDir = path.join(storagePath, "subarulink");
    this.stateFilePath = path.join(this.subaruStorageDir, "subarulink.cfg");
    this.twoFactorSessionFilePath = path.join(this.subaruStorageDir, PENDING_2FA_SESSION_FILENAME);
    this.options = options;
  }

  private nowMs(): number {
    return this.options?.nowMs ? this.options.nowMs() : Date.now();
  }

  public hasActiveCommand(): boolean {
    return this.activeCommands > 0;
  }

  private readStateFile(): SubaruWireRecord | null {
    if (!fs.existsSync(this.stateFilePath)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.stateFilePath, "utf8"));
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private resolveDeviceId(): number {
    if (
      typeof this.config.deviceId === "number" &&
      Number.isInteger(this.config.deviceId) &&
      this.config.deviceId > 0
    ) {
      return this.config.deviceId;
    }
    if (this.resolvedDeviceId) {
      return this.resolvedDeviceId;
    }
    const saved = this.readStateFile();
    const savedId = Number(saved?.device_id);
    if (Number.isInteger(savedId) && savedId > 0) {
      this.resolvedDeviceId = savedId;
      return savedId;
    }
    this.resolvedDeviceId = Math.floor(this.nowMs() / 1000);
    return this.resolvedDeviceId;
  }

  private readConsumed2faCodeHash(deviceId: number): string | null {
    const saved = this.readStateFile();
    if (!saved || Number(saved.device_id) !== deviceId) {
      return null;
    }
    return typeof saved.consumed_2fa_code_hash === "string" && saved.consumed_2fa_code_hash
      ? saved.consumed_2fa_code_hash
      : null;
  }

  private persistStateFile(deviceId: number, consumedCodeHash?: string | null): void {
    const existing = this.readStateFile();
    const preservedHash =
      consumedCodeHash !== undefined
        ? consumedCodeHash
        : existing &&
            Number(existing.device_id) === deviceId &&
            typeof existing.consumed_2fa_code_hash === "string"
          ? existing.consumed_2fa_code_hash
          : null;

    const country = String(this.config.country ?? sc.COUNTRY_USA).toUpperCase();
    const cfgPayload: SubaruWireRecord = {
      country,
      username: String(this.config.username ?? ""),
      password: String(this.config.password ?? ""),
      pin: String(this.config.pin ?? ""),
      device_id: deviceId,
      device_name: String(this.config.deviceName ?? "homebridge-subarulink"),
      save_creds: "Y",
    };

    const configuredVin = String(this.config.vin ?? "")
      .trim()
      .toUpperCase();
    if (configuredVin) {
      cfgPayload.default_vin = configuredVin;
    }
    const defaultPreset = String(this.config.defaultPreset ?? "").trim();
    if (defaultPreset) {
      cfgPayload.remote_start_preset = defaultPreset;
    }
    if (preservedHash) {
      cfgPayload.consumed_2fa_code_hash = preservedHash;
    }

    try {
      writeJsonFileAtomic0600(this.stateFilePath, cfgPayload);
    } catch (error) {
      this.log.debug(`Could not write state file: ${formatLogError(error)}`);
    }
  }

  private clearPending2faSession(): void {
    try {
      fs.unlinkSync(this.twoFactorSessionFilePath);
    } catch (error: unknown) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code !== "ENOENT") {
        this.log.debug(`Could not remove pending 2FA session file: ${formatLogError(error)}`);
      }
    }
  }

  private savePending2faSession(
    username: string,
    country: string,
    deviceId: number,
    requestedMethod: string,
    contactMethods: Record<string, string>,
  ): boolean {
    if (!this.cookieJar) {
      return false;
    }
    const nowMs = this.nowMs();
    const cookies = this.cookieJar.exportCookies(defaultApiHost(country), nowMs);
    if (cookies.length === 0) {
      this.clearPending2faSession();
      return false;
    }

    const nowSec = nowMs / 1000;
    const payload: Pending2faSessionPayload = {
      version: PENDING_2FA_SESSION_VERSION,
      username: username.trim(),
      country: country.toUpperCase(),
      device_id: deviceId,
      created_at: nowSec,
      expires_at: nowSec + PENDING_2FA_SESSION_TTL_SECONDS,
      requested_method: requestedMethod,
      contact_methods: usableContactMethods(contactMethods),
      cookies,
    };

    try {
      writeJsonFileAtomic0600(this.twoFactorSessionFilePath, payload);
      return true;
    } catch (error) {
      this.clearPending2faSession();
      this.log.debug(`Could not persist pending 2FA session: ${formatLogError(error)}`);
      return false;
    }
  }

  private readPending2faSessionPayload(
    username: string,
    country: string,
    deviceId: number,
  ): Pending2faSessionPayload | null {
    if (!fs.existsSync(this.twoFactorSessionFilePath)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.twoFactorSessionFilePath, "utf8"));

      if (!isRecord(parsed)) {
        throw new Error("Pending 2FA session payload must be an object");
      }
      if (parsed.version !== PENDING_2FA_SESSION_VERSION) {
        throw new Error("Unsupported pending 2FA session version");
      }
      const expiresAt = Number(parsed.expires_at);
      const nowSec = this.nowMs() / 1000;
      if (!Number.isFinite(expiresAt) || expiresAt <= nowSec) {
        throw new Error("Pending 2FA session expired");
      }
      const storedUsername = toScalarString(parsed.username) ?? "";
      const storedCountry = toScalarString(parsed.country) ?? "";
      const storedDeviceId = Number(parsed.device_id);
      if (
        storedUsername.trim().toLowerCase() !== username.trim().toLowerCase() ||
        storedCountry.trim().toUpperCase() !== country.toUpperCase() ||
        storedDeviceId !== deviceId
      ) {
        throw new Error("Pending 2FA session identity mismatch");
      }
      if (!Array.isArray(parsed.cookies) || parsed.cookies.length === 0) {
        throw new Error("Pending 2FA session has no cookies");
      }
      const cookies: Array<StoredCookie> = [];
      for (const c of parsed.cookies) {
        if (!isRecord(c) || typeof c.name !== "string" || typeof c.value !== "string") {
          throw new Error("Pending 2FA session cookie is malformed");
        }
        cookies.push({
          name: c.name,
          value: c.value,
          coded_value: typeof c.coded_value === "string" ? c.coded_value : c.value,
          domain: typeof c.domain === "string" ? c.domain : "",
          host_only: Boolean(c.host_only),
          path: typeof c.path === "string" ? c.path : "/",
          expires: typeof c.expires === "string" ? c.expires : "",
          max_age: typeof c.max_age === "string" ? c.max_age : "",
          secure: Boolean(c.secure),
          httponly: Boolean(c.httponly),
          samesite: typeof c.samesite === "string" ? c.samesite : "",
        });
      }
      return {
        version: PENDING_2FA_SESSION_VERSION,
        username: storedUsername,
        country: storedCountry,
        device_id: storedDeviceId,
        created_at: Number(parsed.created_at) || 0,
        expires_at: expiresAt,
        requested_method:
          typeof parsed.requested_method === "string" ? parsed.requested_method : undefined,
        contact_methods: usableContactMethods(parsed.contact_methods),
        cookies,
      };
    } catch {
      this.clearPending2faSession();
      return null;
    }
  }

  private loadPending2faSessionIntoJar(
    username: string,
    country: string,
    deviceId: number,
  ): {
    contactMethods: Record<string, string>;
    requestedMethod?: string;
    createdAt: number;
  } | null {
    if (!this.cookieJar) {
      return null;
    }
    const payload = this.readPending2faSessionPayload(username, country, deviceId);
    if (!payload) {
      return null;
    }
    try {
      this.cookieJar.importCookies(
        payload.cookies,
        defaultApiHost(country),
        payload.created_at,
        this.nowMs(),
      );
      return {
        contactMethods: usableContactMethods(payload.contact_methods),
        requestedMethod:
          typeof payload.requested_method === "string" && payload.requested_method.trim()
            ? payload.requested_method.trim()
            : undefined,
        createdAt: Number(payload.created_at) || 0,
      };
    } catch {
      this.cookieJar.clear();
      this.clearPending2faSession();
      return null;
    }
  }

  private formatContactMethods(methods: unknown): string {
    const usable = usableContactMethods(methods);
    const entries = Object.entries(usable).map(([k, v]) => `${k} ("${v}")`);
    return entries.length > 0 ? entries.join(", ") : "(none)";
  }

  private noticeLegacyPythonRuntime(): void {
    if (this.legacyRuntimeNoticed) {
      return;
    }
    this.legacyRuntimeNoticed = true;
    const legacyRuntimeDir = path.join(this.subaruStorageDir, ".runtime");
    try {
      if (fs.existsSync(legacyRuntimeDir)) {
        this.log.info(
          `Found leftover v1.x Python runtime at "${legacyRuntimeDir}". SubaruLink v2 no longer uses Python — you can safely delete that folder to reclaim disk space.`,
        );
      }
    } catch {
      // Ignore filesystem probe errors
    }
  }

  /**
   * Initializes the MySubaru session and returns structured status details
   * (used by both `start()` and `scripts/interactive-auth.mjs`).
   */
  public async initialize(): Promise<SubaruInitResult> {
    return this.initLock.runExclusive(async () => {
      this.stopping = false;
      this.initialized = false;
      this.noticeLegacyPythonRuntime();
      if (this.abortController.signal.aborted) {
        this.abortController = new AbortController();
      }

      const username = String(this.config.username ?? "");
      const password = String(this.config.password ?? "");
      const pin = String(this.config.pin ?? "");
      const country = String(this.config.country ?? sc.COUNTRY_USA).toUpperCase();
      const deviceId = this.resolveDeviceId();
      const deviceName = String(this.config.deviceName ?? "homebridge-subarulink");
      const fetchMinutes = parseBoundedNumber(this.config.fetchIntervalMinutes, 15, 5, 1440);
      const fetchIntervalSeconds = Math.max(60, fetchMinutes * 60 - 30);
      const updateMinutes = parseBoundedNumber(this.config.updateIntervalMinutes, 0, 0, 10_080);
      const updateIntervalSeconds =
        updateMinutes > 0 ? Math.max(300, updateMinutes * 60) : sc.POLL_INTERVAL;

      this.persistStateFile(deviceId);

      const consumedHash = this.readConsumed2faCodeHash(deviceId);
      const rawTwoFaCode = String(this.config.twoFactorCode ?? "").trim();
      const rawTwoFaMethod = String(this.config.twoFactorContactMethod ?? "").trim();

      // Ignore stale already-consumed 2FA codes BEFORE pre-connect verification so a revoked
      // device never burns a MySubaru OTP attempt with an old code left in config.json.
      const isConsumedCode =
        Boolean(rawTwoFaCode) &&
        Boolean(consumedHash) &&
        computeConsumed2faCodeHash(deviceId, rawTwoFaCode) === consumedHash;
      const effectiveTwoFaCode = isConsumedCode ? "" : rawTwoFaCode;

      const signal = this.abortController.signal;
      const ensureNotStopped = () => {
        if (this.stopping || signal.aborted) {
          const err = new Error("Operation aborted");
          err.name = "AbortError";
          throw err;
        }
      };

      const cookieJar = new CookieJar();
      const ctrl = new Controller(username, password, deviceId, pin, deviceName, {
        country,
        updateInterval: updateIntervalSeconds,
        fetchInterval: fetchIntervalSeconds,
        cookieJar,
        fetchImpl: this.options?.fetchImpl,
        sleepImpl: this.options?.sleepImpl,
        timeoutMs: this.options?.timeoutMs,
        signal,
        logger: this.log,
      });
      this.cookieJar = cookieJar;
      this.ctrl = ctrl;

      let deferClearSession = false;

      // Pre-connect 2FA verification using persisted session cookies (JSESSIONID)
      if (effectiveTwoFaCode) {
        const pendingMeta = this.loadPending2faSessionIntoJar(username, country, deviceId);
        if (pendingMeta !== null) {
          if (!/^[0-9]{6}$/.test(effectiveTwoFaCode)) {
            cookieJar.clear();
            return {
              status: "2fa_failed",
              deviceId,
              deviceRegistered: false,
              contactMethods: pendingMeta.contactMethods,
              message: "2FA verification code must be 6 digits.",
            };
          }

          let preConnectOk: boolean | null = null;
          try {
            preConnectOk = await ctrl.submitAuthCode(effectiveTwoFaCode);
            ensureNotStopped();
          } catch (error) {
            if (isAbortError(error) || isSubaruError(error, InvalidCredentials)) {
              throw error;
            }
            if (isSubaruError(error, TwoFactorAcceptedPendingPropagation)) {
              this.persistStateFile(
                deviceId,
                computeConsumed2faCodeHash(deviceId, effectiveTwoFaCode),
              );
              this.clearPending2faSession();
              return {
                status: "failed",
                deviceId,
                deviceRegistered: false,
                message: error.message,
              };
            }
            this.log.debug(
              `Pre-connect 2FA verify fell back to fresh login: ${formatLogError(error)}`,
            );
            cookieJar.clear();
            deferClearSession = true;
          }

          if (preConnectOk === true) {
            this.persistStateFile(
              deviceId,
              computeConsumed2faCodeHash(deviceId, effectiveTwoFaCode),
            );
            this.clearPending2faSession();
            const connected = ctrl.getVehicles().length > 0 ? true : await ctrl.connect();
            ensureNotStopped();
            this.initialized = Boolean(connected);
            return {
              status: this.initialized ? "connected" : "failed",
              deviceId,
              deviceRegistered: true,
              version: SUBARULINK_PORT_VERSION,
              message: "2FA code accepted and device registered!",
            };
          }

          if (preConnectOk === false) {
            return {
              status: "2fa_failed",
              deviceId,
              deviceRegistered: false,
              contactMethods: pendingMeta.contactMethods,
              message: "Submitted 2FA code was rejected by MySubaru.",
            };
          }
        }
      }

      let connected = await ctrl.connect();
      ensureNotStopped();
      if (deferClearSession) {
        this.clearPending2faSession();
      }

      if (!ctrl.deviceRegistered) {
        const contactMethods = usableContactMethods(ctrl.contactMethods);

        if (effectiveTwoFaCode) {
          if (!/^[0-9]{6}$/.test(effectiveTwoFaCode)) {
            return {
              status: "2fa_failed",
              deviceId,
              deviceRegistered: false,
              contactMethods,
              message: "2FA verification code must be 6 digits.",
            };
          }

          let ok: boolean;
          let failMsg = "Submitted 2FA code was rejected by MySubaru.";
          try {
            ok = await ctrl.submitAuthCode(effectiveTwoFaCode);
            ensureNotStopped();
          } catch (error) {
            if (isAbortError(error) || isSubaruError(error, InvalidCredentials)) {
              throw error;
            }
            if (isSubaruError(error, TwoFactorAcceptedPendingPropagation)) {
              this.persistStateFile(
                deviceId,
                computeConsumed2faCodeHash(deviceId, effectiveTwoFaCode),
              );
              this.clearPending2faSession();
              return {
                status: "failed",
                deviceId,
                deviceRegistered: false,
                message: error.message,
              };
            }
            ok = false;
            failMsg = `Failed to submit 2FA verification code: ${formatLogError(error)}`;
          }

          if (ok) {
            this.persistStateFile(
              deviceId,
              computeConsumed2faCodeHash(deviceId, effectiveTwoFaCode),
            );
            this.clearPending2faSession();
            connected = ctrl.getVehicles().length > 0 ? true : await ctrl.connect();
            ensureNotStopped();
            this.initialized = Boolean(connected);
            return {
              status: this.initialized ? "connected" : "failed",
              deviceId,
              deviceRegistered: true,
              version: SUBARULINK_PORT_VERSION,
              message: "2FA code accepted and device registered!",
            };
          }

          return {
            status: "2fa_failed",
            deviceId,
            deviceRegistered: false,
            contactMethods,
            message: failMsg,
          };
        }

        if (rawTwoFaMethod) {
          const resolvedMethod = resolveContactMethod(rawTwoFaMethod, contactMethods);
          if (!resolvedMethod) {
            this.clearPending2faSession();
            return {
              status: "2fa_request_failed",
              deviceId,
              deviceRegistered: false,
              contactMethods,
              requestedMethod: rawTwoFaMethod,
              message: `Invalid or unavailable 2FA contact method "${rawTwoFaMethod}".`,
            };
          }

          // Duplicate-restart guard (post-connect): avoid spamming MySubaru if a recent code
          // was already sent for this exact canonical method within the resend suppression window.
          const existingPending = this.readPending2faSessionPayload(username, country, deviceId);
          const nowSec = this.nowMs() / 1000;
          if (
            existingPending &&
            existingPending.requested_method === resolvedMethod &&
            nowSec - Number(existingPending.created_at || 0) < PENDING_2FA_RESEND_SUPPRESS_SECONDS
          ) {
            return {
              status: "2fa_pending",
              deviceId,
              deviceRegistered: false,
              contactMethods,
              requestedMethod: resolvedMethod,
              requestedDestination: String(contactMethods[resolvedMethod] ?? ""),
            };
          }

          let reqOk: boolean;
          try {
            reqOk = await ctrl.requestAuthCode(resolvedMethod);
            ensureNotStopped();
          } catch (error) {
            if (isAbortError(error)) {
              throw error;
            }
            this.clearPending2faSession();
            return {
              status: "2fa_request_failed",
              deviceId,
              deviceRegistered: false,
              contactMethods,
              requestedMethod: resolvedMethod,
              message: `Failed to request 2FA verification code via "${resolvedMethod}": ${formatLogError(error)}`,
            };
          }

          if (reqOk) {
            const sessionSaved = this.savePending2faSession(
              username,
              country,
              deviceId,
              resolvedMethod,
              contactMethods,
            );
            return {
              status: "2fa_code_sent",
              deviceId,
              deviceRegistered: false,
              contactMethods,
              requestedMethod: resolvedMethod,
              requestedDestination: String(contactMethods[resolvedMethod] ?? ""),
              sessionPersisted: sessionSaved,
            };
          }

          this.clearPending2faSession();
          return {
            status: "2fa_request_failed",
            deviceId,
            deviceRegistered: false,
            contactMethods,
            requestedMethod: resolvedMethod,
            message: `MySubaru rejected the 2FA verification code request for "${resolvedMethod}".`,
          };
        }

        // Empty contact method acts as reset / resend escape hatch
        this.clearPending2faSession();
        return {
          status: "2fa_required",
          deviceId,
          deviceRegistered: false,
          contactMethods,
        };
      }

      this.clearPending2faSession();
      ensureNotStopped();
      this.initialized = Boolean(connected);
      return {
        status: this.initialized ? "connected" : "failed",
        deviceId,
        deviceRegistered: true,
        version: SUBARULINK_PORT_VERSION,
      };
    });
  }

  /**
   * Starts the client, logs user-friendly status messages for Homebridge, and
   * indicates whether a failure is transient and worth retrying on a backoff timer.
   */
  public async startDetailed(): Promise<{ ready: boolean; retryable: boolean }> {
    try {
      const result = await this.initialize();

      if (result.status === "2fa_required") {
        this.log.warn(
          `MySubaru 2FA is required for Device ID ${maskIdentifier(result.deviceId)}. Available contact methods: ${this.formatContactMethods(result.contactMethods)}. Select "Email" or "SMS / Phone" under "2FA Contact Method" in plugin settings and restart Homebridge.`,
        );
        return { ready: false, retryable: false };
      }

      if (result.status === "2fa_request_failed") {
        this.log.error(
          `${result.message || "Failed to request MySubaru 2FA verification code."} Available contact methods: ${this.formatContactMethods(result.contactMethods)}. Select "Email" or "SMS / Phone" under "2FA Contact Method" in plugin settings and restart Homebridge.`,
        );
        return { ready: false, retryable: false };
      }

      if (result.status === "2fa_code_sent") {
        const dest = result.requestedDestination?.trim()
          ? ` (${result.requestedDestination.trim()})`
          : "";
        this.log.warn(
          `MySubaru 2FA verification code sent via "${result.requestedMethod ?? "unknown"}"${dest}. Enter the 6-digit code under "2FA 6-Digit Verification Code" in plugin settings and restart Homebridge promptly.`,
        );
        if (result.sessionPersisted === false) {
          this.log.warn(
            "Temporary 2FA session cookies could not be persisted to Homebridge storage; verification after restart will fall back to a fresh login.",
          );
        }
        return { ready: false, retryable: false };
      }

      if (result.status === "2fa_pending") {
        const dest = result.requestedDestination?.trim()
          ? ` (${result.requestedDestination.trim()})`
          : "";
        this.log.warn(
          `A MySubaru 2FA code was recently requested via "${result.requestedMethod ?? "unknown"}"${dest}. Enter the 6-digit code in plugin settings and restart. To request a fresh code, set "2FA Contact Method" to "Not Set (Default)", restart, then re-select Email or SMS.`,
        );
        return { ready: false, retryable: false };
      }

      if (result.status === "2fa_failed") {
        const methodsText = this.formatContactMethods(result.contactMethods);
        const suffix =
          methodsText !== "(none)" ? ` Available contact methods: ${methodsText}.` : "";
        this.log.error(
          `${result.message || "2FA verification failed."}${suffix} Fix any typo in "2FA 6-Digit Verification Code" and restart, or set "2FA Contact Method" to "Not Set (Default)" and restart to request a fresh code.`,
        );
        return { ready: false, retryable: false };
      }

      if (result.status !== "connected") {
        this.log.error(result.message || "Failed to connect to MySubaru API.");
        return {
          ready: false,
          retryable: !result.message?.includes("did not propagate"),
        };
      }

      this.log.info(
        `Connected to MySubaru API (v${result.version ?? SUBARULINK_PORT_VERSION}, Device ID: ${maskIdentifier(result.deviceId)})`,
      );
      return { ready: true, retryable: false };
    } catch (error) {
      if (isAbortError(error) && this.stopping) {
        this.log.debug("MySubaru startup aborted during Homebridge shutdown.");
        return { ready: false, retryable: false };
      }
      this.log.error(`Failed to initialize MySubaru client: ${formatLogError(error)}`);
      const retryable = !(
        isSubaruError(error, InvalidCredentials) ||
        isSubaruError(error, IncompleteCredentials) ||
        isSubaruError(error, InvalidPIN) ||
        isSubaruError(error, PINLockoutProtect) ||
        isSubaruError(error, VehicleNotSupported)
      );
      return { ready: false, retryable };
    }
  }

  /**
   * Starts the client and logs user-friendly status messages for Homebridge.
   */
  public async start(): Promise<boolean> {
    return (await this.startDetailed()).ready;
  }

  /**
   * Interactive 2FA helper used by `scripts/interactive-auth.mjs`.
   */
  public async request2fa(contactMethodInput: string): Promise<{
    success: boolean;
    contactMethod: string;
    destination?: string;
    contactMethods: Record<string, string>;
    message?: string;
  }> {
    if (!this.ctrl) {
      throw new SubaruException("Controller not initialized");
    }
    const contactMethods = usableContactMethods(this.ctrl.contactMethods);
    const resolved = resolveContactMethod(contactMethodInput, contactMethods);
    if (!resolved) {
      this.clearPending2faSession();
      return {
        success: false,
        contactMethod: contactMethodInput,
        contactMethods,
        message: `Invalid or unavailable 2FA contact method "${contactMethodInput}".`,
      };
    }

    try {
      const ok = await this.ctrl.requestAuthCode(resolved);
      if (ok) {
        return {
          success: true,
          contactMethod: resolved,
          destination: String(contactMethods[resolved] ?? ""),
          contactMethods,
        };
      }
      this.clearPending2faSession();
      return {
        success: false,
        contactMethod: resolved,
        contactMethods,
        message: `MySubaru rejected the 2FA verification code request for "${resolved}".`,
      };
    } catch (error) {
      this.clearPending2faSession();
      return {
        success: false,
        contactMethod: resolved,
        contactMethods,
        message: `Failed to request 2FA verification code via "${resolved}": ${formatLogError(error)}`,
      };
    }
  }

  /**
   * Interactive 2FA helper used by `scripts/interactive-auth.mjs`.
   */
  public async submit2fa(codeInput: string): Promise<{
    success: boolean;
    deviceRegistered: boolean;
    message?: string;
  }> {
    if (!this.ctrl) {
      throw new SubaruException("Controller not initialized");
    }
    const code = String(codeInput ?? "").trim();
    if (!/^[0-9]{6}$/.test(code)) {
      return {
        success: false,
        deviceRegistered: false,
        message: "2FA verification code must be 6 digits.",
      };
    }

    try {
      const ok = await this.ctrl.submitAuthCode(code);
      if (ok) {
        const deviceId = this.resolveDeviceId();
        this.persistStateFile(deviceId, computeConsumed2faCodeHash(deviceId, code));
        this.clearPending2faSession();
        const connected = this.ctrl.getVehicles().length > 0 ? true : await this.ctrl.connect();
        this.initialized = Boolean(connected);
        return {
          success: true,
          deviceRegistered: this.ctrl.deviceRegistered,
        };
      }
      return {
        success: false,
        deviceRegistered: false,
        message: "Submitted 2FA code was rejected by MySubaru.",
      };
    } catch (error) {
      return {
        success: false,
        deviceRegistered: false,
        message: `Failed to submit 2FA verification code: ${formatLogError(error)}`,
      };
    }
  }

  private ensureReady(): Controller {
    if (this.stopping) {
      throw new SubaruException("SubaruClient is shutting down");
    }
    if (!this.ctrl || !this.initialized) {
      throw new SubaruException("MySubaru controller is not initialized");
    }
    return this.ctrl;
  }

  private async callWithReconnectRetry<T>(fn: () => Promise<T>): Promise<T> {
    const epochBefore = this.ctrl?.getSessionEpoch();
    try {
      return await fn();
    } catch (error) {
      if (this.ctrl && !this.stopping && isTransientAuthOrGatewayError(error)) {
        this.log.debug(
          `Transient MySubaru session/gateway error (${formatLogError(error)}); resetting session and retrying once...`,
        );
        await this.ctrl.resetSessionIfEpoch(epochBefore);
        return await fn();
      }
      throw error;
    }
  }

  public async discoverVehicles(): Promise<Array<DiscoveredVehicle>> {
    const ctrl = this.ensureReady();
    const vins = ctrl.getVehicles();
    const vehicles: Array<DiscoveredVehicle> = [];

    for (const vin of vins) {
      const hasRes = ctrl.getResStatus(vin);
      const isEv = ctrl.getEvStatus(vin);
      let presets: Array<string> = [];
      if (hasRes || isEv) {
        try {
          presets = await ctrl.listClimatePresetNames(vin);
        } catch {
          presets = ["Full Heat", "Full Cool", "Auto"];
        }
      }

      vehicles.push({
        vin,
        name: ctrl.vinToName(vin) || `Subaru ${vin.slice(-6)}`,
        model_year: ctrl.getModelYear(vin) || "2024",
        model_name: ctrl.getModelName(vin) || "Subaru",
        api_gen: ctrl.getApiGen(vin) || "g2",
        is_ev: isEv,
        has_remote: ctrl.getRemoteStatus(vin),
        has_res: hasRes,
        has_safety: ctrl.getSafetyStatus(vin),
        has_subscription: ctrl.getSubscriptionStatus(vin),
        has_tpms: ctrl.hasTpms(vin),
        has_sunroof: ctrl.hasSunroof(vin),
        climate_presets: presets,
      });
    }

    return vehicles;
  }

  private extractRawFallbacks(
    ctrl: Controller,
    vin: string,
  ): { externalTempC: number | null; batteryVoltage: number | null } {
    const result: { externalTempC: number | null; batteryVoltage: number | null } = {
      externalTempC: null,
      batteryVoltage: null,
    };

    const rawApi = ctrl.getRawData(vin);
    const condRes = asRecord(asRecord(rawApi.condition?.data).result);
    const vsData = asRecord(rawApi.vehicleStatus?.data);

    const validTempC = (raw: unknown): number | null => {
      const val = toFiniteNumber(firstValid(raw));
      if (val !== null && val !== -64 && val >= -60 && val <= 85) {
        return Math.round(val * 10) / 10;
      }
      return null;
    };

    let tempC = validTempC(condRes.externalTemp) ?? validTempC(vsData.externalTemp);
    if (tempC === null) {
      const tempF = toFiniteNumber(
        firstValid(condRes.externalTempFahrenheit, vsData.externalTempFahrenheit),
      );
      if (tempF !== null && tempF >= -80 && tempF <= 160) {
        tempC = Math.round((((tempF - 32) * 5) / 9) * 10) / 10;
      }
    }
    result.externalTempC = tempC;

    const battV = toFiniteNumber(firstValid(condRes.batteryVoltage, vsData.batteryVoltage));
    if (battV !== null && battV >= 5 && battV <= 20) {
      result.batteryVoltage = Math.round(battV * 100) / 100;
    }

    return result;
  }

  private extractBinaryMap(
    status: SubaruWireRecord,
    specs: ReadonlyArray<readonly [string, string]>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [statusKey, friendly] of specs) {
      const str = toScalarString(status[statusKey]);
      if (str !== null) {
        const norm = str.trim().toUpperCase();
        if (norm && !BAD_BINARY_VALUES.has(norm)) {
          out[friendly] = norm;
        }
      }
    }
    return out;
  }

  private extractVehicleTelemetry(
    ctrl: Controller,
    vin: string,
    info: VehicleInfo,
    presets: Array<string>,
  ): VehicleTelemetry {
    const status = info.vehicle_status ?? {};

    const doors = this.extractBinaryMap(status, [
      [sc.DOOR_FRONT_LEFT_POSITION, "front_left_door"],
      [sc.DOOR_FRONT_RIGHT_POSITION, "front_right_door"],
      [sc.DOOR_REAR_LEFT_POSITION, "rear_left_door"],
      [sc.DOOR_REAR_RIGHT_POSITION, "rear_right_door"],
      [sc.DOOR_BOOT_POSITION, "boot"],
      [sc.DOOR_ENGINE_HOOD_POSITION, "hood"],
    ]);

    const windows = this.extractBinaryMap(status, [
      [sc.WINDOW_FRONT_LEFT_STATUS, "front_left_window"],
      [sc.WINDOW_FRONT_RIGHT_STATUS, "front_right_window"],
      [sc.WINDOW_REAR_LEFT_STATUS, "rear_left_window"],
      [sc.WINDOW_REAR_RIGHT_STATUS, "rear_right_window"],
      [sc.WINDOW_SUNROOF_STATUS, "sunroof"],
    ]);

    const locks = this.extractBinaryMap(status, [
      [sc.LOCK_FRONT_LEFT_STATUS, "front_left_lock"],
      [sc.LOCK_FRONT_RIGHT_STATUS, "front_right_lock"],
      [sc.LOCK_REAR_LEFT_STATUS, "rear_left_lock"],
      [sc.LOCK_REAR_RIGHT_STATUS, "rear_right_lock"],
      [sc.LOCK_BOOT_STATUS, "boot_lock"],
    ]);

    const odometerNum = toFiniteNumber(firstValid(status[sc.ODOMETER]));
    const odometer =
      odometerNum !== null && Number.isInteger(odometerNum) ? odometerNum : odometerNum;

    const rawFallbacks = this.extractRawFallbacks(ctrl, vin);
    const parsedTemp = toFiniteNumber(firstValid(status.EXTERNAL_TEMP, status.external_temp));
    const externalTemp =
      parsedTemp !== null && parsedTemp !== -64 && parsedTemp >= -60 && parsedTemp <= 85
        ? Math.round(parsedTemp * 10) / 10
        : rawFallbacks.externalTempC;

    const parsedBatt = toFiniteNumber(firstValid(status.BATTERY_VOLTAGE, status.battery_voltage));
    const batteryVoltage = parsedBatt !== null ? parsedBatt : rawFallbacks.batteryVoltage;

    const evPlugRaw = firstValid(status[sc.EV_IS_PLUGGED_IN]);
    const evPlugState =
      typeof evPlugRaw === "boolean" || typeof evPlugRaw === "string" ? evPlugRaw : null;

    const evChargerRaw = firstValid(status[sc.EV_CHARGER_STATE_TYPE]);
    const vehicleStateRaw = firstValid(status[sc.VEHICLE_STATE]);

    return {
      vin,
      odometer,
      dist_to_empty: toFiniteNumber(firstValid(status[sc.DIST_TO_EMPTY])),
      avg_fuel: toFiniteNumber(firstValid(status[sc.AVG_FUEL_CONSUMPTION])),
      remaining_fuel_percent: toFiniteNumber(firstValid(status[sc.REMAINING_FUEL_PERCENT])),
      battery_voltage: batteryVoltage,
      external_temp: externalTemp,
      vehicle_state: toScalarString(vehicleStateRaw),
      ev_charge_percent: toFiniteNumber(firstValid(status[sc.EV_STATE_OF_CHARGE_PERCENT])),
      ev_plug_state: evPlugState,
      ev_charger_state: toScalarString(evChargerRaw),
      doors,
      windows,
      locks,
      climate_presets: presets,
      raw: {},
    };
  }

  public async getTelemetry(
    vin: string,
    options: { wake?: boolean; force?: boolean } = {},
  ): Promise<VehicleTelemetry | null> {
    const ctrl = this.ensureReady();
    const upper = vin.toUpperCase();
    const wake = Boolean(options.wake);
    const force = Boolean(options.force);

    if (wake) {
      await ctrl.update(upper, true);
      await this.callWithReconnectRetry(() => ctrl.fetch(upper, true));
    } else if (force) {
      await this.callWithReconnectRetry(() => ctrl.fetch(upper, true));
    } else {
      const fetched = await this.callWithReconnectRetry(() => ctrl.fetch(upper, false));
      if (!fetched) {
        return null;
      }
    }

    const info = await ctrl.getData(upper);
    let presets: Array<string> = [];
    if (ctrl.getResStatus(upper) || ctrl.getEvStatus(upper)) {
      try {
        presets = await ctrl.listClimatePresetNames(upper);
      } catch {
        presets = [];
      }
    }

    return this.extractVehicleTelemetry(ctrl, upper, info, presets);
  }

  public async executeCommand(
    vin: string,
    command: SubaruRemoteCommand,
    args: SubaruCommandArgs = {},
  ): Promise<boolean> {
    const ctrl = this.ensureReady();
    const upper = vin.toUpperCase();
    this.activeCommands++;

    try {
      if (ctrl.invalidPinEntered()) {
        const newPin = toScalarString(args.pin) ?? this.config.pin ?? "";
        if (newPin) {
          ctrl.updateSavedPin(newPin);
        }
      }

      switch (command) {
        case "lock":
          return await ctrl.lock(upper);
        case "unlock": {
          const doorMode = (toScalarString(args.door) ?? "ALL_DOORS").toUpperCase();
          const doorMap: Record<string, string> = {
            ALL_DOORS: sc.ALL_DOORS,
            DRIVERS_DOOR: sc.DRIVERS_DOOR,
            TAILGATE_DOOR: sc.TAILGATE_DOOR,
          };
          const targetDoor = doorMap[doorMode] ?? sc.ALL_DOORS;
          return await ctrl.unlock(upper, targetDoor);
        }
        case "remote_start": {
          const presetReq = (toScalarString(args.preset) ?? "Full Heat").trim();
          const available = await this.callWithReconnectRetry(() =>
            ctrl.listClimatePresetNames(upper),
          );
          const canonical =
            available.find((p) => p.toLowerCase() === presetReq.toLowerCase()) ?? presetReq;
          return await ctrl.remoteStart(upper, canonical);
        }
        case "remote_stop":
          return await ctrl.remoteStop(upper);
        case "horn":
          return await ctrl.horn(upper);
        case "horn_stop":
          return await ctrl.hornStop(upper);
        case "lights":
          return await ctrl.lights(upper);
        case "lights_stop":
          return await ctrl.lightsStop(upper);
        case "charge_start":
          return await ctrl.chargeStart(upper);
        case "update": {
          const ok = await ctrl.update(upper, true);
          if (ok) {
            await this.callWithReconnectRetry(() => ctrl.fetch(upper, true));
          }
          return ok;
        }
        case "fetch":
          return await this.callWithReconnectRetry(() => ctrl.fetch(upper, true));
        default:
          throw new SubaruException(`Unsupported command: ${String(command)}`);
      }
    } finally {
      this.activeCommands = Math.max(0, this.activeCommands - 1);
    }
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    this.initialized = false;
    this.abortController.abort();
    this.ctrl = null;
    this.cookieJar = null;
  }
}
