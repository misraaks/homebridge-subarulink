import { describe, expect, it } from "vite-plus/test";

import { IntentRunner } from "../src/intentRunner";
import { SubaruLinkPlatform } from "../src/platform";
import { SubaruVehicleAccessory } from "../src/platformAccessory";
import type { VehicleTelemetry } from "../src/settings";
import {
  createDeferredBridge,
  createHomebridgeApi,
  createSilentLogger,
  flushMicrotasks,
  hasOwnTruthyProp,
  makeTestVehicle,
  waitRunnerIdle,
} from "./helpers";

describe("Fire-and-forget IntentRunner & accessory command orchestration", () => {
  it("handles re-entrant requests and cancels queued opposite intent on duplicate of in-flight", async () => {
    const started: Array<string> = [];
    let triggerFollowUp = true;
    const runner = new IntentRunner<string>({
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
    expect(runner.request("first")).toBe("started");
    await runner.whenIdle();
    await runner.whenIdle();
    expect(started).toEqual(["first", "second"]);

    let release!: () => void;
    const executed: Array<string> = [];
    const runner2 = new IntentRunner<string>({
      execute: (intent) => {
        executed.push(intent);
        if (intent === "lock") {
          return new Promise<void>((r) => {
            release = r;
          });
        }
        return Promise.resolve();
      },
      onSuccess: () => {},
      onFailure: () => {},
    });
    expect(runner2.request("lock")).toBe("started");
    expect(runner2.request("unlock")).toBe("queued");
    expect(runner2.request("lock")).toBe("duplicate");
    expect(runner2.latest).toBe("lock");
    release();
    await runner2.whenIdle();
    expect(executed).toEqual(["lock"]);
  });

  it("handles stateful mode dedupe, rollback, stale telemetry protection, tailgate unlock, and horn auto-off", async () => {
    const api = createHomebridgeApi();
    const { Service, Characteristic } = api.hap;
    const vehicle = makeTestVehicle();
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
    const lockTarget = lockSvc?.getCharacteristic(Characteristic.LockTargetState);
    const lockCurrent = lockSvc?.getCharacteristic(Characteristic.LockCurrentState);
    const resPrimary = accessory.getServiceById(Service.Switch, "remote-start-primary");
    const resOn = resPrimary?.getCharacteristic(Characteristic.On);
    const resCool = accessory.getServiceById(Service.Switch, "remote-start-full-cool");
    const resCoolOn = resCool?.getCharacteristic(Characteristic.On);

    expect(lockCurrent?.value).toBe(Characteristic.LockCurrentState.SECURED);
    expect(lockTarget?.value).toBe(Characteristic.LockTargetState.SECURED);

    const lightsSvc = accessory.getServiceById(Service.Switch, "flash-lights");
    const hornSvc = accessory.getServiceById(Service.Switch, "panic-horn");
    lightsSvc?.getCharacteristic(Characteristic.On).setValue(false);
    hornSvc?.getCharacteristic(Characteristic.On).setValue(false);
    await flushMicrotasks();
    expect(deferred.calls).toHaveLength(0);

    resCoolOn?.setValue(false);
    await flushMicrotasks();
    expect(deferred.calls).toHaveLength(0);

    // Rapid repeated unlock writes while in-flight -> single command
    lockTarget?.setValue(Characteristic.LockTargetState.UNSECURED);
    lockTarget?.setValue(Characteristic.LockTargetState.UNSECURED);
    lockTarget?.setValue(Characteristic.LockTargetState.UNSECURED);
    await flushMicrotasks();
    expect(deferred.calls).toHaveLength(1);
    expect(deferred.calls[0]?.command).toBe("unlock");
    expect(await lockCurrent?.handleGetRequest()).toBe(Characteristic.LockCurrentState.SECURED);

    // Opposite intent queued while unlock is in-flight
    lockTarget?.setValue(Characteristic.LockTargetState.SECURED);
    lockTarget?.setValue(Characteristic.LockTargetState.SECURED);
    await flushMicrotasks();
    expect(deferred.calls).toHaveLength(1);

    deferred.resolveNext(true);
    await flushMicrotasks();
    expect(deferred.calls).toHaveLength(2);
    expect(deferred.calls[1]?.command).toBe("lock");

    // Fail queued lock -> rolls LockTargetState back to UNSECURED
    deferred.setTelemetry({
      vin: vehicle.vin,
      doors: {},
      windows: {},
      locks: { front_left_lock: "UNLOCKED" },
      raw: {},
    });
    deferred.resolveNext(false);
    await waitRunnerIdle(handler, "lockRunner");
    await flushMicrotasks();
    expect(lockTarget?.value).toBe(Characteristic.LockTargetState.UNSECURED);
    expect(lockCurrent?.value).toBe(Characteristic.LockCurrentState.UNSECURED);
    expect(
      logger.logs.some((l) => l.level === "error" && l.msg.includes("Lock command failed")),
    ).toBe(true);

    // Remote start failure rolls switch back to Off
    resOn?.setValue(true);
    await flushMicrotasks();
    expect(await resOn?.handleGetRequest()).toBe(true);
    deferred.rejectNext(new Error("Start failed"));
    await waitRunnerIdle(handler, "engineRunner");
    await flushMicrotasks();
    expect(await resOn?.handleGetRequest()).toBe(false);

    resOn?.setValue(true);
    await flushMicrotasks();
    resCoolOn?.setValue(false);
    deferred.resolveNext(true);
    await waitRunnerIdle(handler, "engineRunner");
    await flushMicrotasks();
    expect(await resOn?.handleGetRequest()).toBe(true);
    const countBeforeRedundant = deferred.calls.length;
    resOn?.setValue(true);
    resCoolOn?.setValue(false);
    await flushMicrotasks();
    expect(deferred.calls).toHaveLength(countBeforeRedundant);

    // Overlapping wake dedupe & stale non-waking poll cannot overwrite newer wake telemetry
    let resolveSlowPoll!: (t: VehicleTelemetry | null) => void;
    let resolveWakePoll!: (t: VehicleTelemetry | null) => void;
    let notifyWakePollStarted!: () => void;
    const wakePollStarted = new Promise<void>((r) => {
      notifyWakePollStarted = r;
    });
    let pollIdx = 0;
    platform.bridge.getTelemetry = () => {
      pollIdx++;
      if (pollIdx === 1) {
        return new Promise<VehicleTelemetry | null>((r) => {
          resolveSlowPoll = r;
        });
      }
      return new Promise<VehicleTelemetry | null>((r) => {
        resolveWakePoll = r;
        notifyWakePollStarted();
      });
    };
    const slowPollPromise = handler.refreshTelemetry({ wake: false, force: true });
    await flushMicrotasks();
    expect(handler.requestWake()).toBe("started");
    expect(handler.requestWake()).toBe("duplicate");
    await wakePollStarted;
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
    expect(
      accessory
        .getServiceById(Service.TemperatureSensor, "ext-temp")
        ?.getCharacteristic(Characteristic.CurrentTemperature).value,
    ).toBe(25);

    // Null telemetry must not overwrite confirmed UNSECURED lock state
    lockTarget?.setValue(Characteristic.LockTargetState.UNSECURED);
    await deferred.waitForPending(1);
    deferred.resolveNext(true);
    await waitRunnerIdle(handler, "lockRunner");
    await flushMicrotasks();
    expect(lockCurrent?.value).toBe(Characteristic.LockCurrentState.UNSECURED);

    platform.bridge.getTelemetry = async () => null;
    await handler.refreshTelemetry({ wake: false, force: false });
    expect(lockCurrent?.value).toBe(Characteristic.LockCurrentState.UNSECURED);

    // Concurrent refreshTelemetry started BEFORE lock must not overwrite confirmed lock state
    let resolvePreLockTel!: (t: VehicleTelemetry | null) => void;
    let notifyPreLockStarted!: () => void;
    const preLockStarted = new Promise<void>((r) => {
      notifyPreLockStarted = r;
    });
    platform.bridge.getTelemetry = () =>
      new Promise<VehicleTelemetry | null>((r) => {
        resolvePreLockTel = r;
        notifyPreLockStarted();
      });
    const preLockTelPromise = handler.refreshTelemetry({ force: true });
    await preLockStarted;
    lockTarget?.setValue(Characteristic.LockTargetState.SECURED);
    await deferred.waitForPending(1);
    deferred.resolveNext(true);
    await waitRunnerIdle(handler, "lockRunner");
    await flushMicrotasks();
    expect(lockCurrent?.value).toBe(Characteristic.LockCurrentState.SECURED);
    resolvePreLockTel({
      vin: vehicle.vin,
      doors: {},
      windows: {},
      locks: { front_left_lock: "UNLOCKED" },
      raw: {},
    });
    await preLockTelPromise;
    expect(lockCurrent?.value).toBe(Characteristic.LockCurrentState.SECURED);

    // Unlock Tailgate updates stateful LockMechanism to UNSECURED
    platform.config.exposeTailgateUnlockSwitch = true;
    const accTg = new api.platformAccessory(
      vehicle.name,
      api.hap.uuid.generate(`tg-${vehicle.vin}`),
    );
    const hTg = new SubaruVehicleAccessory(platform, accTg, vehicle);
    const tgSvc = accTg.getServiceById(Service.Switch, "unlock-tailgate");
    const tgLock = accTg.getServiceById(Service.LockMechanism, "lock-doors");
    tgSvc?.getCharacteristic(Characteristic.On).setValue(true);
    await deferred.waitForPending(1);
    deferred.resolveNext(true);
    await waitRunnerIdle(hTg, "tailgateRunner");
    await flushMicrotasks();
    expect(tgLock?.getCharacteristic(Characteristic.LockCurrentState).value).toBe(
      Characteristic.LockCurrentState.UNSECURED,
    );
    expect(tgLock?.getCharacteristic(Characteristic.LockTargetState).value).toBe(
      Characteristic.LockTargetState.UNSECURED,
    );
    hTg.dispose();

    // Horn auto-off timer scheduled when Horn turns On and cleared on dispose()
    platform.config.exposeHornSwitch = true;
    const accHorn = new api.platformAccessory(
      vehicle.name,
      api.hap.uuid.generate(`horn-${vehicle.vin}`),
    );
    const hHorn = new SubaruVehicleAccessory(platform, accHorn, vehicle);
    const hHornSvc = accHorn.getServiceById(Service.Switch, "panic-horn");
    hHornSvc?.getCharacteristic(Characteristic.On).setValue(true);
    await deferred.waitForPending(1);
    deferred.resolveNext(true);
    await waitRunnerIdle(hHorn, "hornRunner");
    await flushMicrotasks();
    expect(hHornSvc?.getCharacteristic(Characteristic.On).value).toBe(true);
    expect(hasOwnTruthyProp(hHorn, "hornTimer")).toBe(true);
    hHorn.dispose();
    expect(hasOwnTruthyProp(hHorn, "hornTimer")).toBe(false);

    handler.dispose();
    platform.commandQueue.dispose();
  });

  it("cancels pendingStopTimer on preset-switch scenes and supports opt-in stateless buttons mode", async () => {
    const api = createHomebridgeApi();
    const { Service, Characteristic } = api.hap;
    const vehicle = makeTestVehicle();

    // Preset-switch scene (Full Heat = Off, Full Cool = On)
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

      resPrimary?.getCharacteristic(Characteristic.On).setValue(true);
      await deferred.waitForPending(1);
      deferred.resolveNext(true);
      await waitRunnerIdle(handler, "engineRunner");
      await platform.commandQueue.whenIdle();

      resPrimary?.getCharacteristic(Characteristic.On).setValue(false);
      resCool?.getCharacteristic(Characteristic.On).setValue(true);
      await deferred.waitForPending(1);
      deferred.resolveNext(true);
      await waitRunnerIdle(handler, "engineRunner");
      await platform.commandQueue.whenIdle();

      expect(deferred.calls.map((c) => c.command)).toEqual(["remote_start", "remote_start"]);

      resCool?.getCharacteristic(Characteristic.On).setValue(false);
      expect(resCool?.getCharacteristic(Characteristic.On).value).toBe(false);
      resCool?.getCharacteristic(Characteristic.On).setValue(true);
      await flushMicrotasks();
      expect(resCool?.getCharacteristic(Characteristic.On).value).toBe(true);
      await new Promise((r) => {
        setTimeout(r, 60);
      });
      expect(deferred.calls).toHaveLength(2);

      handler.dispose();
      platform.commandQueue.dispose();
    }

    // Opt-in stateless buttons mode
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

      expect(accessory.getServiceById(Service.LockMechanism, "lock-doors")).toBeUndefined();
      const lockBtn = accessory.getServiceById(Service.Switch, "button-lock");
      const unlockBtn = accessory.getServiceById(Service.Switch, "button-unlock");
      const startBtn = accessory.getServiceById(Service.Switch, "remote-start-primary");
      const stopBtn = accessory.getServiceById(Service.Switch, "button-remote-stop");
      expect(lockBtn && unlockBtn && startBtn && stopBtn).toBeTruthy();

      unlockBtn?.getCharacteristic(Characteristic.On).setValue(true);
      unlockBtn?.getCharacteristic(Characteristic.On).setValue(true);
      await flushMicrotasks();
      expect(deferred.calls).toHaveLength(1);
      expect(deferred.calls[0]?.command).toBe("unlock");
      deferred.resolveNext(true);
      await waitRunnerIdle(handler, "lockRunner");

      startBtn?.getCharacteristic(Characteristic.On).setValue(true);
      await flushMicrotasks();
      expect(deferred.calls[1]?.command).toBe("remote_start");
      deferred.resolveNext(true);
      await waitRunnerIdle(handler, "engineRunner");

      const callsBeforeOff = deferred.calls.length;
      startBtn?.getCharacteristic(Characteristic.On).setValue(false);
      await flushMicrotasks();
      expect(deferred.calls).toHaveLength(callsBeforeOff);

      stopBtn?.getCharacteristic(Characteristic.On).setValue(true);
      await flushMicrotasks();
      expect(deferred.calls[2]?.command).toBe("remote_stop");
      deferred.resolveNext(true);
      await waitRunnerIdle(handler, "engineRunner");

      await handler.refreshTelemetry({ force: true });
      expect(accessory.getServiceById(Service.LockMechanism, "lock-doors")).toBeUndefined();

      handler.dispose();
      platform.commandQueue.dispose();
    }
  });
});
