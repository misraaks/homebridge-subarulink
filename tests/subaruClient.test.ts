import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { formatLogError } from "../src/settings";
import {
  computeConsumed2faCodeHash,
  resolveContactMethod,
  SubaruClient,
} from "../src/subaruClient";
import type { FetchLike, SubaruWireRecord } from "../src/subarulink";
import { apiConst, sc } from "../src/subarulink";
import {
  createSilentLogger,
  getHeaderRecord,
  instantSleep,
  makeResponse,
  parseJsonObject,
} from "./helpers";

const FIXED_NOW_MS = () => 1_800_000_000_000;

interface MockBackendOptions {
  registered?: boolean;
  rejectCodeRequest?: boolean;
  networkOutage?: boolean;
  stale2faSession?: boolean;
  slowFetchMs?: number;
  transient401Once?: boolean;
  perm401?: boolean;
}

interface MockEvent {
  type: string;
  method?: string | null;
  code?: string | null;
  hasJsess?: boolean;
  connectedBefore?: boolean;
  vin?: string | null;
  pathname?: string;
  body?: SubaruWireRecord;
}

function createMockBackend(opts: MockBackendOptions = {}) {
  const state = {
    registered: opts.registered ?? false,
    rejectCodeRequest: opts.rejectCodeRequest ?? false,
    networkOutage: opts.networkOutage ?? false,
    stale2faSession: opts.stale2faSession ?? false,
    slowFetchMs: opts.slowFetchMs ?? 0,
    transient401Once: opts.transient401Once ?? false,
    perm401: opts.perm401 ?? false,
    events: [] as Array<MockEvent>,
    connectCalled: false,
  };

  const fetchImpl: FetchLike = async (urlStr, init = {}) => {
    const u = new URL(urlStr);
    const headers = getHeaderRecord(init.headers);
    const cookieHdr = headers.Cookie || "";

    if (state.networkOutage) {
      throw new TypeError("fetch failed: ENOTFOUND");
    }

    if (u.pathname.endsWith("/login.json")) {
      state.connectCalled = true;
      state.events.push({ type: "login" });
      if (state.perm401) {
        return makeResponse("<!DOCTYPE html><html><body><h1>Oops! AdminPortal</h1></body></html>", {
          status: 401,
        });
      }
      return makeResponse(
        {
          success: true,
          data: {
            deviceRegistered: state.registered,
            vehicles: [{ vin: "JF2BTANC0R0000001" }, { vin: "JF2GTAPC0P0000002" }],
          },
        },
        {
          headers: {
            "set-cookie": "JSESSIONID=SYNTHETIC_2FA_TOKEN_001; Path=/; Secure; HttpOnly",
          },
        },
      );
    }

    if (u.pathname.endsWith("/selectVehicle.json")) {
      const vin = u.searchParams.get("vin");
      state.events.push({ type: "select", vin });
      const isEv = vin === "JF2GTAPC0P0000002";
      return makeResponse({
        success: true,
        data: {
          vin,
          nickname: isEv ? "Crosstrek PHEV" : "Outback XT",
          modelYear: isEv ? "2024" : "2025",
          modelName: isEv ? "Crosstrek Hybrid" : "Outback",
          features: isEv
            ? ["g2", "PHEV", "RES", "TPMS_MIL", "PANMRF_ES"]
            : ["g3", "RES", "TPMS_MIL", "PANMRF_ES", "RHSF"],
          subscriptionFeatures: ["REMOTE", "SAFETY"],
          subscriptionStatus: "ACTIVE",
        },
      });
    }

    if (u.pathname.endsWith("/twoStepAuthContacts.json")) {
      return makeResponse({
        success: true,
        data: {
          userName: "u***@example.com",
          phone: "***-***-1234",
          secondaryPhone: null,
        },
      });
    }

    if (u.pathname.endsWith("/twoStepAuthSendVerification.json")) {
      const method = u.searchParams.get("contactMethod");
      state.events.push({ type: "request_2fa", method });
      if (state.rejectCodeRequest) {
        return makeResponse({ success: false });
      }
      return makeResponse({ success: true });
    }

    if (u.pathname.endsWith("/twoStepAuthVerify.json")) {
      const code = u.searchParams.get("verificationCode");
      const hasJsess = cookieHdr.includes("JSESSIONID=SYNTHETIC_2FA_TOKEN_001");
      state.events.push({
        type: "submit_2fa",
        code,
        hasJsess,
        connectedBefore: state.connectCalled,
      });
      if (state.stale2faSession && !state.connectCalled) {
        return makeResponse("<!DOCTYPE html><html><body><h1>Session Expired</h1></body></html>", {
          status: 401,
        });
      }
      if (code === "654321") {
        state.registered = true;
        return makeResponse({ success: true });
      }
      return makeResponse({ success: false });
    }

    if (u.pathname.endsWith("/validateSession.json")) {
      if (state.transient401Once) {
        state.transient401Once = false;
        return makeResponse("<!DOCTYPE html><html><body><h1>Oops!</h1></body></html>", {
          status: 401,
        });
      }
      if (state.perm401) {
        return makeResponse("<!DOCTYPE html><html><body><h1>Oops! AdminPortal</h1></body></html>", {
          status: 401,
        });
      }
      return makeResponse({ success: true });
    }

    if (u.pathname.endsWith("/vehicleStatus.json")) {
      if (state.slowFetchMs > 0) {
        await new Promise((r) => {
          setTimeout(r, state.slowFetchMs);
        });
      }
      const lastSel = [...state.events].reverse().find((e) => e.type === "select");
      const isEv = lastSel?.vin === "JF2GTAPC0P0000002";
      return makeResponse({
        success: true,
        data: {
          odometerValue: isEv ? 0 : 12_450,
          distanceToEmptyFuelMiles10s: isEv ? 0 : 310,
          avgFuelConsumptionMpg: isEv ? "16383" : 27.4,
          vehicleStateType: "IGNITION_OFF",
          eventDateStr: "2026-10-29T12:00+0000",
        },
      });
    }

    if (u.pathname.endsWith("/condition/execute.json")) {
      const lastSel = [...state.events].reverse().find((e) => e.type === "select");
      const isEv = lastSel?.vin === "JF2GTAPC0P0000002";
      return makeResponse({
        success: true,
        data: {
          result: {
            doorFrontLeftPosition: "OPEN",
            doorFrontRightPosition: "CLOSED",
            doorRearLeftPosition: "CLOSED",
            doorRearRightPosition: "CLOSED",
            doorBootPosition: "CLOSED",
            doorEngineHoodPosition: "NOT_EQUIPPED",
            windowFrontLeftStatus: "CLOSE",
            windowSunroofStatus: "TILT",
            windowRearLeftStatus: "UNKNOWN",
            doorFrontLeftLockStatus: isEv ? "LOCKED" : "UNLOCKED",
            doorFrontRightLockStatus: "LOCKED",
            evStateOfChargePercent: isEv ? 0 : null,
            evChargerStateType: isEv ? "CHARGING" : null,
            externalTempFahrenheit: 68.0,
            batteryVoltage: "12.6",
            lastUpdatedTime: "2026-10-29T12:00:00.000+0000",
          },
        },
      });
    }

    if (u.pathname.endsWith("/climatePresetSettings/fetch.json")) {
      return makeResponse({
        success: true,
        data: [
          JSON.stringify({ name: "Full Heat", vehicleType: "gas" }),
          JSON.stringify({ name: "Winter Defrost", vehicleType: "gas" }),
          JSON.stringify({ name: "Full Heat", vehicleType: "phev" }),
        ],
      });
    }

    if (u.pathname.endsWith("/remoteEngineStartSettings/fetch.json")) {
      return makeResponse({ success: true, data: null });
    }

    if (u.pathname.endsWith("/remoteEngineQuickStartSettings/save.json")) {
      return makeResponse({ success: true });
    }

    if (
      u.pathname.endsWith("/lock/execute.json") ||
      u.pathname.endsWith("/unlock/execute.json") ||
      u.pathname.endsWith("/engineStart/execute.json") ||
      u.pathname.endsWith("/engineStop/execute.json")
    ) {
      const body = typeof init.body === "string" ? parseJsonObject(init.body) : {};
      state.events.push({ type: "cmd", pathname: u.pathname, body });
      return makeResponse({ success: true, data: { serviceRequestId: "REQ-1" } });
    }

    if (u.pathname.endsWith("/remoteService/status.json")) {
      return makeResponse({
        success: true,
        data: { remoteServiceState: "finished", success: true },
      });
    }

    throw new Error(`Unhandled mock URL: ${urlStr}`);
  };

  return { state, fetchImpl };
}

describe("SubaruClient 2FA, persistence, telemetry & retries", () => {
  let tmpDir: string;
  let sessionFilePath: string;
  let stateFilePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-subarulink-client-test-"));
    sessionFilePath = path.join(tmpDir, "subarulink", "2fa-session.json");
    stateFilePath = path.join(tmpDir, "subarulink", "subarulink.cfg");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves contact methods deterministically and keeps storage paths scoped", () => {
    const methods = {
      altEmail: "alt@example.com",
      userName: "primary@example.com",
      mobileBackup: "555-000-0000",
      phone: "***-***-1234",
      secondaryPhone: null,
      blank: "   ",
    };
    expect(resolveContactMethod("email", methods)).toBe("userName");
    expect(resolveContactMethod("sms", methods)).toBe("phone");
    expect(resolveContactMethod("userName", methods)).toBe("userName");
    expect(resolveContactMethod("USERNAME", methods)).toBe("userName");
    expect(resolveContactMethod("PHONE", methods)).toBe("phone");
    expect(resolveContactMethod("secondaryPhone", methods)).toBeNull();
    expect(resolveContactMethod("blank", methods)).toBeNull();
    expect(resolveContactMethod("not-a-valid-option", methods)).toBeNull();
    expect(resolveContactMethod("sms", { userName: "u***@example.com", phone: null })).toBeNull();
    expect(resolveContactMethod("email", { email1: "a@b.com", email2: "c@d.com" })).toBeNull();

    const pathCheck = new SubaruClient(
      createSilentLogger(),
      { platform: "SubaruLink", name: "SubaruLink" },
      tmpDir,
    );
    expect(pathCheck.stateFilePath).toBe(stateFilePath);
    expect(pathCheck.twoFactorSessionFilePath).toBe(sessionFilePath);
  });

  it("rejects unmatched or server-rejected 2FA contact methods cleanly", async () => {
    const logger = createSilentLogger();
    const { fetchImpl } = createMockBackend({ registered: false });
    const client = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "not-a-valid-option",
      },
      tmpDir,
      { fetchImpl, sleepImpl: instantSleep },
    );
    expect(await client.start()).toBe(false);
    await client.stop();
    expect(
      logger.logs.some((l) => l.level === "error" && l.msg.includes("not-a-valid-option")),
    ).toBe(true);
    expect(logger.logs.some((l) => l.msg.includes("verification code sent"))).toBe(false);
    expect(logger.logs.some((l) => l.msg.includes("secondaryPhone"))).toBe(false);
    expect(fs.existsSync(sessionFilePath)).toBe(false);

    const logger2 = createSilentLogger();
    const bRej = createMockBackend({ registered: false, rejectCodeRequest: true });
    const cRej = new SubaruClient(
      logger2,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
      },
      tmpDir,
      { fetchImpl: bRej.fetchImpl, sleepImpl: instantSleep },
    );
    expect(await cRej.start()).toBe(false);
    await cRej.stop();
    expect(logger2.logs.some((l) => l.level === "error" && l.msg.includes("rejected"))).toBe(true);
    expect(fs.existsSync(sessionFilePath)).toBe(false);
  });

  it("completes full 8-step 2FA restart lifecycle, duplicate-restart guard, and consumed-hash revocation", async () => {
    const fixedNow = FIXED_NOW_MS;
    const logger = createSilentLogger();

    // Step 1: Request code via dropdown "email"
    const b1 = createMockBackend({ registered: false });
    const c1 = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
      },
      tmpDir,
      { fetchImpl: b1.fetchImpl, sleepImpl: instantSleep, nowMs: fixedNow },
    );
    expect(await c1.start()).toBe(false);
    await c1.stop();
    expect(
      logger.logs.some((l) => l.level === "warn" && l.msg.includes('sent via "userName"')),
    ).toBe(true);
    expect(fs.existsSync(sessionFilePath)).toBe(true);
    expect(fs.statSync(sessionFilePath).mode & 0o777).toBe(0o600);
    const savedSess = parseJsonObject(fs.readFileSync(sessionFilePath, "utf8"));
    expect(savedSess.requested_method).toBe("userName");
    expect(Number(savedSess.created_at)).toBeLessThan(2_000_000_000);

    // Step 2: Back-to-back restart with same method suppressed by duplicate-restart guard
    logger.logs.length = 0;
    const bDup = createMockBackend({ registered: false });
    const cDup = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
      },
      tmpDir,
      { fetchImpl: bDup.fetchImpl, sleepImpl: instantSleep, nowMs: () => fixedNow() + 60_000 },
    );
    expect(await cDup.start()).toBe(false);
    await cDup.stop();
    expect(bDup.state.events.filter((e) => e.type === "request_2fa")).toHaveLength(0);
    expect(
      logger.logs.some((l) => l.level === "warn" && l.msg.includes("recently requested")),
    ).toBe(true);

    // Step 3: Non-6-digit typo preserves session with 0 network calls
    logger.logs.length = 0;
    const bTypo = createMockBackend({ registered: false });
    const cTypo = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
        twoFactorCode: "12345",
      },
      tmpDir,
      { fetchImpl: bTypo.fetchImpl, sleepImpl: instantSleep, nowMs: () => fixedNow() + 90_000 },
    );
    expect(await cTypo.start()).toBe(false);
    await cTypo.stop();
    expect(bTypo.state.events).toHaveLength(0);
    expect(fs.existsSync(sessionFilePath)).toBe(true);

    // Step 4: Wrong 6-digit code tries pre-connect once with JSESSIONID and preserves session
    logger.logs.length = 0;
    const bWrong = createMockBackend({ registered: false });
    const cWrong = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
        twoFactorCode: "000000",
      },
      tmpDir,
      { fetchImpl: bWrong.fetchImpl, sleepImpl: instantSleep, nowMs: () => fixedNow() + 120_000 },
    );
    expect(await cWrong.start()).toBe(false);
    await cWrong.stop();
    const wrongSubmits = bWrong.state.events.filter((e) => e.type === "submit_2fa");
    expect(wrongSubmits).toHaveLength(1);
    expect(wrongSubmits[0]?.connectedBefore).toBe(false);
    expect(wrongSubmits[0]?.hasJsess).toBe(true);
    expect(bWrong.state.events.filter((e) => e.type === "login")).toHaveLength(0);
    expect(fs.existsSync(sessionFilePath)).toBe(true);

    // Step 5: Valid 6-digit code succeeds pre-connect, removes 2fa-session.json, saves consumed hash
    logger.logs.length = 0;
    const bOk = createMockBackend({ registered: false });
    const cOk = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
        twoFactorCode: "654321",
      },
      tmpDir,
      { fetchImpl: bOk.fetchImpl, sleepImpl: instantSleep, nowMs: () => fixedNow() + 150_000 },
    );
    expect(await cOk.start()).toBe(true);
    expect(await cOk.discoverVehicles()).toHaveLength(2);
    await cOk.stop();
    expect(fs.existsSync(sessionFilePath)).toBe(false);
    const cfgAfter2fa = parseJsonObject(fs.readFileSync(stateFilePath, "utf8"));
    expect(cfgAfter2fa.consumed_2fa_code_hash).toBe(
      computeConsumed2faCodeHash(Number(cfgAfter2fa.device_id), "654321"),
    );
    expect(logger.logs.some((l) => l.msg.includes("SYNTHETIC_2FA_TOKEN_001"))).toBe(false);

    // Step 6: Restart with leftover 2FA fields connects cleanly with 0 warnings
    logger.logs.length = 0;
    const bLeftover = createMockBackend({ registered: true });
    const cLeftover = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
        twoFactorCode: "654321",
      },
      tmpDir,
      {
        fetchImpl: bLeftover.fetchImpl,
        sleepImpl: instantSleep,
        nowMs: () => fixedNow() + 200_000,
      },
    );
    expect(await cLeftover.start()).toBe(true);
    await cLeftover.stop();
    expect(logger.logs.filter((l) => l.level === "warn")).toHaveLength(0);
    expect(bLeftover.state.events.filter((e) => e.type === "submit_2fa")).toHaveLength(0);
    const cfgPreserved = parseJsonObject(fs.readFileSync(stateFilePath, "utf8"));
    expect(cfgPreserved.consumed_2fa_code_hash).toBe(cfgAfter2fa.consumed_2fa_code_hash);

    // Step 7: Device revoked with leftover code -> consumed hash blocks stale submit and requests fresh code
    logger.logs.length = 0;
    const bRevoked = createMockBackend({ registered: false });
    const cRevoked = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
        twoFactorCode: "654321",
      },
      tmpDir,
      { fetchImpl: bRevoked.fetchImpl, sleepImpl: instantSleep, nowMs: () => fixedNow() + 300_000 },
    );
    expect(await cRevoked.start()).toBe(false);
    await cRevoked.stop();
    expect(bRevoked.state.events.filter((e) => e.type === "submit_2fa")).toHaveLength(0);
    expect(bRevoked.state.events.filter((e) => e.type === "request_2fa")).toHaveLength(1);
    expect(fs.existsSync(sessionFilePath)).toBe(true);

    // Step 8: Revoked device restarts again while fresh 2fa-session.json exists -> consumed check runs before pre-connect
    const bRevoked2 = createMockBackend({ registered: false });
    const cRevoked2 = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
        twoFactorCode: "654321",
      },
      tmpDir,
      {
        fetchImpl: bRevoked2.fetchImpl,
        sleepImpl: instantSleep,
        nowMs: () => fixedNow() + 330_000,
      },
    );
    expect(await cRevoked2.start()).toBe(false);
    await cRevoked2.stop();
    expect(bRevoked2.state.events.filter((e) => e.type === "submit_2fa")).toHaveLength(0);
  });

  it("handles startup outage, stale 401 fallback, propagation timeout, pre-connect InvalidCredentials, and interactive API", async () => {
    const logger = createSilentLogger();

    const bReq = createMockBackend({ registered: false });
    const cReq = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "sms",
      },
      tmpDir,
      { fetchImpl: bReq.fetchImpl, sleepImpl: instantSleep },
    );
    expect(await cReq.start()).toBe(false);
    await cReq.stop();
    expect(fs.existsSync(sessionFilePath)).toBe(true);

    // Outage preserves 2fa-session.json
    const bOut = createMockBackend({ registered: false, networkOutage: true });
    const cOut = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorCode: "654321",
      },
      tmpDir,
      { fetchImpl: bOut.fetchImpl, sleepImpl: instantSleep },
    );
    expect(await cOut.start()).toBe(false);
    await cOut.stop();
    expect(fs.existsSync(sessionFilePath)).toBe(true);

    // Stale 401 session falls back to connect() -> submitAuthCode()
    const bStale = createMockBackend({ registered: false, stale2faSession: true });
    const cStale = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorCode: "654321",
      },
      tmpDir,
      { fetchImpl: bStale.fetchImpl, sleepImpl: instantSleep },
    );
    expect(await cStale.start()).toBe(true);
    await cStale.stop();
    expect(fs.existsSync(sessionFilePath)).toBe(false);

    // Propagation timeout persists consumed hash and never re-submits OTP
    fs.rmSync(sessionFilePath, { force: true });
    fs.rmSync(stateFilePath, { force: true });
    let propVerifyCount = 0;
    const propClient = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        deviceId: 1_730_009_999,
        twoFactorCode: "654321",
      },
      tmpDir,
      {
        fetchImpl: async (urlStr) => {
          const u = new URL(urlStr);
          if (u.pathname.endsWith("/login.json")) {
            return makeResponse({ success: true, data: { deviceRegistered: false, vehicles: [] } });
          }
          if (u.pathname.endsWith("/twoStepAuthVerify.json")) {
            propVerifyCount++;
            return makeResponse({ success: true });
          }
          return makeResponse({ success: true, data: {} });
        },
        sleepImpl: instantSleep,
      },
    );
    expect(await propClient.start()).toBe(false);
    expect(propVerifyCount).toBe(1);
    const savedCfg = parseJsonObject(fs.readFileSync(stateFilePath, "utf8"));
    expect(savedCfg.consumed_2fa_code_hash).toBe(
      computeConsumed2faCodeHash(1_730_009_999, "654321"),
    );
    await propClient.stop();

    // Pre-connect 2FA InvalidCredentials during propagation poll does not double login attempts
    fs.rmSync(sessionFilePath, { force: true });
    fs.rmSync(stateFilePath, { force: true });
    const bBadPwd = createMockBackend({ registered: false });
    const cPrep = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
        twoFactorContactMethod: "email",
      },
      tmpDir,
      { fetchImpl: bBadPwd.fetchImpl, sleepImpl: instantSleep },
    );
    await cPrep.start();
    await cPrep.stop();
    let badPwdLoginCount = 0;
    const cBadPwd = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "wrong",
        pin: "1234",
        twoFactorCode: "654321",
      },
      tmpDir,
      {
        fetchImpl: async (urlStr) => {
          const u = new URL(urlStr);
          if (u.pathname.endsWith("/twoStepAuthVerify.json")) {
            return makeResponse({ success: true });
          }
          if (u.pathname.endsWith("/login.json")) {
            badPwdLoginCount++;
            return makeResponse({
              success: false,
              errorCode: apiConst.API_ERROR_INVALID_CREDENTIALS,
            });
          }
          return makeResponse({ success: true });
        },
        sleepImpl: instantSleep,
      },
    );
    const badPwdRes = await cBadPwd.startDetailed();
    expect(badPwdRes.ready).toBe(false);
    expect(badPwdRes.retryable).toBe(false);
    expect(badPwdLoginCount).toBe(1);
    await cBadPwd.stop();

    // Interactive initialize() / request2fa() / submit2fa()
    fs.rmSync(sessionFilePath, { force: true });
    fs.rmSync(stateFilePath, { force: true });
    const bInt = createMockBackend({ registered: false });
    const cInt = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "needs2fa@example.com",
        password: "secret",
        pin: "1234",
      },
      tmpDir,
      { fetchImpl: bInt.fetchImpl, sleepImpl: instantSleep },
    );
    const rInit = await cInt.initialize();
    expect(rInit.status).toBe("2fa_required");
    expect(rInit.contactMethods?.secondaryPhone).toBeUndefined();
    const rSms = await cInt.request2fa("sms");
    expect(rSms.success).toBe(true);
    expect(rSms.contactMethod).toBe("phone");
    expect((await cInt.submit2fa("123")).success).toBe(false);
    const rOk = await cInt.submit2fa("654321");
    expect(rOk.success).toBe(true);
    expect(rOk.deviceRegistered).toBe(true);
    await cInt.stop();
  });

  it("handles CLI config parity, telemetry normalization, sentinels, legacy .runtime notice, stop() race, and 401 retry", async () => {
    const logger = createSilentLogger();
    const backend = createMockBackend({ registered: true, transient401Once: false });
    const client = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "driver@example.com",
        password: "secret",
        pin: "1234",
        country: "USA",
        deviceName: "homebridge-pi5",
        vin: "jf2btanc0r0000001",
        defaultPreset: "Full Heat",
      },
      tmpDir,
      { fetchImpl: backend.fetchImpl, sleepImpl: instantSleep },
    );

    expect(await client.start()).toBe(true);
    expect(fs.statSync(stateFilePath).mode & 0o777).toBe(0o600);
    const cfgData = parseJsonObject(fs.readFileSync(stateFilePath, "utf8"));
    expect(cfgData.default_vin).toBe("JF2BTANC0R0000001");
    expect(cfgData.save_creds).toBe("Y");
    expect(cfgData.remote_start_preset).toBe("Full Heat");

    const t1 = await client.getTelemetry("JF2BTANC0R0000001", { force: true });
    expect(t1?.odometer).toBe(12_450);
    expect(t1?.doors.front_left_door).toBe("OPEN");
    expect(t1?.doors.hood).toBeUndefined();
    expect(t1?.windows.front_left_window).toBe("CLOSE");
    expect(t1?.windows.sunroof).toBe("TILT");
    expect(t1?.windows.rear_left_window).toBeUndefined();
    expect(t1?.locks?.front_left_lock).toBe("UNLOCKED");
    expect(t1?.external_temp).toBe(20.0);
    expect(t1?.battery_voltage).toBe(12.6);
    expect(t1?.raw).toEqual({});

    const t2 = await client.getTelemetry("JF2GTAPC0P0000002", { force: true });
    expect(t2?.odometer).toBe(0);
    expect(t2?.dist_to_empty).toBe(0);
    expect(t2?.ev_charge_percent).toBe(0);
    expect(t2?.avg_fuel).toBeNull();

    expect(
      await client.executeCommand("JF2BTANC0R0000001", "remote_start", {
        preset: "winter defrost",
      }),
    ).toBe(true);
    expect(
      await client.executeCommand("JF2BTANC0R0000001", "unlock", { door: "DRIVERS_DOOR" }),
    ).toBe(true);
    const unlockCmd = backend.state.events.find(
      (e) => e.type === "cmd" && e.pathname?.endsWith("/unlock/execute.json"),
    );
    expect(unlockCmd?.body?.[sc.WHICH_DOOR]).toBe(sc.DRIVERS_DOOR);
    expect(await client.getTelemetry("JF2BTANC0R0000001", { force: false })).toBeNull();

    // Sentinel filtering (-64, 16383, [], [16383])
    let sentinelPass = 0;
    const sentinelClient = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "driver@example.com",
        password: "secret",
        pin: "1234",
      },
      tmpDir,
      {
        fetchImpl: async (urlStr) => {
          const u = new URL(urlStr);
          if (u.pathname.endsWith("/login.json")) {
            return makeResponse({
              success: true,
              data: { deviceRegistered: true, vehicles: [{ vin: "JF2BTANC0R0000001" }] },
            });
          }
          if (u.pathname.endsWith("/selectVehicle.json")) {
            return makeResponse({
              success: true,
              data: {
                vin: "JF2BTANC0R0000001",
                nickname: "Outback",
                modelYear: "2025",
                modelName: "Outback",
                features: ["g2"],
                subscriptionFeatures: ["REMOTE"],
                subscriptionStatus: "ACTIVE",
              },
            });
          }
          if (u.pathname.endsWith("/validateSession.json")) {
            return makeResponse({ success: true });
          }
          if (u.pathname.endsWith("/vehicleStatus.json")) {
            return makeResponse({
              success: true,
              data: {
                odometerValue: 100,
                distanceToEmptyFuelMiles10s: 16_383,
                remainingFuelPercent: sentinelPass === 0 ? 16_383 : [16_383],
                externalTemp: 21,
                externalTempFahrenheit: 77,
              },
            });
          }
          if (u.pathname.endsWith("/condition/execute.json")) {
            sentinelPass++;
            if (sentinelPass === 1) {
              return makeResponse({ success: true, data: { result: { externalTemp: -64 } } });
            }
            return makeResponse({
              success: true,
              data: {
                result: {
                  externalTemp: [],
                  externalTempFahrenheit: [],
                  batteryVoltage: [16_383],
                },
              },
            });
          }
          return makeResponse({ success: true });
        },
        sleepImpl: instantSleep,
      },
    );
    expect(await sentinelClient.start()).toBe(true);
    const sentTel = await sentinelClient.getTelemetry("JF2BTANC0R0000001", { force: true });
    expect(sentTel?.external_temp).toBe(21);
    expect(sentTel?.dist_to_empty).toBeNull();
    expect(sentTel?.remaining_fuel_percent).toBeNull();
    const arrayTel = await sentinelClient.getTelemetry("JF2BTANC0R0000001", { force: true });
    expect(arrayTel?.external_temp).toBe(21);
    expect(arrayTel?.battery_voltage).toBeNull();
    expect(arrayTel?.remaining_fuel_percent).toBeNull();
    await sentinelClient.stop();

    // Legacy v1.x .runtime Python directory logs a one-time cleanup hint without deleting it
    const legacyTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-subaru-legacy-runtime-"));
    try {
      const legacyRuntimePath = path.join(legacyTmpDir, "subarulink", ".runtime");
      fs.mkdirSync(legacyRuntimePath, { recursive: true });
      const legacyLogs = createSilentLogger();
      const legacyClient = new SubaruClient(
        legacyLogs,
        {
          platform: "SubaruLink",
          name: "SubaruLink",
          username: "driver@example.com",
          password: "secret",
          pin: "1234",
        },
        legacyTmpDir,
        {
          fetchImpl: async (urlStr) => {
            const u = new URL(urlStr);
            if (u.pathname.endsWith("/login.json")) {
              return makeResponse({
                success: true,
                data: { deviceRegistered: true, vehicles: [{ vin: "JF2BTANC0R0000001" }] },
              });
            }
            if (u.pathname.endsWith("/selectVehicle.json")) {
              return makeResponse({
                success: true,
                data: {
                  vin: "JF2BTANC0R0000001",
                  nickname: "Outback",
                  modelYear: "2025",
                  modelName: "Outback",
                  features: ["g2"],
                  subscriptionFeatures: ["REMOTE"],
                  subscriptionStatus: "ACTIVE",
                },
              });
            }
            return makeResponse({ success: true });
          },
          sleepImpl: instantSleep,
        },
      );
      expect(await legacyClient.start()).toBe(true);
      await legacyClient.initialize();
      const runtimeNotices = legacyLogs.logs.filter(
        (l) => l.level === "info" && l.msg.includes(legacyRuntimePath) && l.msg.includes("Python"),
      );
      expect(runtimeNotices).toHaveLength(1);
      expect(fs.existsSync(legacyRuntimePath)).toBe(true);
      await legacyClient.stop();
    } finally {
      fs.rmSync(legacyTmpDir, { recursive: true, force: true });
    }

    // Concurrent stop() during initialize() (event-driven, zero polling)
    let resolveSlowLogin!: (response: Response) => void;
    let notifyLoginStarted!: () => void;
    const loginStarted = new Promise<void>((resolve) => {
      notifyLoginStarted = resolve;
    });
    const raceClient = new SubaruClient(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "driver@example.com",
        password: "secret",
        pin: "1234",
      },
      tmpDir,
      {
        fetchImpl: () =>
          new Promise<Response>((resolve) => {
            resolveSlowLogin = resolve;
            notifyLoginStarted();
          }),
        sleepImpl: instantSleep,
      },
    );
    const initPromise = raceClient.startDetailed();
    await loginStarted;
    const stopPromise = raceClient.stop();
    resolveSlowLogin(
      makeResponse({ success: true, data: { deviceRegistered: true, vehicles: [] } }),
    );
    const raceRes = await initPromise;
    await stopPromise;
    expect(raceRes.ready).toBe(false);
    expect(raceRes.retryable).toBe(false);

    // Transient HTTP 401 -> resetSession() retry succeeds
    backend.state.transient401Once = true;
    const recovered = await client.getTelemetry("JF2BTANC0R0000001", { force: true });
    expect(recovered?.vin).toBe("JF2BTANC0R0000001");

    // Permanent HTTP 401 fails cleanly (HTML stripped by formatLogError)
    backend.state.perm401 = true;
    try {
      await client.getTelemetry("JF2BTANC0R0000001", { force: true });
      expect.unreachable("Expected permanent 401 to reject");
    } catch (error) {
      const clean = formatLogError(error);
      expect(clean).not.toContain("<!DOCTYPE");
      expect(clean).not.toContain("JSESSIONID");
      expect(clean).toContain("/login.json");
    }

    await client.stop();
  });
});
