import { describe, expect, it } from "vite-plus/test";

import { CommandQueue } from "../src/commandQueue";
import { SubaruLinkPlatform } from "../src/platform";
import { SubaruVehicleAccessory } from "../src/platformAccessory";
import type { SubaruLinkConfig } from "../src/settings";
import {
  createDeferredBridge,
  createHomebridgeApi,
  createSilentLogger,
  flushMicrotasks,
  getOwnRecordProp,
  makeTestVehicle,
  waitRunnerIdle,
} from "./helpers";

describe("Account-wide priority CommandQueue & automation ordering", () => {
  it("enforces spacing, priority overtake, failure isolation, clock-jump safety, config bounds, and dispose", async () => {
    let clock = 5000;
    const sleepCalls: Array<number> = [];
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

    const order: Array<string> = [];
    const pUnlock = queue.run(
      "unlock",
      async () => {
        order.push("unlock");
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

    expect(await pStart).toBe("started");
    await expect(pUnlock).rejects.toThrow(/transient unlock error/);
    expect(order).toEqual(["remote_start", "unlock"]);
    expect(sleepCalls).toContain(500);
    expect(sleepCalls).toContain(2000);
    expect(sleepCalls.every((ms) => ms <= 2000)).toBe(true);

    // Empty-string and out-of-range config parsing
    const cfgApi = createHomebridgeApi();
    const malformedCfg: SubaruLinkConfig = {
      platform: "SubaruLink",
      name: "SubaruLink",
      commandBatchWindowMs: 999_999,
    };
    Reflect.set(malformedCfg, "commandGapSeconds", "");
    const cfgPlat = new SubaruLinkPlatform(createSilentLogger(), malformedCfg, cfgApi);
    const queueOpts = getOwnRecordProp(cfgPlat.commandQueue, "options");
    expect(queueOpts.minGapMs).toBe(2000);
    expect(queueOpts.batchWindowMs).toBe(10_000);
    cfgPlat.commandQueue.dispose();

    // Dispose rejects waiting entries cleanly
    let releaseBlocker!: (val: string) => void;
    const blocker = queue.run(
      "first",
      () =>
        new Promise<string>((r) => {
          releaseBlocker = r;
        }),
    );
    const waiting = queue.run("second", async () => "never");
    await flushMicrotasks();
    queue.dispose();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    releaseBlocker("done");
    await blocker;
  });

  it("orders remote_start ahead of unlock across multi-vehicle accessories and updates lock state", async () => {
    const api = createHomebridgeApi();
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

    deferred.setTelemetry({
      vin: v1.vin,
      doors: {},
      windows: {},
      locks: { front_left_lock: "UNLOCKED" },
      raw: {},
    });
    await h1.refreshTelemetry({ force: true });
    expect(lockSvc1?.getCharacteristic(Characteristic.LockCurrentState).value).toBe(
      Characteristic.LockCurrentState.UNSECURED,
    );

    lockSvc1
      ?.getCharacteristic(Characteristic.LockTargetState)
      .setValue(Characteristic.LockTargetState.UNSECURED);
    resSvc1?.getCharacteristic(Characteristic.On).setValue(true);
    lockSvc2
      ?.getCharacteristic(Characteristic.LockTargetState)
      .setValue(Characteristic.LockTargetState.UNSECURED);

    await deferred.waitForCalls(1);
    expect(deferred.calls).toHaveLength(1);
    expect(deferred.calls[0]?.command).toBe("remote_start");
    expect(logger.logs.some((l) => l.msg.includes("goes first, ahead of"))).toBe(true);

    // Background non-waking telemetry poll defers while queue is busy
    let getTelCalled = false;
    const origGetTelemetry = platform.bridge.getTelemetry;
    platform.bridge.getTelemetry = async () => {
      getTelCalled = true;
      return { vin: v1.vin, doors: {}, windows: {}, locks: {}, raw: {} };
    };
    await h1.refreshTelemetry({ wake: false, force: false });
    expect(getTelCalled).toBe(false);
    platform.bridge.getTelemetry = origGetTelemetry;

    // Finish remote_start -> LockCurrentState SECURED, LockTargetState stays UNSECURED while unlock pending
    deferred.resolveNext(true);
    await deferred.waitForCalls(2);
    expect(lockSvc1?.getCharacteristic(Characteristic.LockCurrentState).value).toBe(
      Characteristic.LockCurrentState.SECURED,
    );
    expect(lockSvc1?.getCharacteristic(Characteristic.LockTargetState).value).toBe(
      Characteristic.LockTargetState.UNSECURED,
    );
    expect(deferred.calls[1]?.vin).toBe(v1.vin);
    expect(deferred.calls[1]?.command).toBe("unlock");

    // Fail queued v1 unlock -> LockTargetState rolls back to SECURED
    deferred.setTelemetry({ vin: v1.vin, doors: {}, windows: {}, locks: {}, raw: {} });
    deferred.resolveNext(false);
    await deferred.waitForCalls(3);
    expect(lockSvc1?.getCharacteristic(Characteristic.LockCurrentState).value).toBe(
      Characteristic.LockCurrentState.SECURED,
    );
    expect(lockSvc1?.getCharacteristic(Characteristic.LockTargetState).value).toBe(
      Characteristic.LockTargetState.SECURED,
    );
    expect(deferred.calls[2]?.vin).toBe(v2.vin);
    expect(deferred.calls[2]?.command).toBe("unlock");
    deferred.resolveNext(true);
    await platform.commandQueue.whenIdle();

    // Standalone remote_start marks LockMechanism SECURED
    resSvc1?.getCharacteristic(Characteristic.On).setValue(false);
    await deferred.waitForCalls(4);
    deferred.resolveNext(true);
    await waitRunnerIdle(h1, "engineRunner");
    await platform.commandQueue.whenIdle();

    lockSvc1
      ?.getCharacteristic(Characteristic.LockTargetState)
      .setValue(Characteristic.LockTargetState.UNSECURED);
    await deferred.waitForCalls(5);
    deferred.resolveNext(true);
    await waitRunnerIdle(h1, "lockRunner");
    await platform.commandQueue.whenIdle();
    await flushMicrotasks();
    expect(lockSvc1?.getCharacteristic(Characteristic.LockCurrentState).value).toBe(
      Characteristic.LockCurrentState.UNSECURED,
    );

    resSvc1?.getCharacteristic(Characteristic.On).setValue(true);
    await deferred.waitForCalls(6);
    deferred.resolveNext(true);
    await waitRunnerIdle(h1, "engineRunner");
    await platform.commandQueue.whenIdle();
    await flushMicrotasks();
    expect(lockSvc1?.getCharacteristic(Characteristic.LockCurrentState).value).toBe(
      Characteristic.LockCurrentState.SECURED,
    );
    expect(lockSvc1?.getCharacteristic(Characteristic.LockTargetState).value).toBe(
      Characteristic.LockTargetState.SECURED,
    );

    h1.dispose();
    h2.dispose();
    platform.commandQueue.dispose();
  });
});
