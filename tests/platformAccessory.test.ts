import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import pluginInitializer from "../src/index";
import { SubaruLinkPlatform } from "../src/platform";
import { SubaruVehicleAccessory } from "../src/platformAccessory";
import type { DiscoveredVehicle, SubaruLinkConfig, VehicleTelemetry } from "../src/settings";
import { formatLogError, maskIdentifier, redactVins } from "../src/settings";
import { SubaruClient } from "../src/subaruClient";
import { Connection } from "../src/subarulink";
import {
  createHomebridgeApi,
  createSilentLogger,
  createStubClient,
  emitApiShutdown,
  hasOwnTruthyProp,
  instantSleep,
  makeResponse,
  triggerInitializePlatform,
  triggerSetupPollingTimers,
  validateHapAccessory,
} from "./helpers";

describe("Homebridge v2 cached PlatformAccessory restart & log hygiene", () => {
  it("registers plugin, restores cached accessories across mode migrations with zero HAP warnings, and sanitizes logs", async () => {
    const hapWarnings: Array<string> = [];
    const origWarn = console.warn;
    console.warn = (...args: Array<unknown>) => {
      const line = args.map(String).join(" ");
      if (line.includes("HAP-NodeJS WARNING")) {
        hapWarnings.push(line);
      }
      origWarn(...args);
    };

    try {
      const api = createHomebridgeApi();
      expect(typeof pluginInitializer).toBe("function");
      pluginInitializer(api);

      const logger = createSilentLogger();
      const baseConfig: SubaruLinkConfig = {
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

      const mockTelemetry: VehicleTelemetry = {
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

      platform.bridge = createStubClient({
        hasActiveCommand: () => false,
        getTelemetry: async () => mockTelemetry,
        executeCommand: async () => true,
      });

      const vehicle: DiscoveredVehicle = {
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
      validateHapAccessory(accessory);

      const { Service, Characteristic } = api.hap;
      expect(
        accessory
          .getServiceById(Service.ContactSensor, "sensor-front_left_door")
          ?.getCharacteristic(Characteristic.ContactSensorState).value,
      ).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED);
      expect(
        accessory
          .getServiceById(Service.ContactSensor, "sensor-front_left_window")
          ?.getCharacteristic(Characteristic.ContactSensorState).value,
      ).toBe(Characteristic.ContactSensorState.CONTACT_DETECTED);
      expect(
        accessory
          .getServiceById(Service.ContactSensor, "sensor-sunroof")
          ?.getCharacteristic(Characteristic.ContactSensorState).value,
      ).toBe(Characteristic.ContactSensorState.CONTACT_NOT_DETECTED);
      expect(
        accessory
          .getServiceById(Service.LockMechanism, "lock-doors")
          ?.getCharacteristic(Characteristic.LockCurrentState).value,
      ).toBe(Characteristic.LockCurrentState.UNSECURED);
      expect(
        accessory
          .getServiceById(Service.TemperatureSensor, "ext-temp")
          ?.getCharacteristic(Characteristic.CurrentTemperature).value,
      ).toBe(18.5);
      expect(
        accessory
          .getServiceById(Service.Battery, "ev-battery")
          ?.getCharacteristic(Characteristic.BatteryLevel).value,
      ).toBe(82);
      handler1.dispose();

      // Boot #2: Cached accessory restart with modified config
      platform.config.defaultPreset = "Winter Defrost";
      platform.config.additionalPresets = ["Full Cool"];
      platform.config.exposeHornSwitch = false;

      const handler2 = new SubaruVehicleAccessory(platform, accessory, vehicle);
      validateHapAccessory(accessory);

      expect(accessory.getServiceById(Service.Switch, "remote-start-auto")).toBeUndefined();
      expect(accessory.getServiceById(Service.Switch, "remote-start-morning-warm")).toBeUndefined();
      expect(accessory.getServiceById(Service.Switch, "panic-horn")).toBeUndefined();
      expect(
        accessory
          .getServiceById(Service.Switch, "remote-start-primary")
          ?.getCharacteristic(Characteristic.ConfiguredName).value,
      ).toBe("Crosstrek PHEV Remote Start - Winter Defrost");
      expect(hapWarnings).toEqual([]);
      handler2.dispose();

      // Boot #3: Migrate cached accessory stateful -> stateless buttons mode
      accessory
        .getServiceById(Service.Switch, "remote-start-primary")
        ?.updateCharacteristic(Characteristic.On, true);
      platform.config.useStatelessButtons = true;
      const handler3 = new SubaruVehicleAccessory(platform, accessory, vehicle);
      validateHapAccessory(accessory);
      expect(accessory.getServiceById(Service.LockMechanism, "lock-doors")).toBeUndefined();
      expect(accessory.getServiceById(Service.Switch, "button-lock")).toBeTruthy();
      expect(accessory.getServiceById(Service.Switch, "button-unlock")).toBeTruthy();
      expect(accessory.getServiceById(Service.Switch, "button-remote-stop")).toBeTruthy();
      expect(
        accessory
          .getServiceById(Service.Switch, "remote-start-primary")
          ?.getCharacteristic(Characteristic.On).value,
      ).toBe(false);
      handler3.dispose();

      // Boot #4: Migrate cached accessory stateless buttons -> stateful mode
      platform.config.useStatelessButtons = false;
      const handler4 = new SubaruVehicleAccessory(platform, accessory, vehicle);
      validateHapAccessory(accessory);
      const migratedLock = accessory.getServiceById(Service.LockMechanism, "lock-doors");
      expect(migratedLock).toBeTruthy();
      expect(migratedLock?.getCharacteristic(Characteristic.LockCurrentState).value).toBe(
        Characteristic.LockCurrentState.SECURED,
      );
      expect(migratedLock?.getCharacteristic(Characteristic.LockTargetState).value).toBe(
        Characteristic.LockTargetState.SECURED,
      );
      expect(accessory.getServiceById(Service.Switch, "button-lock")).toBeUndefined();
      expect(accessory.getServiceById(Service.Switch, "button-unlock")).toBeUndefined();
      expect(accessory.getServiceById(Service.Switch, "button-remote-stop")).toBeUndefined();
      expect(hapWarnings).toEqual([]);

      // Log hygiene: nested HTML sanitization, VIN redaction & device ID masking
      const rawHtmlErr = `SubaruException: HTTP 401: <!DOCTYPE html>\n<html><body><h1>Oops!</h1></body></html>\nRequestInfo(url=URL('https://mobileapi.prod.subarucs.com/g2v33/validateSession.json?vin=JF2BTANC0R0000001'), headers={'Cookie': 'JSESSIONID=SECRET123'})`;
      const sanitized = formatLogError(new Error(rawHtmlErr));
      expect(sanitized).not.toContain("\n");
      expect(sanitized).not.toContain("JSESSIONID");
      expect(sanitized).not.toContain("<!DOCTYPE");
      expect(/JF2BTANC0R0000001/i.test(sanitized)).toBe(false);
      expect(sanitized).toContain("/g2v33/validateSession.json");
      expect(sanitized).toContain("[VIN]");

      expect(
        redactVins("Vehicle JF2BTANC0R0000001 and 12345678901234567 and ABCDEFGHIJKLMNOPQ"),
      ).toBe("Vehicle [VIN] and 12345678901234567 and ABCDEFGHIJKLMNOPQ");
      expect(maskIdentifier(1_730_001_234)).toBe("…1234");
      expect(maskIdentifier("999")).toBe("…");

      const nestedHtmlErr =
        "HTTP 502: <html><body><h1>502 <scrip<script>t>alert(1)</script> Bad <script Gateway</h1></body></html>";
      const sanitizedNested = formatLogError(new Error(nestedHtmlErr));
      expect(sanitizedNested).not.toContain("<");
      expect(sanitizedNested).not.toContain(">");
      expect(sanitizedNested).toContain("502");

      const fragmentErr =
        "HTTP 503: <body><h1>503 Service Unavailable</h1><script>alert(1)</script ><style>body{}</style ><script>alert(2)</body> [/g2v33/login.json]";
      const sanitizedFrag = formatLogError(new Error(fragmentErr));
      expect(sanitizedFrag).not.toContain("<");
      expect(sanitizedFrag).not.toContain(">");
      expect(sanitizedFrag).not.toContain("alert(1)");
      expect(sanitizedFrag).not.toContain("alert(2)");
      expect(sanitizedFrag).not.toContain("body{}");
      expect(sanitizedFrag).toContain("503 Service Unavailable");
      expect(formatLogError({ message: "HTTP 503 Service Unavailable" })).toBe(
        "HTTP 503 Service Unavailable",
      );

      // Non-array additionalPresets, bounded polling intervals, non-remote wake skip & startup retry
      const retryApi = createHomebridgeApi();
      const malformedRetryCfg: SubaruLinkConfig = {
        platform: "SubaruLink",
        name: "SubaruLink",
        username: "driver@example.com",
        password: "secret",
        pin: "1234",
        fetchIntervalMinutes: 999_999,
        updateIntervalMinutes: 43_200,
      };
      Reflect.set(malformedRetryCfg, "additionalPresets", "not-an-array");
      const retryPlat = new SubaruLinkPlatform(createSilentLogger(), malformedRetryCfg, retryApi);
      retryPlat.bridge = createStubClient({
        startDetailed: async () => ({ ready: false, retryable: true }),
        start: async () => false,
        stop: async () => {},
      });
      await triggerInitializePlatform(retryPlat);
      expect(hasOwnTruthyProp(retryPlat, "retryTimer")).toBe(true);
      emitApiShutdown(retryApi);
      expect(hasOwnTruthyProp(retryPlat, "retryTimer")).toBe(false);

      const nonRemoteApi = createHomebridgeApi();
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
        nonRemoteApi,
      );
      triggerSetupPollingTimers(nonRemotePlat, [{ ...vehicle, has_remote: false }]);
      expect(hasOwnTruthyProp(nonRemotePlat, "wakeTimer")).toBe(false);
      emitApiShutdown(nonRemoteApi);

      const nonArrAcc = new api.platformAccessory(
        "SafePreset",
        api.hap.uuid.generate("safe-preset"),
      );
      const nonArrHandler = new SubaruVehicleAccessory(retryPlat, nonArrAcc, vehicle);
      nonArrHandler.dispose();

      logger.logs.length = 0;
      platform.bridge.getTelemetry = async () => {
        throw new Error(rawHtmlErr);
      };
      await handler4.refreshTelemetry({ wake: false, force: false });
      await handler4.refreshTelemetry({ wake: false, force: false });
      expect(logger.logs.filter((l) => l.level === "warn")).toHaveLength(0);
      await handler4.refreshTelemetry({ wake: false, force: false });
      const warns = logger.logs.filter((l) => l.level === "warn");
      expect(warns).toHaveLength(1);
      expect(warns[0]?.msg).not.toContain("JSESSIONID");
      expect(warns[0]?.msg).not.toContain("\n");
      expect(/JF2BTANC0R0000001/i.test(warns[0]?.msg ?? "")).toBe(false);

      // Verify SubaruClient, Connection & Platform logs never leak raw VINs or full device IDs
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
        hygienePlatform.bridge = createStubClient({
          start: async () => true,
          discoverVehicles: async () => [vehicle],
          hasActiveCommand: () => false,
          getTelemetry: async () => mockTelemetry,
          executeCommand: async () => true,
          stop: async () => {},
        });
        await triggerInitializePlatform(hygienePlatform);
        for (const entry of hygieneLogs.logs) {
          expect(/JF2BTANC0R000000[19]/i.test(entry.msg)).toBe(false);
          expect(entry.msg).not.toContain("1730001234");
        }
        expect(hygieneLogs.logs.some((e) => e.msg.includes("…1234"))).toBe(true);
        emitApiShutdown(api);
        await hygieneClient.stop();
      } finally {
        fs.rmSync(hygieneTmp, { recursive: true, force: true });
      }

      handler4.dispose();
      platform.commandQueue.dispose();
    } finally {
      console.warn = origWarn;
    }
  });
});
