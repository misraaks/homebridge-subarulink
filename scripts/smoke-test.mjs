#!/usr/bin/env node
/**
 * Comprehensive 100% Offline Verification & Integration Suite for homebridge-subarulink.
 *
 * Tests:
 * 1. CookieJar RFC-6265 unit tests (domain/host-only, path boundaries, expiry, atomic import/export).
 * 2. Connection & Controller unit tests (3-way POST wire encoding, manual redirects, 404 version bump,
 *    240m session expiry, VEHICLESETUPERROR, g1-g4 routing, seat sanitization, waitRequestStatus backoff,
 *    bounded retries, PIN lockout, reduced 2-call soft polling, timestamp normalization, AbortSignal).
 * 3. SubaruClient integration tests (0600 atomic storage, contact-method resolution, full 2FA restart
 *    lifecycle, duplicate-restart guard, leftover 2FA fields + consumed hash revocation, telemetry,
 *    concurrency, transient 401 resetSession retry).
 * 4. Homebridge v2 API registration, cached PlatformAccessory restart resilience & log hygiene.
 * 5. Offline Homebridge Verification Self-Check (package.json, config.schema.json, zero process.env
 *    in published JS/MJS, and real Homebridge no-config / platform-only / minimal-required SIGTERM tests).
 * 6. Fire-and-forget IntentRunner behavior (stateful rollback/dedupe & opt-in stateless buttons mode).
 * 7. Account-wide priority CommandQueue (spacing, failure isolation, batch priority, multi-vehicle & dispose).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

const require = createRequire(import.meta.url);
const {
  Connection,
  Controller,
  CookieJar,
  HttpUnauthorizedError,
  InvalidCredentials,
  InvalidPIN,
  PINLockoutProtect,
  RemoteServiceFailure,
  SubaruException,
  apiConst,
  isSubaruError,
  parseSubaruTimestamp,
  sc,
} = require(path.join(PLUGIN_ROOT, "dist", "subarulink", "index.js"));
const { SubaruClient, computeConsumed2faCodeHash, defaultApiHost, resolveContactMethod } = require(
  path.join(PLUGIN_ROOT, "dist", "subaruClient.js"),
);
const { SubaruLinkPlatform } = require(path.join(PLUGIN_ROOT, "dist", "platform.js"));
const { SubaruVehicleAccessory } = require(path.join(PLUGIN_ROOT, "dist", "platformAccessory.js"));
const { CommandQueue } = require(path.join(PLUGIN_ROOT, "dist", "commandQueue.js"));
const { IntentRunner } = require(path.join(PLUGIN_ROOT, "dist", "intentRunner.js"));
const { formatLogError, maskIdentifier, redactVins } = require(
  path.join(PLUGIN_ROOT, "dist", "settings.js"),
);
const pluginEntry = require(path.join(PLUGIN_ROOT, "dist", "index.js"));
const hbDistDir = path.dirname(require.resolve("homebridge"));
const { HomebridgeAPI } = require(path.join(hbDistDir, "api.js"));

function createSilentLogger() {
  const logs = [];
  const push =
    (level) =>
    (...args) => {
      logs.push({ level, msg: args.map(String).join(" ") });
    };
  return Object.assign(push("info"), {
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
    debug: push("debug"),
    success: push("info"),
    log: push("info"),
    logs,
  });
}

function makeResponse(body, { status = 200, headers = {} } = {}) {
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

const instantSleep = async (_ms, signal) => {
  if (signal?.aborted) {
    const err = new Error("Operation aborted");
    err.name = "AbortError";
    throw err;
  }
};

// ============================================================================
// 1. CookieJar Unit Tests
// ============================================================================
async function testCookieJar() {
  console.log(
    "1. Testing RFC-6265 CookieJar (host-only, domain, path boundaries, expiry, atomic import)...",
  );

  const jar = new CookieJar();
  const loginUrl = new URL("https://mobileapi.prod.subarucs.com/g2v33/login.json");
  const now = 1_800_000_000_000;

  jar.updateFromResponse(
    loginUrl,
    [
      "JSESSIONID=0000abc:node1=xyz; Path=/; Secure; HttpOnly",
      "SUBARU_WAF=waf_token_99; Domain=.subarucs.com; Path=/; Secure",
      "SCOPED=path_val; Path=/g2v33; Secure",
      "EVIL=injected; Domain=example.com; Path=/",
      "EXPIRED_NOW=gone; Max-Age=0; Path=/",
    ],
    now,
  );

  // Cross-domain cookie and Max-Age=0 must be rejected
  assert.equal(jar.size, 3);

  // Exact host + matching path (longest path first)
  const verifyHeader = jar.getCookieHeader(
    new URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
    now,
  );
  assert.ok(
    verifyHeader.startsWith("SCOPED=path_val; "),
    `Expected longest path first, got: ${verifyHeader}`,
  );
  assert.ok(verifyHeader.includes("JSESSIONID=0000abc:node1=xyz"));
  assert.ok(verifyHeader.includes("SUBARU_WAF=waf_token_99"));

  // Strict path boundary: /g2v33 must NOT match /g2v33foo
  const boundaryHeader = jar.getCookieHeader(
    new URL("https://mobileapi.prod.subarucs.com/g2v33foo/bar"),
    now,
  );
  assert.ok(!boundaryHeader.includes("SCOPED=path_val"), "/g2v33 must not match /g2v33foo");

  // Subdomain isolation: host-only JSESSIONID must not leak; domain-scoped SUBARU_WAF must match
  const subHeader = jar.getCookieHeader(
    new URL("https://sub.mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
    now,
  );
  assert.ok(!subHeader.includes("JSESSIONID"), "Host-only JSESSIONID must not leak to subdomain");
  assert.ok(
    subHeader.includes("SUBARU_WAF=waf_token_99"),
    "Domain-scoped cookie must match subdomain",
  );

  // Secure cookies must not be sent over plain HTTP
  const httpHeader = jar.getCookieHeader(
    new URL("http://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
    now,
  );
  assert.equal(httpHeader, "", "Secure cookies must not be sent over HTTP");

  // Export -> import round-trip preserves host_only & raw coded_value
  const exported = jar.exportCookies("mobileapi.prod.subarucs.com", now);
  const byName = Object.fromEntries(exported.map((c) => [c.name, c]));
  assert.equal(byName.JSESSIONID.host_only, true);
  assert.equal(byName.JSESSIONID.coded_value, "0000abc:node1=xyz");
  assert.equal(byName.SUBARU_WAF.host_only, false);

  const jar2 = new CookieJar();
  jar2.importCookies(exported, "mobileapi.prod.subarucs.com", now / 1000, now);
  assert.ok(
    jar2
      .getCookieHeader(
        new URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
        now,
      )
      .includes("JSESSIONID=0000abc:node1=xyz"),
  );
  assert.ok(
    !jar2
      .getCookieHeader(
        new URL("https://sub.mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
        now,
      )
      .includes("JSESSIONID"),
  );

  // Imported Max-Age evaluated relative to created_at must expire old cookies on restart
  const jarExpired = new CookieJar();
  assert.throws(() => {
    jarExpired.importCookies(
      [
        {
          name: "SHORT",
          value: "abc",
          coded_value: "abc",
          domain: "mobileapi.prod.subarucs.com",
          host_only: true,
          path: "/",
          expires: "",
          max_age: "60",
          secure: true,
          httponly: true,
          samesite: "",
        },
      ],
      "mobileapi.prod.subarucs.com",
      now / 1000 - 120,
      now,
    );
  }, /expired/i);
  assert.equal(jarExpired.size, 0);

  // CAN default host fallback when domain is blank
  const jarCan = new CookieJar();
  jarCan.importCookies(
    [
      {
        name: "JSESSIONID",
        value: "CAN_TOKEN",
        coded_value: "CAN_TOKEN",
        domain: "",
        host_only: true,
        path: "/",
        expires: "",
        max_age: "",
        secure: true,
        httponly: true,
        samesite: "",
      },
    ],
    defaultApiHost("CAN"),
    now / 1000,
    now,
  );
  assert.ok(
    jarCan
      .getCookieHeader(
        new URL("https://mobileapi.ca.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
        now,
      )
      .includes("JSESSIONID=CAN_TOKEN"),
  );
  assert.equal(
    jarCan.getCookieHeader(
      new URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json"),
      now,
    ),
    "",
  );

  // Atomic import: invalid 2nd cookie clears jar cleanly
  const jarBad = new CookieJar();
  assert.throws(() => {
    jarBad.importCookies(
      [
        {
          name: "JSESSIONID",
          value: "GOOD",
          domain: "mobileapi.prod.subarucs.com",
          host_only: true,
          path: "/",
        },
        { name: "BAD", value: "X", domain: "bad host/evil", host_only: true, path: "/" },
      ],
      "mobileapi.prod.subarucs.com",
      now / 1000,
      now,
    );
  });
  assert.equal(jarBad.size, 0);

  // Empty Domain= attribute must be ignored (keeping host-only cookie per RFC-6265 §5.2.3)
  const jarEmptyDom = new CookieJar();
  jarEmptyDom.updateFromResponse(
    new URL("https://mobileapi.prod.subarucs.com/g2v33/login.json"),
    ["JSESSIONID=EMPTY_DOM; Domain=; Path=/; Secure"],
    now,
  );
  assert.ok(
    jarEmptyDom
      .getCookieHeader(
        new URL("https://mobileapi.prod.subarucs.com/g2v33/validateSession.json"),
        now,
      )
      .includes("JSESSIONID=EMPTY_DOM"),
  );
  assert.equal(
    jarEmptyDom.getCookieHeader(
      new URL("https://sub.mobileapi.prod.subarucs.com/g2v33/validateSession.json"),
      now,
    ),
    "",
  );

  console.log("   ✓ CookieJar RFC-6265 & atomic serialization tests passed");
}

// ============================================================================
// 2. Connection & Controller Unit Tests (Mock Fetch)
// ============================================================================
async function testConnectionAndController() {
  console.log("2. Testing Connection & Controller protocol, redirects, retries, and parsers...");

  // 2a. Timestamp parsing (+HHMM -> +HH:MM, missing seconds, null safety)
  assert.equal(
    parseSubaruTimestamp("2026-10-29T12:34:56.000+0000")?.toISOString(),
    "2026-10-29T12:34:56.000Z",
  );
  assert.equal(
    parseSubaruTimestamp("2026-10-29T12:34+0000")?.toISOString(),
    "2026-10-29T12:34:00.000Z",
  );
  assert.equal(
    parseSubaruTimestamp("2026-10-29T12:34:56Z")?.toISOString(),
    "2026-10-29T12:34:56.000Z",
  );
  assert.equal(parseSubaruTimestamp(null), null);
  assert.equal(parseSubaruTimestamp("not-a-date"), null);

  // 2b. 3-way wire encoding + 404 version bump (/g2v33 -> /g2v34) + manual 302 redirect cookie capture
  const requests = [];
  let bumpedOnce = false;
  let redirectOnce = false;
  let vehicleSetupErrOnce = false;
  let serviceAlreadyStartedOnce = false;
  let pollAttempt = 0;

  const mockFetch = async (urlStr, init = {}) => {
    const url = new URL(urlStr);
    const headers = init.headers || {};
    requests.push({
      method: init.method || "GET",
      url: url.toString(),
      pathname: url.pathname,
      search: url.search,
      headers,
      body: init.body,
      redirect: init.redirect,
    });

    assert.equal(init.redirect, "manual", "Connection must use redirect: manual");

    // Simulate HTTP 404 on first /g2v33/login.json -> should auto-bump to /g2v34
    if (url.pathname === "/g2v33/login.json" && !bumpedOnce) {
      bumpedOnce = true;
      return makeResponse("Not Found", { status: 404 });
    }

    // Simulate 302 redirect on /g2v34/login.json setting a session cookie on the hop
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
          features: ["g3", "RES", "TPMS_MIL", "PANMRF_ES", "RHSF"], // Note: no RVFS (ventilated seats)!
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
          avgFuelConsumptionMpg: "16383", // BAD_SENSOR_VALUES sentinel
          distanceToEmptyFuelMiles10s: 310,
          remainingFuelPercent: 0, // 0 must be preserved from vehicleStatus.json!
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
            remainingFuelPercent: 99, // Must be ignored in favor of vehicleStatus.json!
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
            heatedSeatFrontLeft: "HIGH_COOL", // Should be stripped to OFF because RVFS is absent
            heatedSeatFrontRight: "HIGH_HEAT", // Should remain because RHSF is present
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

  const ok = await ctrl.connect();
  assert.equal(ok, true);
  assert.equal(ctrl.connection.currentApiVersion, "/g2v34", "Should auto-bump /g2v33 -> /g2v34");

  // Verify API_LOGIN used form-urlencoded with aiohttp-compatible None fields
  const loginReq = requests.find((r) => r.pathname === "/g2v33/login.json");
  assert.equal(loginReq.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.ok(loginReq.body.includes("env=cloudprod"));
  assert.ok(loginReq.body.includes("passwordToken=None"));
  assert.ok(loginReq.body.includes("pushToken=None"));
  assert.ok(loginReq.body.includes("selectedVin=None"));

  // Verify 302 redirect switched to GET and carried captured JSESSIONID on subsequent selectVehicle
  const redirectHop = requests.find((r) => r.pathname === "/g2v34/login-complete.json");
  assert.equal(redirectHop.method, "GET");
  assert.ok(redirectHop.headers.Cookie.includes("JSESSIONID=REDIRECT_COOKIE_1"));

  // Calling connect() a second time must not duplicate vehicles or break locks
  await ctrl.connect();
  assert.deepEqual(ctrl.getVehicles(), ["JF2BTANC0R0000001"]);
  assert.equal(ctrl.getApiGen("JF2BTANC0R0000001"), "g3");

  // Fetch status (force=true -> fetches presets once; verify locate/vehicleHealth are NOT called!)
  const reqCountBefore = requests.length;
  await ctrl.fetch("JF2BTANC0R0000001", true);
  const fetchPaths = requests.slice(reqCountBefore).map((r) => r.pathname);
  assert.ok(fetchPaths.includes("/g2v34/vehicleStatus.json"));
  assert.ok(fetchPaths.includes("/g2v34/service/g2/condition/execute.json"));
  assert.ok(
    !fetchPaths.some((p) => p.includes("locate")),
    "Soft fetch must skip unused locate endpoint",
  );
  assert.ok(
    !fetchPaths.some((p) => p.includes("vehicleHealth")),
    "Soft fetch must skip unused vehicleHealth",
  );

  // Verify RHSF/RVFS seat sanitization
  const coolPreset = await ctrl.getClimatePresetByName("JF2BTANC0R0000001", "Full Cool");
  assert.equal(coolPreset[sc.HEAT_SEAT_LEFT], "OFF", "Missing RVFS must strip HIGH_COOL to OFF");
  assert.equal(coolPreset[sc.HEAT_SEAT_RIGHT], "HIGH_HEAT", "Present RHSF must keep HIGH_HEAT");

  // Verify remaining_fuel_percent = 0 preserved and avg_fuel sentinel filtered
  const vInfo = await ctrl.getData("JF2BTANC0R0000001");
  assert.equal(vInfo.vehicle_status[sc.REMAINING_FUEL_PERCENT], 0);
  assert.equal(vInfo.vehicle_status[sc.AVG_FUEL_CONSUMPTION], null);

  // Subsequent background fetch (force=false with interval elapsed) should NOT re-fetch cached presets
  vInfo.last_fetch = new Date(0);
  const reqCountBg = requests.length;
  await ctrl.fetch("JF2BTANC0R0000001", false);
  const bgPaths = requests.slice(reqCountBg).map((r) => r.pathname);
  assert.ok(
    !bgPaths.some((p) => p.includes("Preset") || p.includes("remoteEngineStartSettings")),
    "Routine background poll must reuse cached climate presets",
  );

  // Verify lock() uses JSON body, retries ServiceAlreadyStarted once, and polls started -> finished
  serviceAlreadyStartedOnce = true;
  const lockOk = await ctrl.lock("JF2BTANC0R0000001");
  assert.equal(lockOk, true);
  const lockReq = requests.find((r) => r.pathname === "/g2v34/service/g2/lock/execute.json");
  assert.equal(lockReq.headers["Content-Type"], "application/json");
  assert.equal(JSON.parse(lockReq.body).pin, "1234");

  // Verify InvalidPIN triggers PINLockoutProtect until updateSavedPin()
  await assert.rejects(() => ctrl.horn("JF2BTANC0R0000001"), InvalidPIN);
  assert.equal(ctrl.invalidPinEntered(), true);
  await assert.rejects(() => ctrl.lock("JF2BTANC0R0000001"), PINLockoutProtect);
  assert.equal(ctrl.updateSavedPin("5678"), true);
  assert.equal(ctrl.invalidPinEntered(), false);

  // 2c. Verify 2FA POST query-param encoding & _authenticated bypass + bounded registration poll timeout
  const twoFaReqs = [];
  const twoFaFetch = async (urlStr, init = {}) => {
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
      // Simulate backend never flipping deviceRegistered to true -> bounded 10-attempt timeout
      return makeResponse({ success: true, data: { deviceRegistered: false, vehicles: [] } });
    }
    return makeResponse({ success: true });
  };
  const conn2fa = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
    fetchImpl: twoFaFetch,
    sleepImpl: instantSleep,
  });
  await assert.rejects(
    () => conn2fa.submitAuthCode("654321"),
    (err) => err instanceof SubaruException && err.message.includes("did not propagate"),
  );
  const verifyReq = twoFaReqs[0];
  assert.equal(verifyReq.method, "POST");
  assert.equal(verifyReq.body, undefined, "2FA verify POST must send empty body");
  assert.ok(
    verifyReq.search.includes("verificationCode=654321"),
    "2FA verify must send query params",
  );
  assert.ok(verifyReq.search.includes("rememberDevice=on"));

  // 2d. Verify bounded _remoteCommand retry cap (3 attempts max on persistent SOA_403)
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
  await assert.rejects(() => soaCtrl.lock("VIN1"), SubaruException);
  assert.equal(soaCount, 3, "Persistent SOA_403 must stop after 3 attempts");

  // 2e. Verify RemoteServiceFailure surfaces data.errorCode + data.errorDescription (and ignores falsy 0/false)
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
        return makeResponse({ success: true, data: { serviceRequestId: `REQ-FAIL-${failCall}` } });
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
  await assert.rejects(
    () => failCtrl.lock("VIN1"),
    (err) =>
      isSubaruError(err, RemoteServiceFailure) && err.message.includes("LOW_FUEL: Fuel too low"),
  );
  await assert.rejects(
    () => failCtrl.lock("VIN1"),
    (err) =>
      isSubaruError(err, RemoteServiceFailure) &&
      err.message.endsWith(": unknown") &&
      !err.message.includes("0") &&
      !err.message.includes("false"),
  );

  // 2f. Verify AbortSignal immediately cancels in-flight fetch without wrapping as SubaruException
  const ac = new AbortController();
  const abortConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
    signal: ac.signal,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
      }),
  });
  const pendingConnect = abortConn.connect();
  ac.abort();
  await assert.rejects(
    () => pendingConnect,
    (err) => err.name === "AbortError",
  );

  // 2g. Account credential lockout latch & G1 PIN lockout (SXM40017)
  let badAuthCalls = 0;
  const authLockConn = new Connection("u@e.com", "wrong", 12_345, "dev", "USA", {
    fetchImpl: async () => {
      badAuthCalls++;
      return makeResponse({ success: false, errorCode: apiConst.API_ERROR_INVALID_CREDENTIALS });
    },
  });
  await assert.rejects(() => authLockConn.connect(), InvalidCredentials);
  await assert.rejects(() => authLockConn.connect(), InvalidCredentials);
  assert.equal(
    badAuthCalls,
    1,
    "authLockout must prevent repeat login attempts after InvalidCredentials",
  );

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
  await assert.rejects(() => g1LockCtrl.lock("G1VIN"), InvalidPIN);
  assert.equal(g1LockCtrl.invalidPinEntered(), true);
  await assert.rejects(() => g1LockCtrl.lock("G1VIN"), PINLockoutProtect);

  // 2h. bumpApiVersion restores apiVersion on failed 404s
  const bumpFailConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
    fetchImpl: async () =>
      makeResponse("<!DOCTYPE html><html><body><h1>Not Found 404</h1></body></html>", {
        status: 404,
      }),
  });
  await assert.rejects(
    () => bumpFailConn.connect(),
    (err) =>
      err instanceof SubaruException &&
      !err.message.includes("<!DOCTYPE") &&
      err.message.includes("Not Found 404"),
  );
  assert.equal(
    bumpFailConn.currentApiVersion,
    "/g2v33",
    "apiVersion must restore when all 404 retries fail",
  );

  // 2i. validateSession empty-jar skip, 401 recovery, baseHeaders on 2FA/validateSession, body timeout, redirect safety
  const vsHeaders = [];
  let vs401Once = true;
  const vsConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
    fetchImpl: async (urlStr, init = {}) => {
      const u = new URL(urlStr);
      vsHeaders.push({ pathname: u.pathname, headers: init.headers });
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
  // Empty jar: must skip /validateSession.json and go straight to /login.json
  await vsConn.validateSession("VIN1");
  assert.equal(
    vsHeaders.some((r) => r.pathname.endsWith("/validateSession.json")),
    false,
  );
  // Populated jar + 401 on validateSession -> resets and re-authenticates
  await vsConn.validateSession("VIN1");
  assert.ok(vsHeaders.some((r) => r.pathname.endsWith("/validateSession.json")));
  const valCall = vsHeaders.find((r) => r.pathname.endsWith("/validateSession.json"));
  assert.ok(valCall.headers["X-Requested-With"], "validateSession must include baseHeaders");
  // 2FA contact call also includes baseHeaders
  await vsConn.connect();
  const contactCall = vsHeaders.find((r) => r.pathname.endsWith("/twoStepAuthContacts.json"));
  assert.ok(contactCall.headers["X-Requested-With"], "2FA contacts must include baseHeaders");

  // Body read timeout inside resp.text() wraps into SubaruException
  const bodyTimeoutConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers(),
      text: async () => {
        const e = new Error("Body timed out");
        e.name = "TimeoutError";
        throw e;
      },
      arrayBuffer: async () => new ArrayBuffer(0),
    }),
  });
  await assert.rejects(
    () => bodyTimeoutConn.connect(),
    (err) => err instanceof SubaruException && err.message.includes("timed out"),
  );

  // Reject HTTP downgrade and cross-host 307 POST redirect
  const downgradeConn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
    fetchImpl: async () =>
      makeResponse("", {
        status: 302,
        headers: { location: "http://mobileapi.prod.subarucs.com/login" },
      }),
  });
  await assert.rejects(() => downgradeConn.connect(), /insecure HTTP redirect/);

  const crossHost307Conn = new Connection("u@e.com", "p", 12_345, "dev", "USA", {
    fetchImpl: async () =>
      makeResponse("", { status: 307, headers: { location: "https://evil.example.com/steal" } }),
  });
  await assert.rejects(() => crossHost307Conn.connect(), /cross-host POST redirect/);

  // 2j. Multi-vehicle sessionLock + InvalidToken/502 mid-poll without double execute + empty odometer + preset preservation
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
        activeSelectedVin = u.searchParams.get("vin");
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
        // Slow yield to try to interleave if sessionLock were missing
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
  // Concurrent fetch(VIN_A) & lock(VIN_B): sessionLock keeps VIN_A telemetry intact, mid-poll 502 does not re-POST lock
  await Promise.all([mvCtrl.fetch("VIN_A", true), mvCtrl.lock("VIN_B")]);
  const infoA = await mvCtrl.getData("VIN_A");
  assert.equal(
    infoA.vehicle_status[sc.ODOMETER],
    null,
    "Empty odometer string must map to BAD_ODOMETER (null), not 0, and must not receive VIN_B 222",
  );
  assert.equal(
    infoA.vehicle_status[sc.DOOR_FRONT_LEFT_POSITION],
    "CLOSED",
    "VIN_A door state must not be corrupted by VIN_B",
  );
  assert.equal(
    lockExecCount,
    1,
    "Mid-poll 502 must continue polling same reqId without re-POSTing execute.json",
  );

  poll502Once = true;
  await mvCtrl.update("VIN_A", true);
  assert.equal(updateExecCount, 1, "Mid-poll 502 on locateStatus must not re-wake vehicle DCM");

  presetFailMode = true;
  await mvCtrl.fetch("VIN_A", true);
  assert.deepEqual(
    await mvCtrl.listClimatePresetNames("VIN_A"),
    ["Full Heat"],
    "Failed climate preset fetch must preserve cached presets",
  );

  // 2k. getVehicleStatus retries InvalidToken/401, returns false on persistent fail without advancing last_fetch,
  //     TPMS ignores BAD_TIRE_PRESSURE (32767) & preserves 0 PSI, resetSessionIfEpoch ignores stale epoch.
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
        if (vsFailHard) {
          return makeResponse({ success: false, errorCode: apiConst.API_ERROR_INVALID_TOKEN });
        }
        if (vsCalls === 1) {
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
  assert.equal(
    await tpmsCtrl.fetch("TPMS_VIN", true),
    true,
    "getVehicleStatus must retry InvalidToken once",
  );
  assert.equal(vsCalls, 2);
  const tpmsData = await tpmsCtrl.getData("TPMS_VIN");
  assert.equal(tpmsData.vehicle_status[sc.TIRE_PRESSURE_FL], 35.2);
  assert.equal(
    tpmsData.vehicle_status[sc.TIRE_PRESSURE_FR],
    0,
    "0 PSI flat tire must not be masked",
  );
  assert.equal(
    tpmsData.vehicle_status[sc.TIRE_PRESSURE_RL],
    null,
    "Numeric 32767 BAD_TIRE_PRESSURE must map to null",
  );
  assert.equal(
    tpmsData.vehicle_status[sc.TIRE_PRESSURE_RR],
    null,
    "String 32767 BAD_TIRE_PRESSURE must map to null",
  );

  // Stale epoch reset must NOT clear active session
  const epochAfter = tpmsCtrl.getSessionEpoch();
  await tpmsCtrl.resetSessionIfEpoch(epoch1 - 1);
  assert.equal(
    tpmsCtrl.getSessionEpoch(),
    epochAfter,
    "Stale expectedEpoch must not reset newer session",
  );

  // Persistent vehicleStatus failure returns false and does not advance last_fetch
  const prevFetchDate = new Date(0);
  tpmsData.last_fetch = prevFetchDate;
  vsFailHard = true;
  assert.equal(await tpmsCtrl.fetch("TPMS_VIN", true), false);
  assert.equal(
    tpmsData.last_fetch.getTime(),
    prevFetchDate.getTime(),
    "Failed fetch must not advance last_fetch",
  );

  // 2l. Upstream v0.7.22rc2 parity: IGNITION_ON normalization, vehicleStatus fuel on Safety-only,
  //     unconditional 401 session clearing + read retry vs no remote-command retry, and apiLock through polling.
  assert.equal(sc.IGNITION_ON, "IGNITION_ON");
  assert.equal(sc.IGNITION_ON_LEGACY, "IGN-ON");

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
    assert.equal(
      ignInfo.vehicle_status[sc.VEHICLE_STATE],
      sc.IGNITION_ON,
      `${apiIgnitionValue} must normalize to sc.IGNITION_ON`,
    );
    assert.equal(
      ignInfo.vehicle_status[sc.REMAINING_FUEL_PERCENT],
      25,
      "Safety-only vehicle must read remainingFuelPercent from vehicleStatus.json",
    );
  }

  // HTTP 401 behavior: vehicleStatus retries once, condition retries once, double-401 clears jar & throws,
  // remote command clears jar & throws without re-POSTing, and apiLock holds through command polling.
  let rcMode = "vs401Once";
  let rcLoginCount = 0;
  let rcLockPosts = 0;
  let rcPollStep = 0;
  const rcEvents = [];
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
        const vin = u.searchParams.get("vin");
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
      // Yield a tick during poll sleep so concurrent tasks would interleave if apiLock were released
      await new Promise((r) => {
        setTimeout(r, 15);
      });
    },
  });
  await rcCtrl.connect();
  assert.equal(rcLoginCount, 1);

  // 1) 401 on vehicleStatus.json clears session once, re-authenticates, and recovers
  assert.equal(await rcCtrl.fetch("RC_VIN_A", true), true);
  assert.equal(rcLoginCount, 2, "401 on vehicleStatus must trigger exactly one re-login");

  // 2) 401 on condition/execute.json clears session once, re-authenticates, and recovers
  rcMode = "cond401Once";
  assert.equal(await rcCtrl.fetch("RC_VIN_A", true), true);
  assert.equal(rcLoginCount, 3, "401 on condition must trigger exactly one re-login");

  // 3) Persistent 401 on condition/execute.json rejects with HttpUnauthorizedError AND leaves cookieJar cleared
  rcMode = "cond401Always";
  await assert.rejects(() => rcCtrl.fetch("RC_VIN_A", true), HttpUnauthorizedError);
  assert.equal(
    rcCtrl.connection.cookieJar.size,
    0,
    "Final 401 failure must still clear stale session cookies",
  );

  // Next call recovers cleanly by re-authenticating because cookies were cleared
  rcMode = "ok";
  assert.equal(await rcCtrl.fetch("RC_VIN_A", true), true);

  // 4) 401 on remote command clears session and rejects immediately WITHOUT re-POSTing execute.json
  rcMode = "lock401";
  const loginsBeforeLock = rcLoginCount;
  await assert.rejects(() => rcCtrl.lock("RC_VIN_A"), HttpUnauthorizedError);
  assert.equal(rcLockPosts, 1, "Remote command must NOT be retried on HTTP 401");
  assert.equal(rcLoginCount, loginsBeforeLock, "No automatic re-login inside rejected command");
  assert.equal(
    rcCtrl.connection.cookieJar.size,
    0,
    "401 on remote command must clear session cookies so next call re-authenticates",
  );

  // 5) Next lock succeeds after re-auth, and apiLock prevents concurrent fetch(RC_VIN_B) from switching VIN mid-poll
  rcEvents.length = 0;
  rcPollStep = 0;
  await Promise.all([rcCtrl.lock("RC_VIN_A"), rcCtrl.fetch("RC_VIN_B", true)]);
  const lockPostIdx = rcEvents.indexOf("lock:post");
  const lockDoneIdx = rcEvents.indexOf("lock:poll:2");
  const selectBIdx = rcEvents.indexOf("select:RC_VIN_B");
  assert.ok(lockPostIdx >= 0 && lockDoneIdx > lockPostIdx, "Lock command must poll to completion");
  assert.ok(
    selectBIdx === -1 || selectBIdx < lockPostIdx || selectBIdx > lockDoneIdx,
    `apiLock must prevent select:RC_VIN_B from interleaving during lock polling: ${rcEvents.join(", ")}`,
  );

  console.log("   ✓ Connection & Controller protocol, redirect, retry, and abort tests passed");
}

// ============================================================================
// 3. SubaruClient Integration Tests (2FA, Persistence, Telemetry, Concurrency)
// ============================================================================
const FIXED_NOW_MS = () => 1_800_000_000_000;

async function testSubaruClientIntegration() {
  console.log(
    "3. Testing SubaruClient 2FA lifecycle, leftover fields, telemetry, concurrency & retry...",
  );

  // 3a. Contact-method resolution unit tests
  const methods = {
    altEmail: "alt@example.com",
    userName: "primary@example.com",
    mobileBackup: "555-000-0000",
    phone: "***-***-1234",
    secondaryPhone: null,
    blank: "   ",
  };
  assert.equal(resolveContactMethod("email", methods), "userName");
  assert.equal(resolveContactMethod("sms", methods), "phone");
  assert.equal(resolveContactMethod("userName", methods), "userName");
  assert.equal(resolveContactMethod("USERNAME", methods), "userName");
  assert.equal(resolveContactMethod("PHONE", methods), "phone");
  assert.equal(resolveContactMethod("secondaryPhone", methods), null);
  assert.equal(resolveContactMethod("blank", methods), null);
  assert.equal(resolveContactMethod("not-a-valid-option", methods), null);
  assert.equal(resolveContactMethod("sms", { userName: "u***@example.com", phone: null }), null);
  assert.equal(
    resolveContactMethod("email", { email1: "a@b.com", email2: "c@d.com" }),
    null,
    "Ambiguous email keys must return null",
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-subarulink-client-test-"));
  const sessionFilePath = path.join(tmpDir, "subarulink", "2fa-session.json");
  const stateFilePath = path.join(tmpDir, "subarulink", "subarulink.cfg");

  try {
    // 3b. Verify default paths stay strictly inside storagePath
    const pathCheck = new SubaruClient(
      createSilentLogger(),
      { platform: "SubaruLink", name: "SubaruLink" },
      tmpDir,
    );
    assert.equal(pathCheck.stateFilePath, stateFilePath);
    assert.equal(pathCheck.twoFactorSessionFilePath, sessionFilePath);

    // Build a configurable mock Subaru backend
    function createMockBackend(opts = {}) {
      const state = {
        registered: opts.registered ?? false,
        rejectCodeRequest: opts.rejectCodeRequest ?? false,
        networkOutage: opts.networkOutage ?? false,
        stale2faSession: opts.stale2faSession ?? false,
        slowFetchMs: opts.slowFetchMs ?? 0,
        transient401Once: opts.transient401Once ?? false,
        perm401: opts.perm401 ?? false,
        events: [],
        connectCalled: false,
      };

      const fetchImpl = async (urlStr, init = {}) => {
        const u = new URL(urlStr);
        const cookieHdr = init.headers?.Cookie || "";

        if (state.networkOutage) {
          throw new TypeError("fetch failed: ENOTFOUND");
        }

        if (u.pathname.endsWith("/login.json")) {
          state.connectCalled = true;
          state.events.push({ type: "login" });
          if (state.perm401) {
            return makeResponse(
              "<!DOCTYPE html><html><body><h1>Oops! AdminPortal</h1></body></html>",
              { status: 401 },
            );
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
            return makeResponse(
              "<!DOCTYPE html><html><body><h1>Session Expired</h1></body></html>",
              { status: 401 },
            );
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
            return makeResponse(
              "<!DOCTYPE html><html><body><h1>Oops! AdminPortal</h1></body></html>",
              { status: 401 },
            );
          }
          return makeResponse({ success: true });
        }

        if (u.pathname.endsWith("/vehicleStatus.json")) {
          if (state.slowFetchMs > 0) {
            await new Promise((r) => {
              setTimeout(r, state.slowFetchMs);
            });
          }
          // Return different odometer based on current selected vehicle tracked via last selectVehicle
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
          const body = init.body ? JSON.parse(init.body) : {};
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

      // Wrap fetchImpl to also record selectVehicle VIN for telemetry differentiation
      const wrappedFetch = async (urlStr, init) => {
        const u = new URL(urlStr);
        if (u.pathname.endsWith("/selectVehicle.json")) {
          state.events.push({ type: "select", vin: u.searchParams.get("vin") });
        }
        return fetchImpl(urlStr, init);
      };

      return { state, fetchImpl: wrappedFetch };
    }

    const resetFiles = () => {
      fs.rmSync(sessionFilePath, { force: true });
      fs.rmSync(stateFilePath, { force: true });
    };

    // 3c. Unmatched contact method fails cleanly, never logs "code sent", never advertises null
    resetFiles();
    {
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
      assert.equal(await client.start(), false);
      await client.stop();
      assert.ok(
        logger.logs.some((l) => l.level === "error" && l.msg.includes("not-a-valid-option")),
      );
      assert.ok(!logger.logs.some((l) => l.msg.includes("verification code sent")));
      assert.ok(!logger.logs.some((l) => l.msg.includes("secondaryPhone")));
      assert.equal(fs.existsSync(sessionFilePath), false);
    }

    // 3d. Rejected requestAuthCode fails cleanly
    resetFiles();
    {
      const logger = createSilentLogger();
      const { fetchImpl } = createMockBackend({ registered: false, rejectCodeRequest: true });
      const client = new SubaruClient(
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
        { fetchImpl, sleepImpl: instantSleep },
      );
      assert.equal(await client.start(), false);
      await client.stop();
      assert.ok(logger.logs.some((l) => l.level === "error" && l.msg.includes("rejected")));
      assert.equal(fs.existsSync(sessionFilePath), false);
    }

    // 3e. Full 2FA restart lifecycle:
    //     send code -> duplicate-restart guard -> non-6-digit typo -> wrong code -> valid code pre-connect
    //     -> leftover 2FA fields boot cleanly -> device revocation ignores consumed hash!
    resetFiles();
    {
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
      assert.equal(await c1.start(), false);
      await c1.stop();
      assert.ok(
        logger.logs.some((l) => l.level === "warn" && l.msg.includes('sent via "userName"')),
      );
      assert.ok(fs.existsSync(sessionFilePath));
      assert.equal(fs.statSync(sessionFilePath).mode & 0o777, 0o600);
      const savedSess = JSON.parse(fs.readFileSync(sessionFilePath, "utf8"));
      assert.equal(savedSess.requested_method, "userName");
      assert.ok(savedSess.created_at < 2_000_000_000, "created_at must be Unix epoch seconds");

      // Step 2: Back-to-back restart with same method ("email") -> suppressed by duplicate-restart guard!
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
      assert.equal(await cDup.start(), false);
      await cDup.stop();
      assert.equal(
        bDup.state.events.filter((e) => e.type === "request_2fa").length,
        0,
        "Duplicate-restart guard must suppress second code request for same method",
      );
      assert.ok(
        logger.logs.some((l) => l.level === "warn" && l.msg.includes("recently requested")),
      );

      // Step 3: Non-6-digit typo ("12345") -> 0 submit_2fa, 0 login, session preserved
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
      assert.equal(await cTypo.start(), false);
      await cTypo.stop();
      assert.equal(bTypo.state.events.length, 0);
      assert.ok(fs.existsSync(sessionFilePath));

      // Step 4: Wrong 6-digit code ("000000") -> 1 pre-connect submit_2fa with JSESSIONID, 0 login, session preserved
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
      assert.equal(await cWrong.start(), false);
      await cWrong.stop();
      const wrongSubmits = bWrong.state.events.filter((e) => e.type === "submit_2fa");
      assert.equal(wrongSubmits.length, 1);
      assert.equal(wrongSubmits[0].connectedBefore, false);
      assert.equal(wrongSubmits[0].hasJsess, true);
      assert.equal(bWrong.state.events.filter((e) => e.type === "login").length, 0);
      assert.ok(fs.existsSync(sessionFilePath));

      // Step 5: Valid 6-digit code ("654321") -> pre-connect succeeds, deletes 2fa-session.json, saves consumed hash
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
      assert.equal(await cOk.start(), true);
      const vehicles = await cOk.discoverVehicles();
      assert.equal(vehicles.length, 2);
      await cOk.stop();
      assert.equal(fs.existsSync(sessionFilePath), false);
      const cfgAfter2fa = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
      assert.equal(
        cfgAfter2fa.consumed_2fa_code_hash,
        computeConsumed2faCodeHash(cfgAfter2fa.device_id, "654321"),
      );
      assert.ok(
        !logger.logs.some((l) => l.msg.includes("SYNTHETIC_2FA_TOKEN_001")),
        "Cookie values must never appear in logs",
      );

      // Step 6: Restart with LEFTOVER 2FA fields while registered -> connects cleanly, zero warnings, preserves hash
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
      assert.equal(await cLeftover.start(), true);
      await cLeftover.stop();
      assert.equal(logger.logs.filter((l) => l.level === "warn").length, 0);
      assert.equal(bLeftover.state.events.filter((e) => e.type === "submit_2fa").length, 0);
      const cfgPreserved = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
      assert.equal(
        cfgPreserved.consumed_2fa_code_hash,
        cfgAfter2fa.consumed_2fa_code_hash,
        "subarulink.cfg rewrite must preserve consumed_2fa_code_hash",
      );

      // Step 7: Device later revoked in MySubaru with leftover 654321 still in config.json ->
      //         consumed hash blocks stale submission (0 submit_2fa) and requests fresh code via email!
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
        {
          fetchImpl: bRevoked.fetchImpl,
          sleepImpl: instantSleep,
          nowMs: () => fixedNow() + 300_000,
        },
      );
      assert.equal(await cRevoked.start(), false);
      await cRevoked.stop();
      assert.equal(
        bRevoked.state.events.filter((e) => e.type === "submit_2fa").length,
        0,
        "Consumed 2FA code must NOT be submitted after device revocation",
      );
      assert.equal(
        bRevoked.state.events.filter((e) => e.type === "request_2fa").length,
        1,
        "Revoked device with stale code must fall through to requesting a fresh code",
      );
      assert.ok(fs.existsSync(sessionFilePath));

      // Step 8: Revoked device restarts AGAIN while fresh 2fa-session.json exists and stale 654321 is still in config ->
      //         MUST still ignore stale 654321 BEFORE pre-connect check (0 submit_2fa)!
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
      assert.equal(await cRevoked2.start(), false);
      await cRevoked2.stop();
      assert.equal(
        bRevoked2.state.events.filter((e) => e.type === "submit_2fa").length,
        0,
        "Consumed code check must run BEFORE pre-connect verification",
      );
    }

    // 3f. Startup network outage preserves 2fa-session.json & stale 401 session falls back cleanly
    resetFiles();
    {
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
      assert.equal(await cReq.start(), false);
      await cReq.stop();
      assert.ok(fs.existsSync(sessionFilePath));

      // Outage during verification preserves 2fa-session.json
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
      assert.equal(await cOut.start(), false);
      await cOut.stop();
      assert.ok(fs.existsSync(sessionFilePath), "Startup outage must preserve 2fa-session.json");

      // Stale 401 session falls back to connect() -> submitAuthCode() and succeeds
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
      assert.equal(await cStale.start(), true);
      await cStale.stop();
      assert.equal(fs.existsSync(sessionFilePath), false);

      // Propagation timeout after OTP acceptance persists consumed hash and never re-submits OTP
      resetFiles();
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
              return makeResponse({
                success: true,
                data: { deviceRegistered: false, vehicles: [] },
              });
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
      assert.equal(await propClient.start(), false);
      assert.equal(
        propVerifyCount,
        1,
        "OTP accepted before propagation timeout must not be re-submitted",
      );
      const savedCfg = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
      assert.equal(
        savedCfg.consumed_2fa_code_hash,
        computeConsumed2faCodeHash(1_730_009_999, "654321"),
      );
      await propClient.stop();

      // Pre-connect 2FA InvalidCredentials during propagation poll must not double login attempts
      resetFiles();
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
      assert.equal(badPwdRes.ready, false);
      assert.equal(badPwdRes.retryable, false);
      assert.equal(
        badPwdLoginCount,
        1,
        "InvalidCredentials during pre-connect 2FA must not fall through to second login",
      );
      await cBadPwd.stop();
    }

    // 3g. Interactive initialize() / request2fa() / submit2fa()
    resetFiles();
    {
      const logger = createSilentLogger();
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
      assert.equal(rInit.status, "2fa_required");
      assert.equal(rInit.contactMethods.secondaryPhone, undefined);
      const rSms = await cInt.request2fa("sms");
      assert.equal(rSms.success, true);
      assert.equal(rSms.contactMethod, "phone");
      const rBad = await cInt.submit2fa("123");
      assert.equal(rBad.success, false);
      const rOk = await cInt.submit2fa("654321");
      assert.equal(rOk.success, true);
      assert.equal(rOk.deviceRegistered, true);
      await cInt.stop();
    }

    // 3h. Standard session: CLI config parity, telemetry, °F->°C, 0-values, commands & transient 401 retry
    resetFiles();
    {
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

      assert.equal(await client.start(), true);
      const cfgStat = fs.statSync(stateFilePath);
      assert.equal(cfgStat.mode & 0o777, 0o600);
      const cfgData = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
      assert.equal(cfgData.default_vin, "JF2BTANC0R0000001");
      assert.equal(cfgData.save_creds, "Y");
      assert.equal(cfgData.remote_start_preset, "Full Heat");

      const t1 = await client.getTelemetry("JF2BTANC0R0000001", { force: true });
      assert.equal(t1.odometer, 12_450);
      assert.equal(t1.doors.front_left_door, "OPEN");
      assert.equal(t1.doors.hood, undefined);
      assert.equal(t1.windows.front_left_window, "CLOSE");
      assert.equal(t1.windows.sunroof, "TILT");
      assert.equal(t1.windows.rear_left_window, undefined);
      assert.equal(t1.locks.front_left_lock, "UNLOCKED");
      assert.equal(t1.external_temp, 20.0, "Expected 68°F converted to 20.0°C");
      assert.equal(t1.battery_voltage, 12.6);
      assert.deepEqual(t1.raw, {}, "VehicleTelemetry.raw must stay empty to avoid leaking PII");

      const t2 = await client.getTelemetry("JF2GTAPC0P0000002", { force: true });
      assert.equal(t2.odometer, 0, "Odometer 0 must be preserved");
      assert.equal(t2.dist_to_empty, 0, "DTE 0 must be preserved");
      assert.equal(t2.ev_charge_percent, 0, "EV charge 0% must be preserved");
      assert.equal(t2.avg_fuel, null, "Sentinel 16383 must map to null");

      // Case-insensitive remote_start preset & unlock door mode
      assert.equal(
        await client.executeCommand("JF2BTANC0R0000001", "remote_start", {
          preset: "winter defrost",
        }),
        true,
      );
      assert.equal(
        await client.executeCommand("JF2BTANC0R0000001", "unlock", { door: "DRIVERS_DOOR" }),
        true,
      );
      const unlockCmd = backend.state.events.find(
        (e) => e.type === "cmd" && e.pathname.endsWith("/unlock/execute.json"),
      );
      assert.equal(unlockCmd.body[sc.WHICH_DOOR], sc.DRIVERS_DOOR);

      // Non-forced telemetry poll before fetchInterval returns null (does not replay stale state)
      assert.equal(await client.getTelemetry("JF2BTANC0R0000001", { force: false }), null);

      // -64 externalTemp must not shadow valid fallback temp; numeric 16383 and non-scalar arrays ([], [16383]) filtered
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
                return makeResponse({
                  success: true,
                  data: { result: { externalTemp: -64 } },
                });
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
      assert.equal(await sentinelClient.start(), true);
      const sentTel = await sentinelClient.getTelemetry("JF2BTANC0R0000001", { force: true });
      assert.equal(
        sentTel.external_temp,
        21,
        "-64 in condition must fall back to vehicleStatus externalTemp",
      );
      assert.equal(sentTel.dist_to_empty, null, "Numeric 16383 sentinel must map to null");
      assert.equal(
        sentTel.remaining_fuel_percent,
        null,
        "Numeric 16383 fuel sentinel must map to null",
      );
      const arrayTel = await sentinelClient.getTelemetry("JF2BTANC0R0000001", { force: true });
      assert.equal(
        arrayTel.external_temp,
        21,
        "Non-scalar [] in condition must fall back to vehicleStatus externalTemp",
      );
      assert.equal(
        arrayTel.battery_voltage,
        null,
        "Non-scalar [16383] must be skipped rather than coerced",
      );
      assert.equal(
        arrayTel.remaining_fuel_percent,
        null,
        "Non-scalar [16383] fuel must map to null",
      );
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
        assert.equal(await legacyClient.start(), true);
        await legacyClient.initialize();
        const runtimeNotices = legacyLogs.logs.filter(
          (l) =>
            l.level === "info" && l.msg.includes(legacyRuntimePath) && l.msg.includes("Python"),
        );
        assert.equal(
          runtimeNotices.length,
          1,
          "Legacy .runtime cleanup notice must be logged once",
        );
        assert.ok(fs.existsSync(legacyRuntimePath), "Plugin must never auto-delete .runtime");
        await legacyClient.stop();
      } finally {
        fs.rmSync(legacyTmpDir, { recursive: true, force: true });
      }

      // Concurrent stop() during initialize() must not throw TypeError or mark initialized=true
      let resolveSlowLogin;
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
          fetchImpl: async () =>
            new Promise((r) => {
              resolveSlowLogin = r;
            }),
          sleepImpl: instantSleep,
        },
      );
      const initPromise = raceClient.startDetailed();
      await waitFor(() => Boolean(resolveSlowLogin));
      const stopPromise = raceClient.stop();
      resolveSlowLogin(
        makeResponse({ success: true, data: { deviceRegistered: true, vehicles: [] } }),
      );
      const raceRes = await initPromise;
      await stopPromise;
      assert.equal(raceRes.ready, false);
      assert.equal(raceRes.retryable, false);

      // Transient HTTP 401 -> resetSession() retry succeeds
      backend.state.transient401Once = true;
      const recovered = await client.getTelemetry("JF2BTANC0R0000001", { force: true });
      assert.equal(recovered.vin, "JF2BTANC0R0000001");

      // Permanent HTTP 401 fails cleanly (HTML stripped by formatLogError)
      backend.state.perm401 = true;
      await assert.rejects(
        () => client.getTelemetry("JF2BTANC0R0000001", { force: true }),
        (err) => {
          const clean = formatLogError(err);
          assert.ok(!clean.includes("<!DOCTYPE"));
          assert.ok(!clean.includes("JSESSIONID"));
          assert.ok(clean.includes("/login.json"));
          return true;
        },
      );

      await client.stop();
    }

    console.log(
      "   ✓ SubaruClient 2FA, leftover fields, revocation, telemetry & retry tests passed",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ============================================================================
// 4. Homebridge v2 Cached PlatformAccessory Restart & Log Hygiene Tests
// ============================================================================
async function testHomebridgeV2CachedAccessoryRestart() {
  console.log(
    "4. Testing Homebridge v2 API registration, cached PlatformAccessory restart & log hygiene...",
  );
  const hapWarnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => {
    const line = args.map(String).join(" ");
    if (line.includes("HAP-NodeJS WARNING")) {
      hapWarnings.push(line);
    }
    origWarn(...args);
  };

  try {
    const api = new HomebridgeAPI();
    const initializer = typeof pluginEntry === "function" ? pluginEntry : pluginEntry.default;
    assert.equal(
      typeof initializer,
      "function",
      "Plugin entrypoint must export initializer function",
    );
    initializer(api);

    const logger = createSilentLogger();
    const baseConfig = {
      platform: "SubaruLink",
      name: "SubaruLink",
      defaultPreset: "Full Heat",
      additionalPresets: ["Full Cool", "Auto", "Morning (Warm)!"],
      exposeTailgateUnlockSwitch: true,
      exposeLightsSwitch: true,
      exposeHornSwitch: true,
      exposeLocateSwitch: true,
      exposeDoorWindowSensors: true,
    };

    const platform = new SubaruLinkPlatform(logger, baseConfig, api);

    const mockTelemetry = {
      vin: "JF2GTAPC0P0000002",
      odometer: 8500,
      external_temp: 18.5,
      ev_charge_percent: 82,
      ev_charger_state: "CHARGING",
      doors: { front_left_door: "OPEN", front_right_door: "CLOSED" },
      windows: { front_left_window: "CLOSE", sunroof: "TILT" },
      locks: { front_left_lock: "UNLOCKED", front_right_lock: "LOCKED" },
      raw: {},
    };

    platform.bridge = {
      hasActiveCommand: () => false,
      getTelemetry: async () => mockTelemetry,
      executeCommand: async () => true,
    };

    const vehicle = {
      vin: "JF2GTAPC0P0000002",
      name: "Crosstrek PHEV",
      model_year: "2024",
      model_name: "Crosstrek Hybrid",
      api_gen: "g2",
      is_ev: true,
      has_remote: true,
      has_res: true,
      has_safety: true,
      has_subscription: true,
      has_tpms: true,
      has_sunroof: true,
      climate_presets: ["Full Heat", "Full Cool", "Auto"],
    };

    const uuid = api.hap.uuid.generate(`subarulink-${vehicle.vin}`);
    const accessory = new api.platformAccessory(vehicle.name, uuid);

    const handler1 = new SubaruVehicleAccessory(platform, accessory, vehicle);
    await handler1.refreshTelemetry({ force: true });
    accessory._associatedHAPAccessory.validateAccessory(false);

    const { Service, Characteristic } = api.hap;
    assert.equal(
      accessory
        .getServiceById(Service.ContactSensor, "sensor-front_left_door")
        .getCharacteristic(Characteristic.ContactSensorState).value,
      Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.ContactSensor, "sensor-front_left_window")
        .getCharacteristic(Characteristic.ContactSensorState).value,
      Characteristic.ContactSensorState.CONTACT_DETECTED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.ContactSensor, "sensor-sunroof")
        .getCharacteristic(Characteristic.ContactSensorState).value,
      Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.LockMechanism, "lock-doors")
        .getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.UNSECURED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.TemperatureSensor, "ext-temp")
        .getCharacteristic(Characteristic.CurrentTemperature).value,
      18.5,
    );
    assert.equal(
      accessory
        .getServiceById(Service.Battery, "ev-battery")
        .getCharacteristic(Characteristic.BatteryLevel).value,
      82,
    );
    handler1.dispose();

    // Boot #2: Cached accessory restart with modified config
    platform.config.defaultPreset = "Winter Defrost";
    platform.config.additionalPresets = ["Full Cool"];
    platform.config.exposeHornSwitch = false;

    const handler2 = new SubaruVehicleAccessory(platform, accessory, vehicle);
    accessory._associatedHAPAccessory.validateAccessory(false);

    assert.equal(accessory.getServiceById(Service.Switch, "remote-start-auto"), undefined);
    assert.equal(accessory.getServiceById(Service.Switch, "remote-start-morning-warm"), undefined);
    assert.equal(accessory.getServiceById(Service.Switch, "panic-horn"), undefined);
    assert.equal(
      accessory
        .getServiceById(Service.Switch, "remote-start-primary")
        .getCharacteristic(Characteristic.ConfiguredName).value,
      "Crosstrek PHEV Remote Start - Winter Defrost",
    );
    assert.deepEqual(hapWarnings, [], `Unexpected HAP-NodeJS warnings: ${hapWarnings.join("; ")}`);
    handler2.dispose();

    // Boot #3: Migrate cached accessory stateful -> stateless buttons mode (even if switches had stale On=true)
    accessory
      .getServiceById(Service.Switch, "remote-start-primary")
      .updateCharacteristic(Characteristic.On, true);
    platform.config.useStatelessButtons = true;
    const handler3 = new SubaruVehicleAccessory(platform, accessory, vehicle);
    accessory._associatedHAPAccessory.validateAccessory(false);
    assert.equal(accessory.getServiceById(Service.LockMechanism, "lock-doors"), undefined);
    assert.ok(accessory.getServiceById(Service.Switch, "button-lock"));
    assert.ok(accessory.getServiceById(Service.Switch, "button-unlock"));
    assert.ok(accessory.getServiceById(Service.Switch, "button-remote-stop"));
    assert.equal(
      accessory
        .getServiceById(Service.Switch, "remote-start-primary")
        .getCharacteristic(Characteristic.On).value,
      false,
    );
    handler3.dispose();

    // Boot #4: Migrate cached accessory stateless buttons -> stateful mode (LockMechanism starts SECURED)
    platform.config.useStatelessButtons = false;
    const handler4 = new SubaruVehicleAccessory(platform, accessory, vehicle);
    accessory._associatedHAPAccessory.validateAccessory(false);
    const migratedLock = accessory.getServiceById(Service.LockMechanism, "lock-doors");
    assert.ok(migratedLock);
    assert.equal(
      migratedLock.getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.SECURED,
    );
    assert.equal(
      migratedLock.getCharacteristic(Characteristic.LockTargetState).value,
      Characteristic.LockTargetState.SECURED,
    );
    assert.equal(accessory.getServiceById(Service.Switch, "button-lock"), undefined);
    assert.equal(accessory.getServiceById(Service.Switch, "button-unlock"), undefined);
    assert.equal(accessory.getServiceById(Service.Switch, "button-remote-stop"), undefined);
    assert.deepEqual(
      hapWarnings,
      [],
      `Unexpected HAP-NodeJS warnings after mode switch: ${hapWarnings.join("; ")}`,
    );

    // Log hygiene: nested HTML sanitization, VIN redaction & device ID masking
    const rawHtmlErr = `SubaruException: HTTP 401: <!DOCTYPE html>\n<html><body><h1>Oops!</h1></body></html>\nRequestInfo(url=URL('https://mobileapi.prod.subarucs.com/g2v33/validateSession.json?vin=JF2BTANC0R0000001'), headers={'Cookie': 'JSESSIONID=SECRET123'})`;
    const sanitized = formatLogError(new Error(rawHtmlErr));
    assert.ok(!sanitized.includes("\n"));
    assert.ok(!sanitized.includes("JSESSIONID"));
    assert.ok(!sanitized.includes("<!DOCTYPE"));
    assert.ok(!/JF2BTANC0R0000001/i.test(sanitized), `VIN leaked in formatLogError: ${sanitized}`);
    assert.ok(sanitized.includes("/g2v33/validateSession.json"));
    assert.ok(sanitized.includes("[VIN]"));

    assert.equal(
      redactVins("Vehicle JF2BTANC0R0000001 and 12345678901234567 and ABCDEFGHIJKLMNOPQ"),
      "Vehicle [VIN] and 12345678901234567 and ABCDEFGHIJKLMNOPQ",
    );
    assert.equal(maskIdentifier(1_730_001_234), "…1234");
    assert.equal(maskIdentifier("999"), "…");

    const nestedHtmlErr =
      "HTTP 502: <html><body><h1>502 <scrip<script>t>alert(1)</script> Bad <script Gateway</h1></body></html>";
    const sanitizedNested = formatLogError(new Error(nestedHtmlErr));
    assert.ok(!sanitizedNested.includes("<") && !sanitizedNested.includes(">"));
    assert.ok(sanitizedNested.includes("502"));

    const fragmentErr =
      "HTTP 503: <body><h1>503 Service Unavailable</h1><script>alert(1)</script ><style>body{}</style ><script>alert(2)</body> [/g2v33/login.json]";
    const sanitizedFrag = formatLogError(new Error(fragmentErr));
    assert.ok(
      !sanitizedFrag.includes("<") &&
        !sanitizedFrag.includes(">") &&
        !sanitizedFrag.includes("alert(1)") &&
        !sanitizedFrag.includes("alert(2)") &&
        !sanitizedFrag.includes("body{}"),
    );
    assert.ok(sanitizedFrag.includes("503 Service Unavailable"));
    assert.equal(
      formatLogError({ message: "HTTP 503 Service Unavailable" }),
      "HTTP 503 Service Unavailable",
    );

    // Non-array additionalPresets & bounded polling intervals (no 32-bit timer overflow) + non-remote wake skip + startup retry
    const retryApi = new HomebridgeAPI();
    const retryPlat = new SubaruLinkPlatform(
      createSilentLogger(),
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "driver@example.com",
        password: "secret",
        pin: "1234",
        additionalPresets: "not-an-array",
        fetchIntervalMinutes: 999_999,
        updateIntervalMinutes: 43_200,
      },
      retryApi,
    );
    retryPlat.bridge = {
      startDetailed: async () => ({ ready: false, retryable: true }),
      start: async () => false,
      stop: async () => {},
    };
    await retryPlat["initializePlatform"]();
    assert.ok(retryPlat["retryTimer"], "Transient boot failure must schedule retry timer");
    retryApi.emit("shutdown");
    assert.equal(retryPlat["retryTimer"], undefined, "Shutdown must clear retry timer");

    const nonRemotePlat = new SubaruLinkPlatform(
      createSilentLogger(),
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "driver@example.com",
        password: "secret",
        pin: "1234",
        updateIntervalMinutes: 43_200,
      },
      new HomebridgeAPI(),
    );
    nonRemotePlat["setupPollingTimers"]([{ ...vehicle, has_remote: false }]);
    assert.equal(
      nonRemotePlat["wakeTimer"],
      undefined,
      "wakeTimer must not be created for non-remote vehicles",
    );
    clearInterval(nonRemotePlat["pollTimer"]);
    nonRemotePlat.commandQueue.dispose();

    const nonArrAcc = new api.platformAccessory("SafePreset", api.hap.uuid.generate("safe-preset"));
    const nonArrHandler = new SubaruVehicleAccessory(retryPlat, nonArrAcc, vehicle);
    nonArrHandler.dispose();

    logger.logs.length = 0;
    platform.bridge.getTelemetry = async () => {
      throw new Error(rawHtmlErr);
    };
    await handler4.refreshTelemetry({ wake: false, force: false });
    await handler4.refreshTelemetry({ wake: false, force: false });
    assert.equal(logger.logs.filter((l) => l.level === "warn").length, 0);
    await handler4.refreshTelemetry({ wake: false, force: false });
    const warns = logger.logs.filter((l) => l.level === "warn");
    assert.equal(warns.length, 1);
    assert.ok(!warns[0].msg.includes("JSESSIONID") && !warns[0].msg.includes("\n"));
    assert.ok(!/JF2BTANC0R0000001/i.test(warns[0].msg));

    // Verify SubaruClient, Connection & Platform logs do not leak raw VINs or full device IDs
    const hygieneLogs = createSilentLogger();
    const hygieneTmp = fs.mkdtempSync(path.join(os.tmpdir(), "subaru-hygiene-"));
    try {
      const conn = new Connection("driver@example.com", "secret", 1_730_001_234, "hb", "USA", {
        fetchImpl: async (url) => {
          const pathname = new URL(String(url)).pathname;
          if (pathname.endsWith("/validateSession.json")) {
            return makeResponse({ success: true });
          }
          if (pathname.endsWith("/selectVehicle.json")) {
            return makeResponse({ success: true, data: { vin: "JF2BTANC0R0000001" } });
          }
          return makeResponse({
            success: true,
            data: {
              deviceRegistered: true,
              vehicles: [{ vin: "JF2BTANC0R0000001" }, { vin: "JF2GTAPC0P0000002" }],
            },
          });
        },
        logger: hygieneLogs,
      });
      await conn.connect();
      await conn.validateSession("JF2BTANC0R0000001");

      const hygieneClient = new SubaruClient(
        hygieneLogs,
        {
          platform: "SubaruLink",
          name: "SubaruLink",
          username: "driver@example.com",
          password: "secret",
          pin: "1234",
          deviceId: 1_730_001_234,
          vin: "JF2BTANC0R0000001",
        },
        hygieneTmp,
        {
          fetchImpl: async (url) => {
            const pathname = new URL(String(url)).pathname;
            if (pathname.endsWith("/login.json")) {
              return makeResponse({
                success: true,
                data: { deviceRegistered: true, vehicles: [{ vin: "JF2BTANC0R0000001" }] },
              });
            }
            if (pathname.endsWith("/selectVehicle.json")) {
              return makeResponse({
                success: true,
                data: {
                  vin: "JF2BTANC0R0000001",
                  vehicleName: "Outback",
                  modelYear: "2024",
                  modelName: "Outback",
                  features: ["g2"],
                  subscriptionFeatures: ["REMOTE"],
                  subscriptionStatus: "ACTIVE",
                },
              });
            }
            return makeResponse({ success: true, data: {} });
          },
          sleepImpl: instantSleep,
        },
      );
      await hygieneClient.start();
      const hygienePlatform = new SubaruLinkPlatform(
        hygieneLogs,
        {
          platform: "SubaruLink",
          name: "SubaruLink",
          username: "driver@example.com",
          password: "secret",
          pin: "1234",
          vin: "JF2BTANC0R0000009",
        },
        api,
      );
      hygienePlatform.bridge = {
        start: async () => true,
        discoverVehicles: async () => [vehicle],
        hasActiveCommand: () => false,
        getTelemetry: async () => mockTelemetry,
        executeCommand: async () => true,
        stop: async () => {},
      };
      await hygienePlatform["initializePlatform"]();
      for (const entry of hygieneLogs.logs) {
        assert.ok(!/JF2BTANC0R000000[19]/i.test(entry.msg), `Raw VIN leaked in log: ${entry.msg}`);
        assert.ok(!entry.msg.includes("1730001234"), `Full deviceId leaked in log: ${entry.msg}`);
      }
      assert.ok(hygieneLogs.logs.some((e) => e.msg.includes("…1234")));
      api.emit("shutdown");
      await hygieneClient.stop();
    } finally {
      fs.rmSync(hygieneTmp, { recursive: true, force: true });
    }

    handler4.dispose();
    console.log(
      "   ✓ Homebridge v2 cached PlatformAccessory restart, mode migration, HAP validation & log hygiene passed",
    );
  } finally {
    console.warn = origWarn;
  }
}

// ============================================================================
// 5. Offline Homebridge Verification Self-Check (Manifests + Real Homebridge)
// ============================================================================
async function testHomebridgeVerificationSelfCheck() {
  console.log("5. Running offline Homebridge Verified Plugin self-check...");

  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "config.schema.json"), "utf8"));

  // Manifest assertions matching homebridge/plugins automated checker
  assert.equal(pkg.dependencies, undefined, "Zero runtime dependencies expected");
  assert.equal(pkg.peerDependencies, undefined, "homebridge must NOT be in peerDependencies");
  assert.ok(pkg.homepage?.startsWith("https://"));
  assert.ok(pkg.bugs?.url?.startsWith("https://github.com/"));
  assert.ok(pkg.keywords.includes("homebridge-plugin"));
  assert.ok(pkg.keywords.includes("supports-hap"));
  for (const forbidden of ["preinstall", "install", "postinstall"]) {
    assert.equal(pkg.scripts?.[forbidden], undefined, `Forbidden script: ${forbidden}`);
  }
  assert.equal(pkg.scripts?.prepack, "pnpm run build");
  assert.equal(schema.pluginAlias, "SubaruLink");
  assert.equal(schema.pluginType, "platform");
  assert.equal(schema.schema.properties.pin["x-schema-form"]?.type, "password");
  assert.equal(schema.schema.properties.useStatelessButtons?.default, false);
  assert.equal(schema.schema.properties.commandGapSeconds?.default, 2);
  assert.ok(Array.isArray(schema.schema.properties.twoFactorContactMethod.oneOf));

  // Verify zero process.env matches across all published JS/MJS files
  const scanFiles = [path.join(PLUGIN_ROOT, "scripts", "interactive-auth.mjs")];
  const walkDist = (dir) => {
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
    assert.ok(!/\.env\b/.test(content), `Unexpected .env reference in published file: ${file}`);
  }

  // Real Homebridge process tests (100% offline via test-only --import fetch stub)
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

  const runHbScenario = (name, platformCfg) =>
    new Promise((resolve, reject) => {
      const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), `hb-verify-${name}-`));
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), `hb-home-${name}-`));
      const cfg = {
        bridge: { name: "Test Bridge", username: "CC:22:3D:E3:CE:30", port: 0, pin: "031-45-154" },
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
      const onData = (d) => {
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
        // Ignore `.npm` artifacts written by Homebridge core's own `npm root -g` discovery call
        const homeWrites = fs.readdirSync(fakeHome, { recursive: true }).filter((entry) => {
          const norm = String(entry).replaceAll("\\", "/");
          return norm !== ".npm" && !norm.startsWith(".npm/");
        });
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

    assert.equal(noCfg.started, true);
    assert.equal(noCfg.pluginLoaded, false, "Plugin must NOT initialize when unconfigured");
    assert.equal(noCfg.code, 0, `Expected clean exit 0 for no-config, got ${noCfg.code}`);
    assert.deepEqual(noCfg.homeWrites, [], "No files may be written outside storagePath");

    assert.equal(platOnly.started, true);
    assert.equal(platOnly.pluginLoaded, true);
    assert.ok(platOnly.out.includes("not fully configured"));
    assert.equal(platOnly.code, 0);
    assert.deepEqual(platOnly.homeWrites, []);

    assert.equal(minReq.started, true);
    assert.equal(minReq.pluginLoaded, true);
    assert.equal(minReq.code, 0, `Expected clean SIGTERM exit 0, got ${minReq.code}`);
    assert.ok(
      minReq.shutdownMs >= 0 && minReq.shutdownMs < 5000,
      `Expected graceful shutdown < 5s, took ${minReq.shutdownMs}ms`,
    );
    assert.deepEqual(minReq.homeWrites, [], "Plugin must write ZERO files outside storagePath");
  } finally {
    fs.rmSync(stubDir, { recursive: true, force: true });
  }

  console.log(
    "   ✓ Homebridge Verified Plugin manifest, offline startup & clean SIGTERM checks passed",
  );
}

// ============================================================================
// 6. Fire-and-Forget IntentRunner (Stateful & Stateless Buttons Mode)
// ============================================================================
function createDeferredBridge() {
  const calls = [];
  const pending = [];
  let telemetry = {
    vin: "JF2BTANC0R0000001",
    doors: {},
    windows: {},
    locks: { front_left_lock: "LOCKED" },
    raw: {},
  };
  return {
    calls,
    pending,
    setTelemetry(next) {
      telemetry = next;
    },
    bridge: {
      hasActiveCommand: () => pending.length > 0,
      getTelemetry: async () => telemetry,
      executeCommand: (vin, command, args = {}) =>
        new Promise((resolve, reject) => {
          calls.push({ vin, command, args });
          pending.push({ vin, command, args, resolve, reject });
        }),
      stop: async () => {},
    },
  };
}

function makeTestVehicle(overrides = {}) {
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

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => {
      setImmediate(r);
    });
  }
}

async function waitFor(predicate, timeoutMs = 2000, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => {
      setTimeout(r, stepMs);
    });
  }
}

async function testFireAndForgetCommands() {
  console.log(
    "6. Testing fire-and-forget IntentRunner (stateful rollback/dedupe & opt-in stateless buttons)...",
  );

  const api = new HomebridgeAPI();
  const { Service, Characteristic } = api.hap;
  const vehicle = makeTestVehicle();

  // 6a. Standalone IntentRunner: re-entrant request() inside callback & duplicate cancels queued opposite
  {
    const started = [];
    let triggerFollowUp = true;
    const runner = new IntentRunner({
      execute: async (intent) => {
        started.push(intent);
        await new Promise((r) => {
          setImmediate(r);
        });
      },
      onSuccess: (intent) => {
        if (intent === "first" && triggerFollowUp) {
          triggerFollowUp = false;
          runner.request("second");
        }
      },
      onFailure: () => {},
    });
    assert.equal(runner.request("first"), "started");
    await runner.whenIdle();
    await runner.whenIdle();
    assert.deepEqual(
      started,
      ["first", "second"],
      "Re-entrant request in onSuccess must run exactly once",
    );

    // Duplicate of in-flight cancels previously queued opposite intent
    let release;
    const executed = [];
    const runner2 = new IntentRunner({
      execute: (intent) => {
        executed.push(intent);
        if (intent === "lock") {
          return new Promise((r) => {
            release = r;
          });
        }
        return Promise.resolve();
      },
      onSuccess: () => {},
      onFailure: () => {},
    });
    assert.equal(runner2.request("lock"), "started");
    assert.equal(runner2.request("unlock"), "queued");
    assert.equal(runner2.request("lock"), "duplicate");
    assert.equal(runner2.latest, "lock");
    release();
    await runner2.whenIdle();
    assert.deepEqual(
      executed,
      ["lock"],
      "Duplicate of in-flight must cancel queued opposite intent",
    );
  }

  // 6b. Stateful mode: immediate return, dedupe, queued opposite, inactive preset Off guard, failure rollback + resync
  {
    const logger = createSilentLogger();
    const deferred = createDeferredBridge();
    const platform = new SubaruLinkPlatform(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        commandGapSeconds: 0,
        commandBatchWindowMs: 0,
        additionalPresets: ["Full Cool"],
        useStatelessButtons: false,
      },
      api,
    );
    platform.bridge = deferred.bridge;

    const accessory = new api.platformAccessory(
      vehicle.name,
      api.hap.uuid.generate(`ff-stateful-${vehicle.vin}`),
    );
    const handler = new SubaruVehicleAccessory(platform, accessory, vehicle);
    const lockSvc = accessory.getServiceById(Service.LockMechanism, "lock-doors");
    const lockTarget = lockSvc.getCharacteristic(Characteristic.LockTargetState);
    const lockCurrent = lockSvc.getCharacteristic(Characteristic.LockCurrentState);
    const resPrimary = accessory.getServiceById(Service.Switch, "remote-start-primary");
    const resOn = resPrimary.getCharacteristic(Characteristic.On);
    const resCool = accessory.getServiceById(Service.Switch, "remote-start-full-cool");
    const resCoolOn = resCool.getCharacteristic(Characteristic.On);

    // Initial HAP .value starts SECURED before any get/set
    assert.equal(lockCurrent.value, Characteristic.LockCurrentState.SECURED);
    assert.equal(lockTarget.value, Characteristic.LockTargetState.SECURED);

    // Flash Lights & Horn Off when already Off must NOT send commands
    const lightsSvc = accessory.getServiceById(Service.Switch, "flash-lights");
    const hornSvc = accessory.getServiceById(Service.Switch, "panic-horn");
    if (lightsSvc) {
      await lightsSvc.getCharacteristic(Characteristic.On).setValue(false);
    }
    if (hornSvc) {
      await hornSvc.getCharacteristic(Characteristic.On).setValue(false);
    }
    await flushMicrotasks();
    assert.equal(
      deferred.calls.length,
      0,
      "Lights/horn Off when already Off must not send commands",
    );

    // Inactive preset switch receiving Off must NOT send remote_stop (when off or while another preset runs)
    await resCoolOn.setValue(false);
    await flushMicrotasks();
    assert.equal(
      deferred.calls.length,
      0,
      "Inactive preset Off must not send remote_stop when engine is off",
    );

    // Rapid repeated unlock writes while in-flight -> single command, immediate return
    await lockTarget.setValue(Characteristic.LockTargetState.UNSECURED);
    await lockTarget.setValue(Characteristic.LockTargetState.UNSECURED);
    await lockTarget.setValue(Characteristic.LockTargetState.UNSECURED);
    await flushMicrotasks();
    assert.equal(deferred.calls.length, 1);
    assert.equal(deferred.calls[0].command, "unlock");
    assert.equal(
      await lockCurrent.handleGetRequest(),
      Characteristic.LockCurrentState.SECURED,
      "Current state waits for MySubaru confirmation",
    );

    // Opposite intent (lock) queued while unlock is in-flight; duplicate lock dropped
    await lockTarget.setValue(Characteristic.LockTargetState.SECURED);
    await lockTarget.setValue(Characteristic.LockTargetState.SECURED);
    await flushMicrotasks();
    assert.equal(deferred.calls.length, 1);

    // Complete unlock -> updates LockCurrentState to UNSECURED and immediately dispatches queued lock
    deferred.pending.shift().resolve(true);
    await flushMicrotasks();
    assert.equal(deferred.calls.length, 2);
    assert.equal(deferred.calls[1].command, "lock");

    // Fail the queued lock -> rolls LockTargetState back to UNSECURED and resyncs telemetry
    deferred.setTelemetry({
      vin: vehicle.vin,
      doors: {},
      windows: {},
      locks: { front_left_lock: "UNLOCKED" },
      raw: {},
    });
    deferred.pending.shift().resolve(false);
    await handler["lockRunner"].whenIdle();
    await flushMicrotasks();
    assert.equal(lockTarget.value, Characteristic.LockTargetState.UNSECURED);
    assert.equal(lockCurrent.value, Characteristic.LockCurrentState.UNSECURED);
    assert.ok(
      logger.logs.some((l) => l.level === "error" && l.msg.includes("Lock command failed")),
    );

    // Remote start failure rolls switch back to Off; confirmed start suppresses redundant start & inactive preset Off
    await resOn.setValue(true);
    await flushMicrotasks();
    assert.equal(await resOn.handleGetRequest(), true);
    deferred.pending.shift().reject(new Error("Start failed"));
    await handler["engineRunner"].whenIdle();
    await flushMicrotasks();
    assert.equal(await resOn.handleGetRequest(), false);

    await resOn.setValue(true);
    await flushMicrotasks();
    // Scene turns another preset Off while Full Heat is starting -> must NOT queue remote_stop
    await resCoolOn.setValue(false);
    deferred.pending.shift().resolve(true);
    await handler["engineRunner"].whenIdle();
    await flushMicrotasks();
    assert.equal(await resOn.handleGetRequest(), true);
    const countBeforeRedundant = deferred.calls.length;
    await resOn.setValue(true);
    await resCoolOn.setValue(false);
    await flushMicrotasks();
    assert.equal(
      deferred.calls.length,
      countBeforeRedundant,
      "Already running preset & inactive preset Off must not send commands",
    );

    // Overlapping wake dedupe & stale non-waking poll cannot overwrite newer wake telemetry
    let resolveSlowPoll;
    let resolveWakePoll;
    let pollIdx = 0;
    platform.bridge.getTelemetry = () => {
      pollIdx++;
      if (pollIdx === 1) {
        return new Promise((r) => {
          resolveSlowPoll = r;
        });
      }
      return new Promise((r) => {
        resolveWakePoll = r;
      });
    };
    const slowPollPromise = handler.refreshTelemetry({ wake: false, force: true });
    await flushMicrotasks();
    assert.equal(handler.requestWake(), "started");
    assert.equal(
      handler.requestWake(),
      "duplicate",
      "Duplicate wake while queued/running must be dropped",
    );
    await waitFor(() => Boolean(resolveWakePoll));
    resolveWakePoll({
      vin: vehicle.vin,
      external_temp: 25,
      doors: {},
      windows: {},
      locks: {},
      raw: {},
    });
    await handler.whenWakeIdle();
    resolveSlowPoll({
      vin: vehicle.vin,
      external_temp: 5,
      doors: {},
      windows: {},
      locks: {},
      raw: {},
    });
    await slowPollPromise;
    assert.equal(
      accessory
        .getServiceById(Service.TemperatureSensor, "ext-temp")
        .getCharacteristic(Characteristic.CurrentTemperature).value,
      25,
      "Stale slower poll must not overwrite newer wake telemetry",
    );

    // Null telemetry (non-forced poll skipped) must not overwrite confirmed UNSECURED lock state
    await lockTarget.setValue(Characteristic.LockTargetState.UNSECURED);
    await waitFor(() => deferred.pending.length >= 1);
    deferred.pending.shift().resolve(true);
    await handler["lockRunner"].whenIdle();
    await flushMicrotasks();
    assert.equal(lockCurrent.value, Characteristic.LockCurrentState.UNSECURED);

    platform.bridge.getTelemetry = async () => null;
    await handler.refreshTelemetry({ wake: false, force: false });
    assert.equal(
      lockCurrent.value,
      Characteristic.LockCurrentState.UNSECURED,
      "Skipped null telemetry must keep UNSECURED state",
    );

    // Concurrent refreshTelemetry started BEFORE lock must not overwrite confirmed lock state
    let resolvePreLockTel;
    platform.bridge.getTelemetry = () =>
      new Promise((r) => {
        resolvePreLockTel = r;
      });
    const preLockTelPromise = handler.refreshTelemetry({ force: true });
    await waitFor(() => Boolean(resolvePreLockTel));
    await lockTarget.setValue(Characteristic.LockTargetState.SECURED);
    await waitFor(() => deferred.pending.length >= 1);
    deferred.pending.shift().resolve(true);
    await handler["lockRunner"].whenIdle();
    await flushMicrotasks();
    assert.equal(lockCurrent.value, Characteristic.LockCurrentState.SECURED);
    resolvePreLockTel({
      vin: vehicle.vin,
      doors: {},
      windows: {},
      locks: { front_left_lock: "UNLOCKED" },
      raw: {},
    });
    await preLockTelPromise;
    assert.equal(
      lockCurrent.value,
      Characteristic.LockCurrentState.SECURED,
      "Stale pre-lock telemetry must not revert lock state",
    );

    // Unlock Tailgate must update stateful Doors LockMechanism to UNSECURED
    platform.config.exposeTailgateUnlockSwitch = true;
    const accTg = new api.platformAccessory(
      vehicle.name,
      api.hap.uuid.generate(`tg-${vehicle.vin}`),
    );
    const hTg = new SubaruVehicleAccessory(platform, accTg, vehicle);
    const tgSvc = accTg.getServiceById(Service.Switch, "unlock-tailgate");
    const tgLock = accTg.getServiceById(Service.LockMechanism, "lock-doors");
    await tgSvc.getCharacteristic(Characteristic.On).setValue(true);
    await waitFor(() => deferred.pending.length >= 1);
    deferred.pending.shift().resolve(true);
    await hTg["tailgateRunner"].whenIdle();
    await flushMicrotasks();
    assert.equal(
      tgLock.getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.UNSECURED,
    );
    assert.equal(
      tgLock.getCharacteristic(Characteristic.LockTargetState).value,
      Characteristic.LockTargetState.UNSECURED,
    );
    hTg.dispose();

    // Horn auto-off timer is scheduled when Horn turns On and cleared on dispose()
    platform.config.exposeHornSwitch = true;
    const accHorn = new api.platformAccessory(
      vehicle.name,
      api.hap.uuid.generate(`horn-${vehicle.vin}`),
    );
    const hHorn = new SubaruVehicleAccessory(platform, accHorn, vehicle);
    const hHornSvc = accHorn.getServiceById(Service.Switch, "panic-horn");
    await hHornSvc.getCharacteristic(Characteristic.On).setValue(true);
    await waitFor(() => deferred.pending.length >= 1);
    deferred.pending.shift().resolve(true);
    await hHorn["hornRunner"].whenIdle();
    await flushMicrotasks();
    assert.equal(hHornSvc.getCharacteristic(Characteristic.On).value, true);
    assert.ok(hHorn["hornTimer"], "Confirmed Horn On must schedule auto-off timer");
    hHorn.dispose();
    assert.equal(hHorn["hornTimer"], undefined);

    handler.dispose();
    platform.commandQueue.dispose();
  }

  // 6c. Preset-switch scene (Full Heat = Off, Full Cool = On) cancels pending stop without sending remote_stop
  {
    const logger = createSilentLogger();
    const deferred = createDeferredBridge();
    const platform = new SubaruLinkPlatform(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        commandGapSeconds: 0,
        commandBatchWindowMs: 40,
        additionalPresets: ["Full Cool"],
        useStatelessButtons: false,
      },
      api,
    );
    platform.bridge = deferred.bridge;

    const accessory = new api.platformAccessory(
      vehicle.name,
      api.hap.uuid.generate(`scene-switch-${vehicle.vin}`),
    );
    const handler = new SubaruVehicleAccessory(platform, accessory, vehicle);
    const resPrimary = accessory.getServiceById(Service.Switch, "remote-start-primary");
    const resCool = accessory.getServiceById(Service.Switch, "remote-start-full-cool");

    // Start Full Heat first
    await resPrimary.getCharacteristic(Characteristic.On).setValue(true);
    await waitFor(() => deferred.pending.length >= 1);
    deferred.pending.shift().resolve(true);
    await handler["engineRunner"].whenIdle();
    await platform.commandQueue.whenIdle();

    // Scene delivers Full Heat = Off, then 2ms later Full Cool = On
    await resPrimary.getCharacteristic(Characteristic.On).setValue(false);
    await resCool.getCharacteristic(Characteristic.On).setValue(true);
    await waitFor(() => deferred.pending.length >= 1);
    deferred.pending.shift().resolve(true);
    await handler["engineRunner"].whenIdle();
    await platform.commandQueue.whenIdle();

    assert.deepEqual(
      deferred.calls.map((c) => c.command),
      ["remote_start", "remote_start"],
      "Switching presets in a scene must not send remote_stop between starts",
    );

    // Cancelling pendingStopTimer by re-asserting true on same already-running preset syncs HAP back to On
    await resCool.getCharacteristic(Characteristic.On).setValue(false);
    assert.equal(resCool.getCharacteristic(Characteristic.On).value, false);
    await resCool.getCharacteristic(Characteristic.On).setValue(true);
    await flushMicrotasks();
    assert.equal(
      resCool.getCharacteristic(Characteristic.On).value,
      true,
      "Cancelling pendingStopTimer must sync switch back to On",
    );
    await new Promise((r) => {
      setTimeout(r, 60);
    });
    assert.equal(
      deferred.calls.length,
      2,
      "Cancelling pendingStopTimer must not send remote_start or remote_stop",
    );

    handler.dispose();
    platform.commandQueue.dispose();
  }

  // 6d. Opt-in stateless buttons mode: immediate return, dedupe, self-reset, no LockMechanism
  {
    const logger = createSilentLogger();
    const deferred = createDeferredBridge();
    const platform = new SubaruLinkPlatform(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        commandGapSeconds: 0,
        commandBatchWindowMs: 0,
        useStatelessButtons: true,
      },
      api,
    );
    platform.bridge = deferred.bridge;

    const accessory = new api.platformAccessory(
      vehicle.name,
      api.hap.uuid.generate(`ff-stateless-${vehicle.vin}`),
    );
    const handler = new SubaruVehicleAccessory(platform, accessory, vehicle);

    assert.equal(accessory.getServiceById(Service.LockMechanism, "lock-doors"), undefined);
    const lockBtn = accessory.getServiceById(Service.Switch, "button-lock");
    const unlockBtn = accessory.getServiceById(Service.Switch, "button-unlock");
    const startBtn = accessory.getServiceById(Service.Switch, "remote-start-primary");
    const stopBtn = accessory.getServiceById(Service.Switch, "button-remote-stop");
    assert.ok(lockBtn && unlockBtn && startBtn && stopBtn);

    await unlockBtn.getCharacteristic(Characteristic.On).setValue(true);
    await unlockBtn.getCharacteristic(Characteristic.On).setValue(true);
    await flushMicrotasks();
    assert.equal(deferred.calls.length, 1);
    assert.equal(deferred.calls[0].command, "unlock");
    deferred.pending.shift().resolve(true);
    await handler["lockRunner"].whenIdle();

    // Turning a stateless start button Off does NOT send remote_stop; Stop Engine button sends remote_stop
    await startBtn.getCharacteristic(Characteristic.On).setValue(true);
    await flushMicrotasks();
    assert.equal(deferred.calls[1].command, "remote_start");
    deferred.pending.shift().resolve(true);
    await handler["engineRunner"].whenIdle();

    const callsBeforeOff = deferred.calls.length;
    await startBtn.getCharacteristic(Characteristic.On).setValue(false);
    await flushMicrotasks();
    assert.equal(
      deferred.calls.length,
      callsBeforeOff,
      "Turning stateless start button Off must not send remote_stop",
    );

    await stopBtn.getCharacteristic(Characteristic.On).setValue(true);
    await flushMicrotasks();
    assert.equal(deferred.calls[2].command, "remote_stop");
    deferred.pending.shift().resolve(true);
    await handler["engineRunner"].whenIdle();

    // Telemetry refresh must never recreate LockMechanism in stateless mode
    await handler.refreshTelemetry({ force: true });
    assert.equal(accessory.getServiceById(Service.LockMechanism, "lock-doors"), undefined);

    handler.dispose();
    platform.commandQueue.dispose();
  }

  console.log(
    "   ✓ Fire-and-forget IntentRunner (stateful rollback/dedupe & stateless buttons mode) passed",
  );
}

// ============================================================================
// 7. Account-Wide Priority CommandQueue & Automation Ordering
// ============================================================================
async function testCommandQueueAndPriority() {
  console.log(
    "7. Testing account-wide priority CommandQueue (spacing, priority overtake, multi-vehicle & dispose)...",
  );

  // 7a. Spacing, failure isolation, backward clock jump safety, throwing callbacks & config parsing
  {
    let clock = 5000;
    const sleepCalls = [];
    const queue = new CommandQueue({
      minGapMs: 2000,
      batchWindowMs: 500,
      now: () => clock,
      sleep: async (ms, signal) => {
        if (signal?.aborted) {
          const e = new Error("Aborted");
          e.name = "AbortError";
          throw e;
        }
        sleepCalls.push(ms);
        clock += ms;
      },
      onPrioritized: () => {
        throw new Error("Callback error must not break drain");
      },
    });

    const order = [];
    const pUnlock = queue.run(
      "unlock",
      async () => {
        order.push("unlock");
        // Simulate backward wall-clock jump while task ran
        clock -= 60_000;
        throw new Error("transient unlock error");
      },
      { priority: 0 },
    );
    const pStart = queue.run(
      "remote_start",
      async () => {
        order.push("remote_start");
        clock -= 60_000;
        return "started";
      },
      { priority: 10 },
    );

    assert.equal(await pStart, "started");
    await assert.rejects(() => pUnlock, /transient unlock error/);
    assert.deepEqual(
      order,
      ["remote_start", "unlock"],
      "Higher priority remote_start must run before unlock",
    );
    assert.ok(sleepCalls.includes(500), "Expected initial batchWindowMs sleep");
    assert.ok(
      sleepCalls.includes(2000),
      "Expected minGapMs pause clamped to <= minGapMs on backward clock jump",
    );
    assert.ok(
      sleepCalls.every((ms) => ms <= 2000),
      `Backward clock jump inflated sleep: ${sleepCalls.join(", ")}`,
    );

    // Empty-string and out-of-range config parsing
    const cfgApi = new HomebridgeAPI();
    const cfgPlat = new SubaruLinkPlatform(
      createSilentLogger(),
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        commandGapSeconds: "",
        commandBatchWindowMs: 999_999,
      },
      cfgApi,
    );
    assert.equal(
      cfgPlat.commandQueue["options"].minGapMs,
      2000,
      "Empty commandGapSeconds must fall back to default 2s",
    );
    assert.equal(
      cfgPlat.commandQueue["options"].batchWindowMs,
      10_000,
      "commandBatchWindowMs must clamp to 10s",
    );
    cfgPlat.commandQueue.dispose();

    // Dispose rejects waiting entries cleanly
    let releaseBlocker;
    const blocker = queue.run(
      "first",
      () =>
        new Promise((r) => {
          releaseBlocker = r;
        }),
    );
    const waiting = queue.run("second", async () => "never");
    await flushMicrotasks();
    queue.dispose();
    await assert.rejects(() => waiting, { name: "AbortError" });
    releaseBlocker("done");
    await blocker;
  }

  // 7b. Full accessory integration: unlock arrives before remote_start within batch window,
  //     markLockedByRemoteStart updates LockCurrentState even when unlock fails,
  //     plus standalone remote_start & multi-vehicle serialization.
  {
    const api = new HomebridgeAPI();
    const { Service, Characteristic } = api.hap;
    const logger = createSilentLogger();
    const deferred = createDeferredBridge();

    const platform = new SubaruLinkPlatform(
      logger,
      {
        platform: "SubaruLink",
        name: "SubaruLink",
        commandGapSeconds: 0.01,
        commandBatchWindowMs: 30,
        useStatelessButtons: false,
      },
      api,
    );
    platform.bridge = deferred.bridge;

    const v1 = makeTestVehicle({ vin: "JF2BTANC0R0000001", name: "Outback" });
    const v2 = makeTestVehicle({ vin: "JF2GTAPC0P0000002", name: "Crosstrek" });
    const acc1 = new api.platformAccessory(v1.name, api.hap.uuid.generate(`cq-${v1.vin}`));
    const acc2 = new api.platformAccessory(v2.name, api.hap.uuid.generate(`cq-${v2.vin}`));
    const h1 = new SubaruVehicleAccessory(platform, acc1, v1);
    const h2 = new SubaruVehicleAccessory(platform, acc2, v2);

    const lockSvc1 = acc1.getServiceById(Service.LockMechanism, "lock-doors");
    const resSvc1 = acc1.getServiceById(Service.Switch, "remote-start-primary");
    const lockSvc2 = acc2.getServiceById(Service.LockMechanism, "lock-doors");

    // Start v1 in UNSECURED state via telemetry
    deferred.setTelemetry({
      vin: v1.vin,
      doors: {},
      windows: {},
      locks: { front_left_lock: "UNLOCKED" },
      raw: {},
    });
    await h1.refreshTelemetry({ force: true });
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.UNSECURED,
    );

    // Fire unlock first, then remote_start within batchWindowMs, plus second vehicle lock
    await lockSvc1
      .getCharacteristic(Characteristic.LockTargetState)
      .setValue(Characteristic.LockTargetState.UNSECURED);
    await resSvc1.getCharacteristic(Characteristic.On).setValue(true);
    await lockSvc2
      .getCharacteristic(Characteristic.LockTargetState)
      .setValue(Characteristic.LockTargetState.UNSECURED);

    await waitFor(() => deferred.calls.length >= 1);
    assert.equal(
      deferred.calls.length,
      1,
      "Only one command may run at a time across all vehicles",
    );
    assert.equal(deferred.calls[0].command, "remote_start", "remote_start must overtake unlock");
    assert.ok(logger.logs.some((l) => l.msg.includes("goes first, ahead of")));

    // Background non-waking telemetry poll must defer while queue is busy
    let getTelCalled = false;
    const origGetTelemetry = platform.bridge.getTelemetry;
    platform.bridge.getTelemetry = async () => {
      getTelCalled = true;
      return { vin: v1.vin, doors: {}, windows: {}, locks: {}, raw: {} };
    };
    await h1.refreshTelemetry({ wake: false, force: false });
    assert.equal(
      getTelCalled,
      false,
      "Background cache poll must defer while CommandQueue is busy",
    );
    platform.bridge.getTelemetry = origGetTelemetry;

    // Finish remote_start -> LockCurrentState updates to SECURED, LockTargetState stays UNSECURED while unlock is pending
    deferred.pending.shift().resolve(true);
    await waitFor(() => deferred.calls.length >= 2);
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.SECURED,
    );
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockTargetState).value,
      Characteristic.LockTargetState.UNSECURED,
    );
    assert.equal(deferred.calls[1].vin, v1.vin);
    assert.equal(deferred.calls[1].command, "unlock");

    // Fail the queued v1 unlock -> LockTargetState rolls back to SECURED (not stale UNSECURED!)
    deferred.setTelemetry({ vin: v1.vin, doors: {}, windows: {}, locks: {}, raw: {} });
    deferred.pending.shift().resolve(false);
    await waitFor(() => deferred.calls.length >= 3);
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.SECURED,
    );
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockTargetState).value,
      Characteristic.LockTargetState.SECURED,
    );
    assert.equal(deferred.calls[2].vin, v2.vin);
    assert.equal(deferred.calls[2].command, "unlock");
    deferred.pending.shift().resolve(true);
    await platform.commandQueue.whenIdle();

    // Standalone remote_start marks LockMechanism SECURED
    await resSvc1.getCharacteristic(Characteristic.On).setValue(false); // stop first
    await waitFor(() => deferred.calls.length >= 4);
    deferred.pending.shift().resolve(true);
    await h1["engineRunner"].whenIdle();
    await platform.commandQueue.whenIdle();

    // Unlock v1 first, then standalone remote_start -> marks LockCurrentState & LockTargetState SECURED
    await lockSvc1
      .getCharacteristic(Characteristic.LockTargetState)
      .setValue(Characteristic.LockTargetState.UNSECURED);
    await waitFor(() => deferred.calls.length >= 5);
    deferred.pending.shift().resolve(true);
    await h1["lockRunner"].whenIdle();
    await platform.commandQueue.whenIdle();
    await flushMicrotasks();
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.UNSECURED,
    );

    await resSvc1.getCharacteristic(Characteristic.On).setValue(true);
    await waitFor(() => deferred.calls.length >= 6);
    deferred.pending.shift().resolve(true);
    await h1["engineRunner"].whenIdle();
    await platform.commandQueue.whenIdle();
    await flushMicrotasks();
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.SECURED,
      "Standalone remote_start must update LockCurrentState to SECURED",
    );
    assert.equal(
      lockSvc1.getCharacteristic(Characteristic.LockTargetState).value,
      Characteristic.LockTargetState.SECURED,
      "Standalone remote_start must update LockTargetState to SECURED",
    );

    h1.dispose();
    h2.dispose();
    platform.commandQueue.dispose();
  }

  console.log(
    "   ✓ Account-wide priority CommandQueue, batch ordering, multi-vehicle & dispose passed",
  );
}

async function main() {
  console.log("==============================================================");
  console.log("  homebridge-subarulink End-to-End Verification Smoke Suite   ");
  console.log("==============================================================");
  await testCookieJar();
  await testConnectionAndController();
  await testSubaruClientIntegration();
  await testHomebridgeV2CachedAccessoryRestart();
  await testHomebridgeVerificationSelfCheck();
  await testFireAndForgetCommands();
  await testCommandQueueAndPriority();
  console.log("==============================================================");
  console.log("  ALL SMOKE & INTEGRATION TESTS PASSED!                       ");
  console.log("==============================================================");
}

main().catch((error) => {
  console.error("\nSMOKE TEST FAILED:", error);
  process.exitCode = 1;
});
