import { describe, expect, it } from "vite-plus/test";

import type { FetchLike } from "../src/subarulink";
import {
  apiConst,
  Connection,
  Controller,
  HttpUnauthorizedError,
  InvalidCredentials,
  InvalidPIN,
  isSubaruError,
  parseSubaruTimestamp,
  PINLockoutProtect,
  RemoteServiceFailure,
  sc,
  SubaruException,
} from "../src/subarulink";
import { createSilentLogger, getHeaderRecord, instantSleep, makeResponse } from "./helpers";

describe("Connection & Controller protocol", () => {
  it("normalizes Subaru timestamp formats safely", () => {
    expect(parseSubaruTimestamp("2026-10-29T12:34:56.000+0000")?.toISOString()).toBe(
      "2026-10-29T12:34:56.000Z",
    );
    expect(parseSubaruTimestamp("2026-10-29T12:34+0000")?.toISOString()).toBe(
      "2026-10-29T12:34:00.000Z",
    );
    expect(parseSubaruTimestamp("2026-10-29T12:34:56Z")?.toISOString()).toBe(
      "2026-10-29T12:34:56.000Z",
    );
    expect(parseSubaruTimestamp(null)).toBeNull();
    expect(parseSubaruTimestamp("not-a-date")).toBeNull();
  });

  it("handles 3-way POST encoding, 404 version bump, 302 redirect cookie capture, seat sanitization, and PIN lockout", async () => {
    const requests: Array<{
      method: string;
      url: string;
      pathname: string;
      search: string;
      headers: Record<string, string>;
      body: RequestInit["body"];
      redirect: RequestInit["redirect"];
    }> = [];
    let bumpedOnce = false;
    let redirectOnce = false;
    let vehicleSetupErrOnce = false;
    let serviceAlreadyStartedOnce = false;
    let pollAttempt = 0;

    const mockFetch: FetchLike = async (urlStr, init = {}) => {
      const url = new URL(urlStr);
      const headers = getHeaderRecord(init.headers);
      requests.push({
        method: init.method || "GET",
        url: url.toString(),
        pathname: url.pathname,
        search: url.search,
        headers,
        body: init.body,
        redirect: init.redirect,
      });

      expect(init.redirect).toBe("manual");

      if (url.pathname === "/g2v33/login.json" && !bumpedOnce) {
        bumpedOnce = true;
        return makeResponse("Not Found", { status: 404 });
      }

      if (url.pathname === "/g2v34/login.json" && !redirectOnce) {
        redirectOnce = true;
        return makeResponse("", {
          status: 302,
          headers: {
            location: "https://mobileapi.prod.subarucs.com/g2v34/login-complete.json",
            "set-cookie": "JSESSIONID=REDIRECT_COOKIE_1; Path=/; Secure; HttpOnly",
          },
        });
      }

      if (url.pathname === "/g2v34/login-complete.json" || url.pathname === "/g2v34/login.json") {
        return makeResponse({
          success: true,
          data: {
            deviceRegistered: true,
            vehicles: [{ vin: "JF2BTANC0R0000001" }],
          },
        });
      }

      if (url.pathname === "/g2v34/selectVehicle.json") {
        if (vehicleSetupErrOnce) {
          vehicleSetupErrOnce = false;
          return makeResponse({ success: false, errorCode: apiConst.API_ERROR_VEHICLE_SETUP });
        }
        return makeResponse({
          success: true,
          data: {
            vin: "JF2BTANC0R0000001",
            nickname: "Outback XT",
            modelYear: "2025",
            modelName: "Outback",
            features: ["g3", "RES", "TPMS_MIL", "PANMRF_ES", "RHSF"],
            subscriptionFeatures: ["REMOTE", "SAFETY"],
            subscriptionStatus: "ACTIVE",
          },
        });
      }

      if (url.pathname === "/g2v34/validateSession.json") {
        return makeResponse({ success: true });
      }

      if (url.pathname === "/g2v34/vehicleStatus.json") {
        return makeResponse({
          success: true,
          data: {
            odometerValue: 12_450,
            eventDateStr: "2026-10-29T12:00+0000",
            avgFuelConsumptionMpg: "16383",
            distanceToEmptyFuelMiles10s: 310,
            remainingFuelPercent: 0,
            vehicleStateType: "IGNITION_OFF",
            tirePressureFrontLeftPsi: 35.12,
          },
        });
      }

      if (url.pathname === "/g2v34/service/g2/condition/execute.json") {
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
              doorFrontLeftLockStatus: "UNLOCKED",
              doorFrontRightLockStatus: "LOCKED",
              remainingFuelPercent: 99,
              lastUpdatedTime: "2026-10-29T12:05:00.000+0000",
            },
          },
        });
      }

      if (url.pathname === "/g2v34/service/g2/climatePresetSettings/fetch.json") {
        return makeResponse({
          success: true,
          data: [
            JSON.stringify({
              name: "Full Cool",
              vehicleType: "gas",
              heatedSeatFrontLeft: "HIGH_COOL",
              heatedSeatFrontRight: "HIGH_HEAT",
            }),
          ],
        });
      }

      if (url.pathname === "/g2v34/service/g2/remoteEngineStartSettings/fetch.json") {
        return makeResponse({ success: true, data: null });
      }

      if (url.pathname === "/g2v34/service/g2/lock/execute.json") {
        if (serviceAlreadyStartedOnce) {
          serviceAlreadyStartedOnce = false;
          return makeResponse({
            success: false,
            errorCode: apiConst.API_ERROR_SERVICE_ALREADY_STARTED,
          });
        }
        return makeResponse({ success: true, data: { serviceRequestId: "REQ-100" } });
      }

      if (url.pathname === "/g2v34/service/g2/remoteService/status.json") {
        pollAttempt++;
        if (pollAttempt === 1) {
          return makeResponse({ success: true, data: { remoteServiceState: "started" } });
        }
        return makeResponse({
          success: true,
          data: { remoteServiceState: "finished", success: true },
        });
      }

      if (url.pathname === "/g2v34/service/g2/hornLights/execute.json") {
        return makeResponse({ success: false, errorCode: apiConst.API_ERROR_INVALID_CREDENTIALS });
      }

      throw new Error(`Unexpected mock URL: ${url.toString()}`);
    };

    const ctrl = new Controller("driver@example.com", "secret", 1_719_482_051, "1234", "hb-test", {
      country: "USA",
      fetchImpl: mockFetch,
      sleepImpl: instantSleep,
      logger: createSilentLogger(),
    });

    expect(await ctrl.connect()).toBe(true);
    expect(ctrl.connection.currentApiVersion).toBe("/g2v34");

    const loginReq = requests.find((r) => r.pathname === "/g2v33/login.json");
    expect(loginReq?.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(String(loginReq?.body)).toContain("env=cloudprod");
    expect(String(loginReq?.body)).toContain("passwordToken=None");
    expect(String(loginReq?.body)).toContain("pushToken=None");
    expect(String(loginReq?.body)).toContain("selectedVin=None");

    const redirectHop = requests.find((r) => r.pathname === "/g2v34/login-complete.json");
    expect(redirectHop?.method).toBe("GET");
    expect(redirectHop?.headers.Cookie).toContain("JSESSIONID=REDIRECT_COOKIE_1");

    await ctrl.connect();
    expect(ctrl.getVehicles()).toEqual(["JF2BTANC0R0000001"]);
    expect(ctrl.getApiGen("JF2BTANC0R0000001")).toBe("g3");

    const reqCountBefore = requests.length;
    await ctrl.fetch("JF2BTANC0R0000001", true);
    const fetchPaths = requests.slice(reqCountBefore).map((r) => r.pathname);
    expect(fetchPaths).toContain("/g2v34/vehicleStatus.json");
    expect(fetchPaths).toContain("/g2v34/service/g2/condition/execute.json");
    expect(fetchPaths.some((p) => p.includes("locate"))).toBe(false);
    expect(fetchPaths.some((p) => p.includes("vehicleHealth"))).toBe(false);

    const coolPreset = await ctrl.getClimatePresetByName("JF2BTANC0R0000001", "Full Cool");
    expect(coolPreset?.[sc.HEAT_SEAT_LEFT]).toBe("OFF");
    expect(coolPreset?.[sc.HEAT_SEAT_RIGHT]).toBe("HIGH_HEAT");

    const vInfo = await ctrl.getData("JF2BTANC0R0000001");
    expect(vInfo?.vehicle_status[sc.REMAINING_FUEL_PERCENT]).toBe(0);
    expect(vInfo?.vehicle_status[sc.AVG_FUEL_CONSUMPTION]).toBeNull();

    if (vInfo) {
      vInfo.last_fetch = new Date(0);
    }
    const reqCountBg = requests.length;
    await ctrl.fetch("JF2BTANC0R0000001", false);
    const bgPaths = requests.slice(reqCountBg).map((r) => r.pathname);
    expect(
      bgPaths.some((p) => p.includes("Preset") || p.includes("remoteEngineStartSettings")),
    ).toBe(false);

    serviceAlreadyStartedOnce = true;
    expect(await ctrl.lock("JF2BTANC0R0000001")).toBe(true);
    const lockReq = requests.find((r) => r.pathname === "/g2v34/service/g2/lock/execute.json");
    expect(lockReq?.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(lockReq?.body)).pin).toBe("1234");

    await expect(ctrl.horn("JF2BTANC0R0000001")).rejects.toThrow(InvalidPIN);
    expect(ctrl.invalidPinEntered()).toBe(true);
    await expect(ctrl.lock("JF2BTANC0R0000001")).rejects.toThrow(PINLockoutProtect);
    expect(ctrl.updateSavedPin("5678")).toBe(true);
    expect(ctrl.invalidPinEntered()).toBe(false);
  });

  it("handles 2FA query-param POST, SOA_403 retry cap, RemoteServiceFailure, AbortSignal, lockouts, and 404 version restore", async () => {
    const twoFaReqs: Array<{
      method: string | undefined;
      pathname: string;
      search: string;
      body: RequestInit["body"];
    }> = [];
    const twoFaFetch: FetchLike = async (urlStr, init = {}) => {
      const u = new URL(urlStr);
      twoFaReqs.push({
        method: init.method,
        pathname: u.pathname,
        search: u.search,
        body: init.body,
      });
      if (u.pathname.endsWith("/twoStepAuthVerify.json")) {
        return makeResponse({ success: true });
      }
      if (u.pathname.endsWith("/login.json")) {
        return makeResponse({ success: true, data: { deviceRegistered: false, vehicles: [] } });
      }
      return makeResponse({ success: true });
    };
    const conn2fa = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
      fetchImpl: twoFaFetch,
      sleepImpl: instantSleep,
    });
    await expect(conn2fa.submitAuthCode("654321")).rejects.toThrow(/did not propagate/);
    const verifyReq = twoFaReqs[0];
    expect(verifyReq?.method).toBe("POST");
    expect(verifyReq?.body).toBeUndefined();
    expect(verifyReq?.search).toContain("verificationCode=654321");
    expect(verifyReq?.search).toContain("rememberDevice=on");

    // Bounded _remoteCommand retry cap (3 attempts max on persistent SOA_403)
    let soaCount = 0;
    const soaCtrl = new Controller("u@e.com", "p", 12_345, "1234", "dev", {
      fetchImpl: async (urlStr) => {
        const u = new URL(urlStr);
        if (u.pathname.endsWith("/login.json")) {
          return makeResponse({
            success: true,
            data: { deviceRegistered: true, vehicles: [{ vin: "VIN1" }] },
          });
        }
        if (u.pathname.endsWith("/selectVehicle.json")) {
          return makeResponse({
            success: true,
            data: {
              vin: "VIN1",
              nickname: "Car",
              modelYear: "2025",
              modelName: "Outback",
              features: ["g2", "RES"],
              subscriptionFeatures: ["REMOTE"],
              subscriptionStatus: "ACTIVE",
            },
          });
        }
        if (u.pathname.endsWith("/validateSession.json")) {
          return makeResponse({ success: true });
        }
        soaCount++;
        return makeResponse({ success: false, errorCode: apiConst.API_ERROR_SOA_403 });
      },
      sleepImpl: instantSleep,
    });
    await soaCtrl.connect();
    await expect(soaCtrl.lock("VIN1")).rejects.toThrow(SubaruException);
    expect(soaCount).toBe(3);

    // RemoteServiceFailure surfaces errorCode + errorDescription and ignores falsy 0/false
    let failCall = 0;
    const failCtrl = new Controller("u@e.com", "p", 12_345, "1234", "dev", {
      fetchImpl: async (urlStr) => {
        const u = new URL(urlStr);
        if (u.pathname.endsWith("/login.json")) {
          return makeResponse({
            success: true,
            data: { deviceRegistered: true, vehicles: [{ vin: "VIN1" }] },
          });
        }
        if (u.pathname.endsWith("/selectVehicle.json")) {
          return makeResponse({
            success: true,
            data: {
              vin: "VIN1",
              nickname: "Car",
              modelYear: "2025",
              modelName: "Outback",
              features: ["g2", "RES"],
              subscriptionFeatures: ["REMOTE"],
              subscriptionStatus: "ACTIVE",
            },
          });
        }
        if (u.pathname.endsWith("/validateSession.json")) {
          return makeResponse({ success: true });
        }
        if (u.pathname.endsWith("/lock/execute.json")) {
          failCall++;
          return makeResponse({
            success: true,
            data: { serviceRequestId: `REQ-FAIL-${failCall}` },
          });
        }
        if (failCall === 1) {
          return makeResponse({
            success: true,
            data: {
              remoteServiceState: "finished",
              success: false,
              errorCode: "LOW_FUEL",
              errorDescription: "Fuel too low",
            },
          });
        }
        return makeResponse({
          success: true,
          data: {
            remoteServiceState: "finished",
            success: false,
            errorCode: 0,
            errorDescription: false,
          },
        });
      },
      sleepImpl: instantSleep,
    });
    await failCtrl.connect();
    try {
      await failCtrl.lock("VIN1");
      expect.unreachable("Expected RemoteServiceFailure");
    } catch (error) {
      expect(isSubaruError(error, RemoteServiceFailure)).toBe(true);
      expect(error instanceof Error && error.message).toContain("LOW_FUEL: Fuel too low");
    }
    try {
      await failCtrl.lock("VIN1");
      expect.unreachable("Expected RemoteServiceFailure");
    } catch (error) {
      expect(isSubaruError(error, RemoteServiceFailure)).toBe(true);
      expect(error instanceof Error && error.message.endsWith(": unknown")).toBe(true);
      expect(error instanceof Error && error.message).not.toContain("0");
      expect(error instanceof Error && error.message).not.toContain("false");
    }

    // AbortSignal immediately cancels in-flight fetch without wrapping as SubaruException
    const ac = new AbortController();
    const abortConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
      signal: ac.signal,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    });
    const pendingConnect = abortConn.connect();
    ac.abort();
    await expect(pendingConnect).rejects.toMatchObject({ name: "AbortError" });

    // Account credential lockout latch & G1 PIN lockout
    let badAuthCalls = 0;
    const authLockConn = new Connection("u@e.com", "wrong", 12_345, "dev", "USA", {
      fetchImpl: async () => {
        badAuthCalls++;
        return makeResponse({ success: false, errorCode: apiConst.API_ERROR_INVALID_CREDENTIALS });
      },
    });
    await expect(authLockConn.connect()).rejects.toThrow(InvalidCredentials);
    await expect(authLockConn.connect()).rejects.toThrow(InvalidCredentials);
    expect(badAuthCalls).toBe(1);

    const g1LockCtrl = new Controller("u@e.com", "p", 12_345, "9999", "dev", {
      fetchImpl: async (urlStr) => {
        const u = new URL(urlStr);
        if (u.pathname.endsWith("/login.json")) {
          return makeResponse({
            success: true,
            data: { deviceRegistered: true, vehicles: [{ vin: "G1VIN" }] },
          });
        }
        if (u.pathname.endsWith("/selectVehicle.json")) {
          return makeResponse({
            success: true,
            data: {
              vin: "G1VIN",
              nickname: "Oldie",
              modelYear: "2018",
              modelName: "Outback",
              features: ["g1"],
              subscriptionFeatures: ["REMOTE"],
              subscriptionStatus: "ACTIVE",
            },
          });
        }
        if (u.pathname.endsWith("/validateSession.json")) {
          return makeResponse({ success: true });
        }
        return makeResponse({ success: false, errorCode: apiConst.API_ERROR_G1_PIN_LOCKED });
      },
      sleepImpl: instantSleep,
    });
    await g1LockCtrl.connect();
    await expect(g1LockCtrl.lock("G1VIN")).rejects.toThrow(InvalidPIN);
    expect(g1LockCtrl.invalidPinEntered()).toBe(true);
    await expect(g1LockCtrl.lock("G1VIN")).rejects.toThrow(PINLockoutProtect);

    // bumpApiVersion restores apiVersion on failed 404s
    const bumpFailConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
      fetchImpl: async () =>
        makeResponse("<!DOCTYPE html><html><body><h1>Not Found 404</h1></body></html>", {
          status: 404,
        }),
    });
    try {
      await bumpFailConn.connect();
      expect.unreachable("Expected SubaruException");
    } catch (error) {
      expect(error).toBeInstanceOf(SubaruException);
      expect(error instanceof Error && error.message).not.toContain("<!DOCTYPE");
      expect(error instanceof Error && error.message).toContain("Not Found 404");
    }
    expect(bumpFailConn.currentApiVersion).toBe("/g2v33");
  });

  it("handles validateSession skip/401, body timeout, redirect safety, multi-vehicle locks, TPMS, and v0.7.22rc2 parity", async () => {
    const vsHeaders: Array<{ pathname: string; headers: Record<string, string> }> = [];
    let vs401Once = true;
    const vsConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
      fetchImpl: async (urlStr, init = {}) => {
        const u = new URL(urlStr);
        vsHeaders.push({ pathname: u.pathname, headers: getHeaderRecord(init.headers) });
        if (u.pathname.endsWith("/validateSession.json")) {
          if (vs401Once) {
            vs401Once = false;
            return makeResponse("<body><h1>Unauthorized</h1></body>", { status: 401 });
          }
          return makeResponse({ success: true });
        }
        if (u.pathname.endsWith("/login.json")) {
          return makeResponse(
            { success: true, data: { deviceRegistered: false, vehicles: [{ vin: "VIN1" }] } },
            { headers: { "set-cookie": "JSESSIONID=VS_TOK; Path=/; Secure" } },
          );
        }
        if (u.pathname.endsWith("/selectVehicle.json")) {
          return makeResponse({ success: true, data: { vin: "VIN1" } });
        }
        if (u.pathname.endsWith("/twoStepAuthContacts.json")) {
          return makeResponse({ success: true, data: { userName: "u***@e.com" } });
        }
        return makeResponse({ success: true });
      },
    });
    await vsConn.validateSession("VIN1");
    expect(vsHeaders.some((r) => r.pathname.endsWith("/validateSession.json"))).toBe(false);
    await vsConn.validateSession("VIN1");
    expect(vsHeaders.some((r) => r.pathname.endsWith("/validateSession.json"))).toBe(true);
    const valCall = vsHeaders.find((r) => r.pathname.endsWith("/validateSession.json"));
    expect(valCall?.headers["X-Requested-With"]).toBeTruthy();
    await vsConn.connect();
    const contactCall = vsHeaders.find((r) => r.pathname.endsWith("/twoStepAuthContacts.json"));
    expect(contactCall?.headers["X-Requested-With"]).toBeTruthy();

    // Body read timeout wraps into SubaruException
    const bodyTimeoutConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
      fetchImpl: async () => {
        const stream = new ReadableStream({
          start(controller) {
            const e = new Error("Body timed out");
            e.name = "TimeoutError";
            controller.error(e);
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    await expect(bodyTimeoutConn.connect()).rejects.toThrow(/timed out/);

    // Reject HTTP downgrade and cross-host 307 POST redirect
    const downgradeConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
      fetchImpl: async () =>
        makeResponse("", {
          status: 302,
          headers: { location: "http://mobileapi.prod.subarucs.com/login" },
        }),
    });
    await expect(downgradeConn.connect()).rejects.toThrow(/insecure HTTP redirect/);

    const crossHost307Conn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
      fetchImpl: async () =>
        makeResponse("", { status: 307, headers: { location: "https://evil.example.com/steal" } }),
    });
    await expect(crossHost307Conn.connect()).rejects.toThrow(/cross-host POST redirect/);

    // Multi-vehicle sessionLock + mid-poll 502 without double execute + empty odometer + preset preservation
    let activeSelectedVin = "";
    let lockExecCount = 0;
    let updateExecCount = 0;
    let poll502Once = true;
    let invalidTokOnce = true;
    let presetFailMode = false;
    const mvCtrl = new Controller("u@e.com", "p", 12_345, "1234", "dev", {
      fetchImpl: async (urlStr) => {
        const u = new URL(urlStr);
        if (u.pathname.endsWith("/login.json")) {
          return makeResponse(
            {
              success: true,
              data: { deviceRegistered: true, vehicles: [{ vin: "VIN_A" }, { vin: "VIN_B" }] },
            },
            { headers: { "set-cookie": "JSESSIONID=MV_TOK; Path=/; Secure" } },
          );
        }
        if (u.pathname.endsWith("/selectVehicle.json")) {
          activeSelectedVin = u.searchParams.get("vin") ?? "";
          return makeResponse({
            success: true,
            data: {
              vin: activeSelectedVin,
              nickname: activeSelectedVin,
              modelYear: "2025",
              modelName: "Outback",
              features: ["g2", "RES"],
              subscriptionFeatures: ["REMOTE"],
              subscriptionStatus: "ACTIVE",
            },
          });
        }
        if (u.pathname.endsWith("/validateSession.json")) {
          return makeResponse({ success: true });
        }
        if (u.pathname.endsWith("/vehicleStatus.json")) {
          await new Promise((r) => {
            setTimeout(r, 15);
          });
          return makeResponse({
            success: true,
            data: {
              odometerValue: activeSelectedVin === "VIN_A" ? "" : 222,
            },
          });
        }
        if (u.pathname.endsWith("/condition/execute.json")) {
          if (invalidTokOnce) {
            invalidTokOnce = false;
            return makeResponse({ success: false, errorCode: apiConst.API_ERROR_INVALID_TOKEN });
          }
          return makeResponse({
            success: true,
            data: {
              serviceRequestId: "COND",
              result: { doorFrontLeftPosition: activeSelectedVin === "VIN_A" ? "CLOSED" : "OPEN" },
            },
          });
        }
        if (u.pathname.endsWith("/climatePresetSettings/fetch.json")) {
          if (presetFailMode) {
            return makeResponse({ success: false, errorCode: apiConst.API_ERROR_INVALID_TOKEN });
          }
          return makeResponse({ success: true, data: [{ name: "Full Heat", vehicleType: "gas" }] });
        }
        if (u.pathname.endsWith("/remoteEngineStartSettings/fetch.json")) {
          return makeResponse({ success: true, data: [] });
        }
        if (u.pathname.endsWith("/lock/execute.json")) {
          lockExecCount++;
          return makeResponse({ success: true, data: { serviceRequestId: "REQ-MV" } });
        }
        if (u.pathname.endsWith("/vehicleStatus/execute.json")) {
          updateExecCount++;
          return makeResponse({ success: true, data: { serviceRequestId: "REQ-UPD" } });
        }
        if (
          u.pathname.endsWith("/remoteService/status.json") ||
          u.pathname.endsWith("/vehicleStatus/locationStatus.json")
        ) {
          if (poll502Once) {
            poll502Once = false;
            return makeResponse("<h1>502 Bad Gateway</h1>", { status: 502 });
          }
          return makeResponse({
            success: true,
            data: {
              remoteServiceState: "finished",
              success: true,
              result: { longitude: -77.0, latitude: 38.9 },
            },
          });
        }
        return makeResponse({ success: true });
      },
      sleepImpl: instantSleep,
    });
    await mvCtrl.connect();
    await Promise.all([mvCtrl.fetch("VIN_A", true), mvCtrl.lock("VIN_B")]);
    const infoA = await mvCtrl.getData("VIN_A");
    expect(infoA?.vehicle_status[sc.ODOMETER]).toBeNull();
    expect(infoA?.vehicle_status[sc.DOOR_FRONT_LEFT_POSITION]).toBe("CLOSED");
    expect(lockExecCount).toBe(1);

    poll502Once = true;
    await mvCtrl.update("VIN_A", true);
    expect(updateExecCount).toBe(1);

    presetFailMode = true;
    await mvCtrl.fetch("VIN_A", true);
    expect(await mvCtrl.listClimatePresetNames("VIN_A")).toEqual(["Full Heat"]);

    // TPMS sentinels, InvalidToken retry, stale epoch protection, failed fetch preserves last_fetch
    let vsCalls = 0;
    let vsFailHard = false;
    const tpmsCtrl = new Controller("u@e.com", "p", 12_345, "1234", "dev", {
      fetchImpl: async (urlStr) => {
        const u = new URL(urlStr);
        if (u.pathname.endsWith("/login.json")) {
          return makeResponse(
            { success: true, data: { deviceRegistered: true, vehicles: [{ vin: "TPMS_VIN" }] } },
            { headers: { "set-cookie": "JSESSIONID=TPMS_TOK; Path=/; Secure" } },
          );
        }
        if (u.pathname.endsWith("/selectVehicle.json")) {
          return makeResponse({
            success: true,
            data: {
              vin: "TPMS_VIN",
              nickname: "TPMS",
              modelYear: "2025",
              modelName: "Outback",
              features: ["g2", "TPMS_MIL"],
              subscriptionFeatures: ["SAFETY"],
              subscriptionStatus: "ACTIVE",
            },
          });
        }
        if (u.pathname.endsWith("/validateSession.json")) {
          return makeResponse({ success: true });
        }
        if (u.pathname.endsWith("/vehicleStatus.json")) {
          vsCalls++;
          if (vsFailHard || vsCalls === 1) {
            return makeResponse({ success: false, errorCode: apiConst.API_ERROR_INVALID_TOKEN });
          }
          return makeResponse({
            success: true,
            data: {
              odometerValue: 500,
              tirePressureFrontLeftPsi: 35.2,
              tirePressureFrontRightPsi: 0,
              tirePressureRearLeftPsi: 32_767,
              tirePressureRearRightPsi: "32767",
            },
          });
        }
        return makeResponse({ success: true });
      },
      sleepImpl: instantSleep,
    });
    await tpmsCtrl.connect();
    const epoch1 = tpmsCtrl.getSessionEpoch();
    expect(await tpmsCtrl.fetch("TPMS_VIN", true)).toBe(true);
    expect(vsCalls).toBe(2);
    const tpmsData = await tpmsCtrl.getData("TPMS_VIN");
    expect(tpmsData?.vehicle_status[sc.TIRE_PRESSURE_FL]).toBe(35.2);
    expect(tpmsData?.vehicle_status[sc.TIRE_PRESSURE_FR]).toBe(0);
    expect(tpmsData?.vehicle_status[sc.TIRE_PRESSURE_RL]).toBeNull();
    expect(tpmsData?.vehicle_status[sc.TIRE_PRESSURE_RR]).toBeNull();

    const epochAfter = tpmsCtrl.getSessionEpoch();
    await tpmsCtrl.resetSessionIfEpoch(epoch1 - 1);
    expect(tpmsCtrl.getSessionEpoch()).toBe(epochAfter);

    const prevFetchDate = new Date(0);
    if (tpmsData) {
      tpmsData.last_fetch = prevFetchDate;
    }
    vsFailHard = true;
    expect(await tpmsCtrl.fetch("TPMS_VIN", true)).toBe(false);
    expect(tpmsData?.last_fetch.getTime()).toBe(prevFetchDate.getTime());

    // Upstream v0.7.22rc2 parity: IGNITION_ON normalization & vehicleStatus fuel on Safety-only
    expect(sc.IGNITION_ON).toBe("IGNITION_ON");
    expect(sc.IGNITION_ON_LEGACY).toBe("IGN-ON");

    for (const apiIgnitionValue of ["IGNITION_ON", "IGN-ON"]) {
      const ignCtrl = new Controller("u@e.com", "p", 12_345, "1234", "dev", {
        fetchImpl: async (urlStr) => {
          const u = new URL(urlStr);
          if (u.pathname.endsWith("/login.json")) {
            return makeResponse(
              { success: true, data: { deviceRegistered: true, vehicles: [{ vin: "IGN_VIN" }] } },
              { headers: { "set-cookie": "JSESSIONID=IGN_TOK; Path=/; Secure" } },
            );
          }
          if (u.pathname.endsWith("/selectVehicle.json")) {
            return makeResponse({
              success: true,
              data: {
                vin: "IGN_VIN",
                nickname: "SafetyOnly",
                modelYear: "2025",
                modelName: "Crosstrek",
                features: ["g3"],
                subscriptionFeatures: ["SAFETY"],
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
                odometerValue: 4200,
                vehicleStateType: apiIgnitionValue,
                remainingFuelPercent: 25,
              },
            });
          }
          throw new Error(`Unexpected endpoint for Safety-only vehicle: ${u.pathname}`);
        },
        sleepImpl: instantSleep,
      });
      await ignCtrl.connect();
      await ignCtrl.fetch("IGN_VIN", true);
      const ignInfo = await ignCtrl.getData("IGN_VIN");
      expect(ignInfo?.vehicle_status[sc.VEHICLE_STATE]).toBe(sc.IGNITION_ON);
      expect(ignInfo?.vehicle_status[sc.REMAINING_FUEL_PERCENT]).toBe(25);
    }

    // HTTP 401 clearing & apiLock holding through polling
    let rcMode = "vs401Once";
    let rcLoginCount = 0;
    let rcLockPosts = 0;
    let rcPollStep = 0;
    const rcEvents: Array<string> = [];
    const rcCtrl = new Controller("u@e.com", "p", 12_345, "1234", "dev", {
      fetchImpl: async (urlStr) => {
        const u = new URL(urlStr);
        if (u.pathname.endsWith("/login.json")) {
          rcLoginCount++;
          return makeResponse(
            {
              success: true,
              data: {
                deviceRegistered: true,
                vehicles: [{ vin: "RC_VIN_A" }, { vin: "RC_VIN_B" }],
              },
            },
            { headers: { "set-cookie": `JSESSIONID=RC_TOK_${rcLoginCount}; Path=/; Secure` } },
          );
        }
        if (u.pathname.endsWith("/selectVehicle.json")) {
          const vin = u.searchParams.get("vin") ?? "";
          rcEvents.push(`select:${vin}`);
          return makeResponse({
            success: true,
            data: {
              vin,
              nickname: vin,
              modelYear: "2025",
              modelName: "Outback",
              features: ["g3"],
              subscriptionFeatures: ["REMOTE"],
              subscriptionStatus: "ACTIVE",
            },
          });
        }
        if (u.pathname.endsWith("/validateSession.json")) {
          return makeResponse({ success: true });
        }
        if (u.pathname.endsWith("/vehicleStatus.json")) {
          rcEvents.push("vehicleStatus");
          if (rcMode === "vs401Once") {
            rcMode = "ok";
            return makeResponse("<html><title>AdminPortal</title></html>", { status: 401 });
          }
          return makeResponse({
            success: true,
            data: { odometerValue: 777, vehicleStateType: "IGNITION_ON", remainingFuelPercent: 50 },
          });
        }
        if (u.pathname.endsWith("/condition/execute.json")) {
          rcEvents.push("condition");
          if (rcMode === "cond401Once") {
            rcMode = "ok";
            return makeResponse("<html><title>AdminPortal</title></html>", { status: 401 });
          }
          if (rcMode === "cond401Always") {
            return makeResponse("<html><title>AdminPortal</title></html>", { status: 401 });
          }
          return makeResponse({
            success: true,
            data: { result: { doorFrontLeftPosition: "CLOSED" } },
          });
        }
        if (u.pathname.endsWith("/lock/execute.json")) {
          rcLockPosts++;
          rcEvents.push("lock:post");
          if (rcMode === "lock401") {
            rcMode = "ok";
            return makeResponse("<html><title>AdminPortal</title></html>", { status: 401 });
          }
          return makeResponse({ success: true, data: { serviceRequestId: "REQ-RC" } });
        }
        if (u.pathname.endsWith("/remoteService/status.json")) {
          rcPollStep++;
          rcEvents.push(`lock:poll:${rcPollStep}`);
          if (rcPollStep === 1) {
            return makeResponse({ success: true, data: { remoteServiceState: "started" } });
          }
          return makeResponse({
            success: true,
            data: { remoteServiceState: "finished", success: true },
          });
        }
        return makeResponse({ success: true });
      },
      sleepImpl: async () => {
        await new Promise((r) => {
          setTimeout(r, 15);
        });
      },
    });
    await rcCtrl.connect();
    expect(rcLoginCount).toBe(1);

    expect(await rcCtrl.fetch("RC_VIN_A", true)).toBe(true);
    expect(rcLoginCount).toBe(2);

    rcMode = "cond401Once";
    expect(await rcCtrl.fetch("RC_VIN_A", true)).toBe(true);
    expect(rcLoginCount).toBe(3);

    rcMode = "cond401Always";
    await expect(rcCtrl.fetch("RC_VIN_A", true)).rejects.toThrow(HttpUnauthorizedError);
    expect(rcCtrl.connection.cookieJar.size).toBe(0);

    rcMode = "ok";
    expect(await rcCtrl.fetch("RC_VIN_A", true)).toBe(true);

    rcMode = "lock401";
    const loginsBeforeLock = rcLoginCount;
    await expect(rcCtrl.lock("RC_VIN_A")).rejects.toThrow(HttpUnauthorizedError);
    expect(rcLockPosts).toBe(1);
    expect(rcLoginCount).toBe(loginsBeforeLock);
    expect(rcCtrl.connection.cookieJar.size).toBe(0);

    rcEvents.length = 0;
    rcPollStep = 0;
    await Promise.all([rcCtrl.lock("RC_VIN_A"), rcCtrl.fetch("RC_VIN_B", true)]);
    const lockPostIdx = rcEvents.indexOf("lock:post");
    const lockDoneIdx = rcEvents.indexOf("lock:poll:2");
    const selectBIdx = rcEvents.indexOf("select:RC_VIN_B");
    expect(lockPostIdx).toBeGreaterThanOrEqual(0);
    expect(lockDoneIdx).toBeGreaterThan(lockPostIdx);
    expect(selectBIdx === -1 || selectBIdx < lockPostIdx || selectBIdx > lockDoneIdx).toBe(true);
  });
});
