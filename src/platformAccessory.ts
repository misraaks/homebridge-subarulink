import type { CharacteristicValue, PlatformAccessory, Service, WithUUID } from "homebridge";

import type { IntentOutcome } from "./intentRunner";
import { IntentRunner } from "./intentRunner";
import type { SubaruLinkPlatform } from "./platform";
import type { DiscoveredVehicle, SubaruCommandArgs, SubaruRemoteCommand } from "./settings";
import { formatLogError, parseBoundedNumber, sanitizeHapName } from "./settings";

type LockIntent = "lock" | "unlock";
type EngineIntent = { kind: "start"; preset: string } | { kind: "stop" };

/** Momentary buttons flip back to Off after this delay. */
const MOMENTARY_RESET_MS = 1000;

/**
 * Queue priority per command (higher is sent first among waiting commands).
 * Remote start locks the car, so it must run before a queued unlock; otherwise
 * "start + unlock" would leave the car locked.
 */
const COMMAND_PRIORITY: Partial<Record<SubaruRemoteCommand, number>> = {
  remote_start: 10,
};

const DOOR_SENSOR_DEFS = [
  { key: "front_left_door", label: "Front Left Door" },
  { key: "front_right_door", label: "Front Right Door" },
  { key: "rear_left_door", label: "Rear Left Door" },
  { key: "rear_right_door", label: "Rear Right Door" },
  { key: "boot", label: "Trunk / Tailgate" },
  { key: "hood", label: "Engine Hood" },
] as const;

const WINDOW_SENSOR_LABELS: Record<string, string> = {
  front_left_window: "Front Left Window",
  front_right_window: "Front Right Window",
  rear_left_window: "Rear Left Window",
  rear_right_window: "Rear Right Window",
  sunroof: "Sunroof",
};

/**
 * Represents a single Subaru vehicle in HomeKit with support for:
 * - Stateful Door Lock Mechanism (`lock` / `unlock` + telemetry sync), or opt-in
 *   stateless Lock Doors / Unlock Doors momentary buttons (`useStatelessButtons`)
 * - Stateful Remote Start / Stop climate preset switches, or opt-in stateless
 *   Remote Start buttons + Stop Engine button (`useStatelessButtons`)
 * - Optional Tailgate Unlock button (`unlock` with `TAILGATE_DOOR`)
 * - Optional Flash Lights Switch (`lights` / `lights_stop`)
 * - Optional Panic Horn Switch (`horn` / `horn_stop`)
 * - Optional Force Vehicle Wake & Poll button (`update` + `fetch`)
 * - Optional PHEV Charge Start button (`charge_start`)
 * - EV Battery Service (for Crosstrek PHEV / EV models)
 * - Door, Trunk, Hood & Power Window / Sunroof Contact Sensors
 * - Optional Exterior Temperature Sensor (if reported by vehicle/API in °C)
 *
 * Every remote command is fire-and-forget: HomeKit `onSet` handlers return
 * immediately and the command runs in the background through an
 * {@link IntentRunner} and the account-wide {@link CommandQueue}. Repeated writes
 * for a command already in flight are dropped, so a slow MySubaru round trip
 * can never turn into duplicate commands.
 */
export class SubaruVehicleAccessory {
  private readonly platform: SubaruLinkPlatform;
  private readonly accessory: PlatformAccessory;
  private readonly vehicle: DiscoveredVehicle;
  private readonly statelessButtons: boolean;
  private lockService?: Service;
  private lockButton?: Service;
  private unlockButton?: Service;
  private primaryResSwitch?: Service;
  private stopEngineButton?: Service;
  private presetSwitches = new Map<string, Service>();
  private tailgateSwitch?: Service;
  private lightsSwitch?: Service;
  private hornSwitch?: Service;
  private locateSwitch?: Service;
  private evChargeSwitch?: Service;
  private evBatteryService?: Service;
  private tempSensorService?: Service;
  private contactSensors = new Map<string, Service>();

  // Command runners
  private readonly lockRunner: IntentRunner<LockIntent>;
  private readonly engineRunner: IntentRunner<EngineIntent>;
  private readonly lightsRunner: IntentRunner<boolean>;
  private readonly hornRunner: IntentRunner<boolean>;
  private readonly tailgateRunner: IntentRunner<true>;
  private readonly evChargeRunner: IntentRunner<true>;
  private readonly wakeRunner: IntentRunner<true>;

  // Internal states (used in stateful mode and for lights/horn/timers)
  private lockTargetState: number;
  private lockCurrentState: number;
  private lockStateVersion = 0;
  private engineRunning = false;
  private activePreset: string | null = null;
  private engineTimer?: NodeJS.Timeout;
  private pendingStopTimer?: NodeJS.Timeout;
  private lightsTimer?: NodeJS.Timeout;
  private hornTimer?: NodeJS.Timeout;
  private momentaryTimers = new Map<Service, NodeJS.Timeout>();
  private lightsActive = false;
  private hornActive = false;
  private activeRefreshes = 0;
  private refreshSeq = 0;
  private appliedRefreshSeq = 0;
  private consecutiveRefreshFailures = 0;

  constructor(
    platform: SubaruLinkPlatform,
    accessory: PlatformAccessory,
    vehicle: DiscoveredVehicle,
  ) {
    this.platform = platform;
    this.accessory = accessory;
    this.vehicle = vehicle;
    const { Service, Characteristic } = this.platform;
    this.statelessButtons = Boolean(this.platform.config.useStatelessButtons);

    this.lockTargetState = Characteristic.LockTargetState.SECURED;
    this.lockCurrentState = Characteristic.LockCurrentState.SECURED;

    const onCallbackError = (err: unknown) =>
      this.platform.log.error(
        `[${this.vehicle.name}] Internal state update failed: ${formatLogError(err)}`,
      );

    this.lockRunner = new IntentRunner<LockIntent>({
      execute: (intent) =>
        intent === "lock"
          ? this.sendSimpleCommand("lock")
          : this.sendSimpleCommand("unlock", { door: this.unlockMode() }),
      onSuccess: (intent) => this.onLockSucceeded(intent),
      onFailure: (intent, err) => this.onLockFailed(intent, err),
      onCallbackError,
    });

    this.engineRunner = new IntentRunner<EngineIntent>({
      execute: (intent) =>
        intent.kind === "start"
          ? this.sendSimpleCommand("remote_start", { preset: intent.preset })
          : this.sendSimpleCommand("remote_stop"),
      onSuccess: (intent) => this.onEngineSucceeded(intent),
      onFailure: (intent, err) => this.onEngineFailed(intent, err),
      isSame: (a, b) =>
        (a.kind === "stop" && b.kind === "stop") ||
        (a.kind === "start" && b.kind === "start" && a.preset === b.preset),
      onCallbackError,
    });

    this.lightsRunner = new IntentRunner<boolean>({
      execute: (on) => this.sendSimpleCommand(on ? "lights" : "lights_stop"),
      onSuccess: (on) => this.onLightsSucceeded(on),
      onFailure: (on, err) => {
        this.platform.log.error(
          `[${this.vehicle.name}] ${on ? "lights" : "lights_stop"} command failed: ${formatLogError(err)}`,
        );
        this.lightsSwitch?.updateCharacteristic(Characteristic.On, this.lightsDisplayState());
      },
      onCallbackError,
    });

    this.hornRunner = new IntentRunner<boolean>({
      execute: (on) => this.sendSimpleCommand(on ? "horn" : "horn_stop"),
      onSuccess: (on) => this.onHornSucceeded(on),
      onFailure: (on, err) => {
        this.platform.log.error(
          `[${this.vehicle.name}] ${on ? "horn" : "horn_stop"} command failed: ${formatLogError(err)}`,
        );
        this.hornSwitch?.updateCharacteristic(Characteristic.On, this.hornDisplayState());
      },
      onCallbackError,
    });

    this.tailgateRunner = new IntentRunner<true>({
      execute: () => this.sendSimpleCommand("unlock", { door: "TAILGATE_DOOR" }),
      onSuccess: () => {
        this.platform.log.info(`[${this.vehicle.name}] Tailgate unlocked.`);
        if (this.statelessButtons || !this.lockService) {
          return;
        }
        this.lockStateVersion++;
        this.lockCurrentState = Characteristic.LockCurrentState.UNSECURED;
        this.lockService.updateCharacteristic(
          Characteristic.LockCurrentState,
          this.lockCurrentState,
        );
        if (!this.lockRunner.busy) {
          this.lockTargetState = Characteristic.LockTargetState.UNSECURED;
          this.lockService.updateCharacteristic(
            Characteristic.LockTargetState,
            this.lockTargetState,
          );
        }
      },
      onFailure: (_i, err) =>
        this.platform.log.error(
          `[${this.vehicle.name}] Tailgate unlock failed: ${formatLogError(err)}`,
        ),
      onCallbackError,
    });

    this.evChargeRunner = new IntentRunner<true>({
      execute: () => this.sendSimpleCommand("charge_start"),
      onSuccess: () => this.platform.log.info(`[${this.vehicle.name}] EV charging started.`),
      onFailure: (_i, err) =>
        this.platform.log.error(
          `[${this.vehicle.name}] EV charge_start failed: ${formatLogError(err)}`,
        ),
      onCallbackError,
    });

    this.wakeRunner = new IntentRunner<true>({
      // Waking the car is a remote command too, so it waits its turn in the queue.
      // refreshTelemetry logs its own failures and never throws.
      execute: () =>
        this.platform.commandQueue.run(`[${this.vehicle.name}] vehicle wake/poll`, () =>
          this.refreshTelemetry({ wake: true, force: true }),
        ),
      onSuccess: () => undefined,
      onFailure: () => undefined,
      onCallbackError,
    });

    // 1. Accessory Information
    this.accessory
      .getService(Service.AccessoryInformation)
      ?.setCharacteristic(Characteristic.Name, sanitizeHapName(this.vehicle.name, "Subaru"))
      .setCharacteristic(Characteristic.Manufacturer, "Subaru")
      .setCharacteristic(
        Characteristic.Model,
        `${this.vehicle.model_year} ${this.vehicle.model_name}`,
      )
      .setCharacteristic(Characteristic.SerialNumber, this.vehicle.vin)
      .setCharacteristic(Characteristic.FirmwareRevision, this.vehicle.api_gen);

    // 2. Door Lock Service (stateful LockMechanism or opt-in stateless Lock/Unlock buttons)
    if (this.statelessButtons) {
      for (const svc of this.accessory.services.slice()) {
        if (svc.UUID === Service.LockMechanism.UUID) {
          this.accessory.removeService(svc);
        }
      }
      this.lockService = undefined;
      if (this.vehicle.has_remote) {
        this.lockButton = this.getOrAddService(
          Service.Switch,
          `${this.vehicle.name} Lock Doors`,
          "button-lock",
        );
        this.lockButton
          .updateCharacteristic(Characteristic.On, false)
          .getCharacteristic(Characteristic.On)
          .onGet(() => false)
          .onSet((val) =>
            this.pressButton(val, this.lockButton, "lock", () => this.lockRunner.request("lock")),
          );

        this.unlockButton = this.getOrAddService(
          Service.Switch,
          `${this.vehicle.name} Unlock Doors`,
          "button-unlock",
        );
        this.unlockButton
          .updateCharacteristic(Characteristic.On, false)
          .getCharacteristic(Characteristic.On)
          .onGet(() => false)
          .onSet((val) =>
            this.pressButton(val, this.unlockButton, "unlock", () =>
              this.lockRunner.request("unlock"),
            ),
          );
      } else {
        this.removeServiceIfPresent(Service.Switch, "button-lock");
        this.removeServiceIfPresent(Service.Switch, "button-unlock");
      }
    } else {
      this.removeServiceIfPresent(Service.Switch, "button-lock");
      this.removeServiceIfPresent(Service.Switch, "button-unlock");
      if (this.vehicle.has_remote) {
        const lockName = sanitizeHapName(`${this.vehicle.name} Doors`);
        this.lockService =
          this.accessory.getServiceById(Service.LockMechanism, "lock-doors") ||
          this.accessory.getService(Service.LockMechanism) ||
          this.accessory.addService(Service.LockMechanism, lockName, "lock-doors");

        this.configureServiceName(this.lockService, lockName);

        this.lockService
          .updateCharacteristic(Characteristic.LockCurrentState, this.lockCurrentState)
          .getCharacteristic(Characteristic.LockCurrentState)
          .onGet(() => this.lockCurrentState);

        this.lockService
          .updateCharacteristic(Characteristic.LockTargetState, this.lockTargetState)
          .getCharacteristic(Characteristic.LockTargetState)
          .onGet(() => this.lockTargetState)
          .onSet(this.handleLockTargetSet.bind(this));
      } else {
        for (const svc of this.accessory.services.slice()) {
          if (svc.UUID === Service.LockMechanism.UUID) {
            this.accessory.removeService(svc);
          }
        }
      }
    }

    // 3. Remote Engine / Climate Start Switches (if vehicle has RES or is EV)
    const activePresetSubtypes = new Set<string>();
    if (this.vehicle.has_res || this.vehicle.is_ev) {
      const defaultPreset =
        (this.platform.config.defaultPreset || "Full Heat").trim() || "Full Heat";
      const primaryName = sanitizeHapName(`${this.vehicle.name} Remote Start - ${defaultPreset}`);
      activePresetSubtypes.add("remote-start-primary");

      const primarySwitch = this.getOrAddService(
        Service.Switch,
        primaryName,
        "remote-start-primary",
      );
      this.primaryResSwitch = primarySwitch;
      if (this.statelessButtons) {
        primarySwitch
          .updateCharacteristic(Characteristic.On, false)
          .getCharacteristic(Characteristic.On)
          .onGet(() => false)
          .onSet((val) => this.pressStart(val, primarySwitch, defaultPreset));

        this.stopEngineButton = this.getOrAddService(
          Service.Switch,
          `${this.vehicle.name} Stop Engine`,
          "button-remote-stop",
        );
        this.stopEngineButton
          .updateCharacteristic(Characteristic.On, false)
          .getCharacteristic(Characteristic.On)
          .onGet(() => false)
          .onSet((val) =>
            this.pressButton(val, this.stopEngineButton, "remote stop", () =>
              this.engineRunner.request({ kind: "stop" }),
            ),
          );
      } else {
        this.removeServiceIfPresent(Service.Switch, "button-remote-stop");
        this.primaryResSwitch
          .updateCharacteristic(Characteristic.On, false)
          .getCharacteristic(Characteristic.On)
          .onGet(() => this.isPresetOn(defaultPreset))
          .onSet((val) => this.handleRemoteStartSet(defaultPreset, val));
      }

      // Additional Preset Switches
      const extraPresets = Array.isArray(this.platform.config.additionalPresets)
        ? this.platform.config.additionalPresets
        : [];
      for (const preset of extraPresets) {
        if (typeof preset !== "string") {
          continue;
        }
        const cleanPreset = preset.trim();
        if (!cleanPreset || cleanPreset.toLowerCase() === defaultPreset.toLowerCase()) {
          continue;
        }
        const slug = cleanPreset
          .toLowerCase()
          .replaceAll(/[^a-z0-9]+/g, "-")
          .replaceAll(/^-+|-+$/g, "");
        if (!slug || slug === "primary") {
          continue;
        }
        const subType = `remote-start-${slug}`;
        if (activePresetSubtypes.has(subType)) {
          continue;
        }
        activePresetSubtypes.add(subType);

        const switchName = sanitizeHapName(`${this.vehicle.name} Start - ${cleanPreset}`);
        const svc = this.getOrAddService(Service.Switch, switchName, subType);
        if (this.statelessButtons) {
          svc
            .updateCharacteristic(Characteristic.On, false)
            .getCharacteristic(Characteristic.On)
            .onGet(() => false)
            .onSet((val) => this.pressStart(val, svc, cleanPreset));
        } else {
          svc
            .updateCharacteristic(Characteristic.On, false)
            .getCharacteristic(Characteristic.On)
            .onGet(() => this.isPresetOn(cleanPreset))
            .onSet((val) => this.handleRemoteStartSet(cleanPreset, val));
        }

        this.presetSwitches.set(cleanPreset, svc);
      }
    } else {
      this.removeServiceIfPresent(Service.Switch, "button-remote-stop");
    }

    // Prune any stale cached remote-start switches no longer configured
    for (const svc of this.accessory.services.slice()) {
      if (
        svc.UUID === Service.Switch.UUID &&
        svc.subtype?.startsWith("remote-start-") &&
        !activePresetSubtypes.has(svc.subtype)
      ) {
        this.accessory.removeService(svc);
      }
    }

    // 4. Optional Tailgate Unlock Momentary Switch
    if (this.vehicle.has_remote && this.platform.config.exposeTailgateUnlockSwitch) {
      const name = `${this.vehicle.name} Unlock Tailgate`;
      this.tailgateSwitch = this.getOrAddService(Service.Switch, name, "unlock-tailgate");
      this.tailgateSwitch
        .updateCharacteristic(Characteristic.On, false)
        .getCharacteristic(Characteristic.On)
        .onGet(() => false)
        .onSet(this.handleTailgateUnlock.bind(this));
    } else {
      this.removeServiceIfPresent(Service.Switch, "unlock-tailgate");
    }

    // 5. Optional Hazard Lights Switch
    if (this.vehicle.has_remote && (this.platform.config.exposeLightsSwitch ?? true)) {
      const name = `${this.vehicle.name} Flash Lights`;
      this.lightsSwitch = this.getOrAddService(Service.Switch, name, "flash-lights");
      this.lightsSwitch
        .updateCharacteristic(Characteristic.On, this.lightsDisplayState())
        .getCharacteristic(Characteristic.On)
        .onGet(() => this.lightsDisplayState())
        .onSet(this.handleLightsSet.bind(this));
    } else {
      this.removeServiceIfPresent(Service.Switch, "flash-lights");
    }

    // 6. Optional Panic Horn Switch
    if (this.vehicle.has_remote && this.platform.config.exposeHornSwitch) {
      const name = `${this.vehicle.name} Horn`;
      this.hornSwitch = this.getOrAddService(Service.Switch, name, "panic-horn");
      this.hornSwitch
        .updateCharacteristic(Characteristic.On, this.hornDisplayState())
        .getCharacteristic(Characteristic.On)
        .onGet(() => this.hornDisplayState())
        .onSet(this.handleHornSet.bind(this));
    } else {
      this.removeServiceIfPresent(Service.Switch, "panic-horn");
    }

    // 7. Optional Force Wake / Poll Switch
    if (this.vehicle.has_remote && (this.platform.config.exposeLocateSwitch ?? true)) {
      const name = `${this.vehicle.name} Refresh Vehicle Status`;
      this.locateSwitch = this.getOrAddService(Service.Switch, name, "force-wake-poll");
      this.locateSwitch
        .updateCharacteristic(Characteristic.On, false)
        .getCharacteristic(Characteristic.On)
        .onGet(() => false)
        .onSet(this.handleForceWakePoll.bind(this));
    } else {
      this.removeServiceIfPresent(Service.Switch, "force-wake-poll");
    }

    // 8. PHEV / EV Charge Start Switch & Battery Level Service
    if (this.vehicle.is_ev) {
      const chargeName = `${this.vehicle.name} EV Charge`;
      this.evChargeSwitch = this.getOrAddService(Service.Switch, chargeName, "ev-charge-start");
      this.evChargeSwitch
        .updateCharacteristic(Characteristic.On, false)
        .getCharacteristic(Characteristic.On)
        .onGet(() => false)
        .onSet(this.handleEvChargeStart.bind(this));

      const batName = `${this.vehicle.name} EV Battery`;
      this.evBatteryService = this.getOrAddService(Service.Battery, batName, "ev-battery");
    } else {
      this.removeServiceIfPresent(Service.Switch, "ev-charge-start");
      this.removeServiceIfPresent(Service.Battery, "ev-battery");
    }

    // 9. Door, Boot, Hood & Window Contact Sensors
    if (this.platform.config.exposeDoorWindowSensors ?? true) {
      for (const def of DOOR_SENSOR_DEFS) {
        const subType = `sensor-${def.key}`;
        const sensorName = `${this.vehicle.name} ${def.label}`;
        const svc = this.getOrAddService(Service.ContactSensor, sensorName, subType);
        this.contactSensors.set(def.key, svc);
      }
      // Restore any cached dynamic window/sunroof contact sensors
      for (const [winKey, label] of Object.entries(WINDOW_SENSOR_LABELS)) {
        const subType = `sensor-${winKey}`;
        const existingWin = this.accessory.getServiceById(Service.ContactSensor, subType);
        if (existingWin) {
          this.configureServiceName(existingWin, `${this.vehicle.name} ${label}`);
          this.contactSensors.set(winKey, existingWin);
        }
      }
    } else {
      for (const svc of this.accessory.services.slice()) {
        if (svc.UUID === Service.ContactSensor.UUID && svc.subtype?.startsWith("sensor-")) {
          this.accessory.removeService(svc);
        }
      }
    }

    // Restore cached Exterior Temperature Sensor if present
    const existingTemp = this.accessory.getServiceById(Service.TemperatureSensor, "ext-temp");
    if (existingTemp) {
      this.configureServiceName(existingTemp, `${this.vehicle.name} Exterior Temp`);
      this.tempSensorService = existingTemp;
    }
  }

  public dispose(): void {
    if (this.engineTimer) {
      clearTimeout(this.engineTimer);
      this.engineTimer = undefined;
    }
    if (this.pendingStopTimer) {
      clearTimeout(this.pendingStopTimer);
      this.pendingStopTimer = undefined;
    }
    if (this.lightsTimer) {
      clearTimeout(this.lightsTimer);
      this.lightsTimer = undefined;
    }
    if (this.hornTimer) {
      clearTimeout(this.hornTimer);
      this.hornTimer = undefined;
    }
    for (const timer of this.momentaryTimers.values()) {
      clearTimeout(timer);
    }
    this.momentaryTimers.clear();
    this.lockRunner.dispose();
    this.engineRunner.dispose();
    this.lightsRunner.dispose();
    this.hornRunner.dispose();
    this.tailgateRunner.dispose();
    this.evChargeRunner.dispose();
    this.wakeRunner.dispose();
  }

  private getOrAddService(
    serviceClass: WithUUID<typeof Service>,
    displayName: string,
    subType: string,
  ): Service {
    const safeName = sanitizeHapName(displayName);
    const svc =
      this.accessory.getServiceById(serviceClass, subType) ||
      this.accessory.addService(serviceClass, safeName, subType);
    this.configureServiceName(svc, safeName);
    return svc;
  }

  private configureServiceName(service: Service, displayName: string): void {
    const { Characteristic } = this.platform;
    const safeName = sanitizeHapName(displayName);
    service.setCharacteristic(Characteristic.Name, safeName);
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    service.setCharacteristic(Characteristic.ConfiguredName, safeName);
  }

  private removeServiceIfPresent(serviceType: WithUUID<typeof Service>, subType: string): void {
    const existing = this.accessory.getServiceById(serviceType, subType);
    if (existing) {
      this.accessory.removeService(existing);
    }
  }

  /**
   * Sends the command through the account-wide queue (one MySubaru command at a
   * time, with a pause between them); throws if MySubaru did not confirm it.
   */
  private async sendSimpleCommand(
    command: SubaruRemoteCommand,
    args: SubaruCommandArgs = {},
  ): Promise<void> {
    const bridge = this.platform.bridge;
    if (!bridge) {
      throw new Error("MySubaru client is not initialized");
    }
    const label = `[${this.vehicle.name}] ${command}`;
    const ok = await this.platform.commandQueue.run(
      label,
      () => {
        this.platform.log.info(`[${this.vehicle.name}] Sending ${command} command...`);
        return bridge.executeCommand(this.vehicle.vin, command, args);
      },
      { priority: COMMAND_PRIORITY[command] ?? 0 },
    );
    if (!ok) {
      throw new Error(`MySubaru did not confirm the ${command} command`);
    }
  }

  private logOutcome(outcome: IntentOutcome, label: string): void {
    if (outcome === "duplicate") {
      this.platform.log.info(
        `[${this.vehicle.name}] Ignoring repeated ${label} request; one is already in progress.`,
      );
    } else if (outcome === "queued") {
      this.platform.log.info(
        `[${this.vehicle.name}] ${label} queued; it will run when the current command finishes.`,
      );
    }
  }

  private unlockMode(): string {
    return this.platform.config.unlockMode || "ALL_DOORS";
  }

  // ---- Door lock ---------------------------------------------------------

  /** HomeKit write handler: returns immediately; the command runs in the background. */
  private handleLockTargetSet(value: CharacteristicValue): void {
    const { Characteristic } = this.platform;
    const target = Number(value);
    this.lockStateVersion++;
    this.lockTargetState = target;
    const intent: LockIntent =
      target === Characteristic.LockTargetState.SECURED ? "lock" : "unlock";
    this.logOutcome(this.lockRunner.request(intent), intent);
  }

  private onLockSucceeded(intent: LockIntent): void {
    const secured = intent === "lock";
    const mode = secured ? "" : ` (${this.unlockMode()})`;
    this.platform.log.info(
      `[${this.vehicle.name}] Vehicle ${secured ? "locked" : "unlocked"}${mode}.`,
    );
    if (this.statelessButtons || !this.lockService) {
      return;
    }
    this.lockStateVersion++;
    const { Characteristic } = this.platform;
    this.lockCurrentState = secured
      ? Characteristic.LockCurrentState.SECURED
      : Characteristic.LockCurrentState.UNSECURED;
    this.lockService.updateCharacteristic(Characteristic.LockCurrentState, this.lockCurrentState);
    if (!this.lockRunner.busy) {
      this.lockTargetState = secured
        ? Characteristic.LockTargetState.SECURED
        : Characteristic.LockTargetState.UNSECURED;
      this.lockService.updateCharacteristic(Characteristic.LockTargetState, this.lockTargetState);
    }
  }

  private onLockFailed(intent: LockIntent, err: unknown): void {
    const label = intent === "lock" ? "Lock" : "Unlock";
    this.platform.log.error(
      `[${this.vehicle.name}] ${label} command failed: ${formatLogError(err)}`,
    );
    if (this.statelessButtons || !this.lockService || this.lockRunner.busy) {
      return;
    }
    const { Characteristic } = this.platform;
    // Roll the target back to the last confirmed state so HomeKit stops showing "Locking…/Unlocking…".
    this.lockTargetState =
      this.lockCurrentState === Characteristic.LockCurrentState.UNSECURED
        ? Characteristic.LockTargetState.UNSECURED
        : Characteristic.LockTargetState.SECURED;
    this.lockService.updateCharacteristic(Characteristic.LockTargetState, this.lockTargetState);
    // The car may still have acted (e.g. MySubaru timed out confirming), so resync from telemetry.
    this.refreshTelemetry({ force: true }).catch((error: unknown) => {
      this.platform.log.debug(
        `[${this.vehicle.name}] Post-failure telemetry resync error: ${formatLogError(error)}`,
      );
    });
  }

  // ---- Remote engine start / stop ---------------------------------------

  /** HomeKit write handler (stateful switches): returns immediately; runs in background. */
  private handleRemoteStartSet(presetName: string, value: CharacteristicValue): void {
    const turnOn = Boolean(value);
    if (!turnOn && !this.isPresetOn(presetName)) {
      return;
    }
    if (turnOn) {
      if (this.pendingStopTimer) {
        clearTimeout(this.pendingStopTimer);
        this.pendingStopTimer = undefined;
      }
      if (!this.engineRunner.busy && this.engineRunning && this.activePreset === presetName) {
        this.platform.log.info(
          `[${this.vehicle.name}] Remote start (${presetName}) is already running; not sending it again.`,
        );
        this.syncRemoteStartSwitches();
        return;
      }
      this.logOutcome(
        this.engineRunner.request({ kind: "start", preset: presetName }),
        `remote start (${presetName})`,
      );
      this.syncRemoteStartSwitches();
      return;
    }

    const stopDebounceMs = Math.min(150, this.platform.commandBatchWindowMs);
    if (stopDebounceMs > 0) {
      if (this.pendingStopTimer) {
        clearTimeout(this.pendingStopTimer);
      }
      this.pendingStopTimer = setTimeout(() => {
        this.pendingStopTimer = undefined;
        this.logOutcome(this.engineRunner.request({ kind: "stop" }), "remote stop");
        this.syncRemoteStartSwitches();
      }, stopDebounceMs);
      this.pendingStopTimer.unref?.();
      this.syncRemoteStartSwitches();
      return;
    }

    this.logOutcome(this.engineRunner.request({ kind: "stop" }), "remote stop");
    this.syncRemoteStartSwitches();
  }

  private onEngineSucceeded(intent: EngineIntent): void {
    if (this.statelessButtons) {
      this.platform.log.info(
        intent.kind === "start"
          ? `[${this.vehicle.name}] Remote start (${intent.preset}) confirmed.`
          : `[${this.vehicle.name}] Engine stopped.`,
      );
      return;
    }
    if (this.engineTimer) {
      clearTimeout(this.engineTimer);
      this.engineTimer = undefined;
    }
    if (intent.kind === "stop") {
      this.engineRunning = false;
      this.activePreset = null;
      this.platform.log.info(`[${this.vehicle.name}] Engine stopped.`);
    } else {
      this.engineRunning = true;
      this.activePreset = intent.preset;
      const runMinutes = parseBoundedNumber(
        this.platform.config.engineRunDurationMinutes,
        10,
        1,
        20,
      );
      this.engineTimer = setTimeout(
        () => {
          this.platform.log.debug(
            `[${this.vehicle.name}] Remote start ${runMinutes}-minute cycle finished; resetting HomeKit switch state to Off.`,
          );
          this.engineRunning = false;
          this.activePreset = null;
          this.syncRemoteStartSwitches();
        },
        runMinutes * 60 * 1000,
      );
      this.engineTimer.unref?.();
      this.platform.log.info(
        `[${this.vehicle.name}] Remote start (${intent.preset}) active for ${runMinutes}m.`,
      );
      this.markLockedByRemoteStart();
    }
    this.syncRemoteStartSwitches();
  }

  /**
   * Remote start locks the doors. Always update `LockCurrentState` so any
   * queued unlock failure rolls back to Locked, while keeping `LockTargetState`
   * untouched if a lock/unlock request is still pending.
   */
  private markLockedByRemoteStart(): void {
    if (this.statelessButtons || !this.lockService) {
      return;
    }
    this.lockStateVersion++;
    const { Characteristic } = this.platform;
    this.lockCurrentState = Characteristic.LockCurrentState.SECURED;
    this.lockService.updateCharacteristic(Characteristic.LockCurrentState, this.lockCurrentState);
    if (this.lockRunner.busy) {
      return;
    }
    this.lockTargetState = Characteristic.LockTargetState.SECURED;
    this.lockService.updateCharacteristic(Characteristic.LockTargetState, this.lockTargetState);
    this.platform.log.info(
      `[${this.vehicle.name}] Remote start locked the doors; lock shows Locked.`,
    );
  }

  private onEngineFailed(intent: EngineIntent, err: unknown): void {
    const label = intent.kind === "start" ? `Remote start (${intent.preset})` : "Remote stop";
    this.platform.log.error(`[${this.vehicle.name}] ${label} failed: ${formatLogError(err)}`);
    if (!this.statelessButtons) {
      this.syncRemoteStartSwitches();
    }
  }

  /** A preset switch shows On while its start is pending, or while it is confirmed running. */
  private isPresetOn(preset: string): boolean {
    if (this.pendingStopTimer) {
      return false;
    }
    const latest = this.engineRunner.latest;
    if (latest) {
      return latest.kind === "start" && latest.preset === preset;
    }
    return this.engineRunning && this.activePreset === preset;
  }

  private syncRemoteStartSwitches(): void {
    const { Characteristic } = this.platform;
    const defaultPreset = (this.platform.config.defaultPreset || "Full Heat").trim() || "Full Heat";

    this.primaryResSwitch?.updateCharacteristic(Characteristic.On, this.isPresetOn(defaultPreset));

    for (const [preset, svc] of this.presetSwitches.entries()) {
      svc.updateCharacteristic(Characteristic.On, this.isPresetOn(preset));
    }
  }

  // ---- Momentary buttons ---------------------------------------------------

  /**
   * HomeKit write handler for a momentary button: on press, requests the command
   * (which runs in the background) and flips the button back to Off. Turning a
   * button Off does nothing. Never awaits MySubaru.
   */
  private pressButton(
    value: CharacteristicValue,
    service: Service | undefined,
    label: string,
    request: () => IntentOutcome,
  ): void {
    if (!value) {
      return;
    }
    this.logOutcome(request(), label);
    if (!service) {
      return;
    }
    const prev = this.momentaryTimers.get(service);
    if (prev) {
      clearTimeout(prev);
    }
    const t = setTimeout(() => {
      this.momentaryTimers.delete(service);
      service.updateCharacteristic(this.platform.Characteristic.On, false);
    }, MOMENTARY_RESET_MS);
    t.unref?.();
    this.momentaryTimers.set(service, t);
  }

  private pressStart(value: CharacteristicValue, service: Service, preset: string): void {
    this.pressButton(value, service, `remote start (${preset})`, () =>
      this.engineRunner.request({ kind: "start", preset }),
    );
  }

  private handleTailgateUnlock(value: CharacteristicValue): void {
    this.pressButton(value, this.tailgateSwitch, "tailgate unlock", () =>
      this.tailgateRunner.request(true),
    );
  }

  public requestWake(): IntentOutcome {
    const outcome = this.wakeRunner.request(true);
    if (outcome === "started") {
      this.platform.log.info(
        `[${this.vehicle.name}] Waking vehicle telematics module to pull fresh sensor status...`,
      );
    }
    return outcome;
  }

  public whenWakeIdle(): Promise<void> {
    return this.wakeRunner.whenIdle();
  }

  private handleForceWakePoll(value: CharacteristicValue): void {
    this.pressButton(value, this.locateSwitch, "vehicle wake/poll", () => this.requestWake());
  }

  private handleEvChargeStart(value: CharacteristicValue): void {
    this.pressButton(value, this.evChargeSwitch, "EV charge start", () =>
      this.evChargeRunner.request(true),
    );
  }

  // ---- Lights & horn -----------------------------------------------------

  private handleLightsSet(value: CharacteristicValue): void {
    const on = Boolean(value);
    if (!on && !this.lightsDisplayState()) {
      return;
    }
    this.logOutcome(this.lightsRunner.request(on), on ? "flash lights" : "stop lights");
  }

  private lightsDisplayState(): boolean {
    return this.lightsRunner.latest ?? this.lightsActive;
  }

  private onLightsSucceeded(on: boolean): void {
    this.lightsActive = on;
    if (this.lightsTimer) {
      clearTimeout(this.lightsTimer);
      this.lightsTimer = undefined;
    }
    if (on) {
      this.lightsTimer = setTimeout(() => {
        this.lightsActive = false;
        this.lightsSwitch?.updateCharacteristic(
          this.platform.Characteristic.On,
          this.lightsDisplayState(),
        );
      }, 15_000);
      this.lightsTimer.unref?.();
    }
    this.platform.log.info(`[${this.vehicle.name}] Lights ${on ? "flashing" : "stopped"}.`);
    this.lightsSwitch?.updateCharacteristic(
      this.platform.Characteristic.On,
      this.lightsDisplayState(),
    );
  }

  private handleHornSet(value: CharacteristicValue): void {
    const on = Boolean(value);
    if (!on && !this.hornDisplayState()) {
      return;
    }
    this.logOutcome(this.hornRunner.request(on), on ? "horn" : "stop horn");
  }

  private onHornSucceeded(on: boolean): void {
    this.hornActive = on;
    if (this.hornTimer) {
      clearTimeout(this.hornTimer);
      this.hornTimer = undefined;
    }
    if (on) {
      this.hornTimer = setTimeout(() => {
        this.hornActive = false;
        this.hornSwitch?.updateCharacteristic(
          this.platform.Characteristic.On,
          this.hornDisplayState(),
        );
      }, 30_000);
      this.hornTimer.unref?.();
    }
    this.platform.log.info(`[${this.vehicle.name}] Horn ${on ? "started" : "stopped"}.`);
    this.hornSwitch?.updateCharacteristic(this.platform.Characteristic.On, this.hornDisplayState());
  }

  private hornDisplayState(): boolean {
    return this.hornRunner.latest ?? this.hornActive;
  }

  public async refreshTelemetry(options: { wake?: boolean; force?: boolean } = {}): Promise<void> {
    const bridge = this.platform.bridge;
    if (!bridge) {
      return;
    }
    if (
      !options.wake &&
      !options.force &&
      (this.platform.commandQueue.busy || bridge.hasActiveCommand())
    ) {
      this.platform.log.debug(
        `[${this.vehicle.name}] Deferring background cache poll while a remote command is in flight.`,
      );
      return;
    }
    if (this.activeRefreshes > 0 && !options.wake) {
      this.platform.log.debug(
        `[${this.vehicle.name}] Telemetry refresh already in progress; skipping duplicate poll.`,
      );
      return;
    }

    this.activeRefreshes++;
    const seq = ++this.refreshSeq;
    const startLockVersion = this.lockStateVersion;
    try {
      const telemetry = await bridge.getTelemetry(this.vehicle.vin, options);
      if (!telemetry) {
        return;
      }
      if (seq < this.appliedRefreshSeq) {
        this.platform.log.debug(
          `[${this.vehicle.name}] Skipping stale telemetry response superseded by a newer refresh.`,
        );
        return;
      }
      this.appliedRefreshSeq = seq;
      const { Characteristic, Service } = this.platform;

      // 1. Update Door, Boot & Hood Contact Sensors (ignore UNKNOWN / NOT_EQUIPPED)
      if (this.platform.config.exposeDoorWindowSensors ?? true) {
        for (const def of DOOR_SENSOR_DEFS) {
          const svc = this.contactSensors.get(def.key);
          const doorStatus = telemetry.doors?.[def.key]?.toUpperCase();
          if (!svc || !doorStatus) {
            continue;
          }
          if (doorStatus === "OPEN") {
            svc.updateCharacteristic(
              Characteristic.ContactSensorState,
              Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
            );
          } else if (doorStatus === "CLOSED" || doorStatus === "CLOSE") {
            svc.updateCharacteristic(
              Characteristic.ContactSensorState,
              Characteristic.ContactSensorState.CONTACT_DETECTED,
            );
          }
        }

        // 2. Dynamically create/update Power Window & Sunroof Contact Sensors when reported
        for (const [winKey, label] of Object.entries(WINDOW_SENSOR_LABELS)) {
          const winStatus = telemetry.windows?.[winKey]?.toUpperCase();
          if (!winStatus) {
            continue;
          }
          let svc = this.contactSensors.get(winKey);
          if (!svc) {
            const subType = `sensor-${winKey}`;
            const sensorName = `${this.vehicle.name} ${label}`;
            svc = this.getOrAddService(Service.ContactSensor, sensorName, subType);
            this.contactSensors.set(winKey, svc);
          }
          const isClosed = winStatus === "CLOSE" || winStatus === "CLOSED";
          svc.updateCharacteristic(
            Characteristic.ContactSensorState,
            isClosed
              ? Characteristic.ContactSensorState.CONTACT_DETECTED
              : Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
          );
        }
      }

      // 3. Sync Lock Mechanism State if stateful lock is active, no command changed it in-flight, and vehicle reports LOCKED / UNLOCKED
      if (
        this.lockService &&
        !this.lockRunner.busy &&
        this.lockStateVersion === startLockVersion &&
        telemetry.locks
      ) {
        const lockValues = Object.values(telemetry.locks)
          .map((v) => v.toUpperCase())
          .filter((v) => v === "LOCKED" || v === "UNLOCKED");
        if (lockValues.length > 0) {
          const anyUnlocked = lockValues.includes("UNLOCKED");
          this.lockCurrentState = anyUnlocked
            ? Characteristic.LockCurrentState.UNSECURED
            : Characteristic.LockCurrentState.SECURED;
          this.lockTargetState = anyUnlocked
            ? Characteristic.LockTargetState.UNSECURED
            : Characteristic.LockTargetState.SECURED;
          this.lockService.updateCharacteristic(
            Characteristic.LockCurrentState,
            this.lockCurrentState,
          );
          this.lockService.updateCharacteristic(
            Characteristic.LockTargetState,
            this.lockTargetState,
          );
        }
      }

      // 4. Update Exterior Temperature Sensor if reported (strictly °C within HAP bounds [-270, 100])
      if (typeof telemetry.external_temp === "number" && Number.isFinite(telemetry.external_temp)) {
        const clampedTempC = Math.max(-270, Math.min(100, telemetry.external_temp));
        if (!this.tempSensorService) {
          const tempName = `${this.vehicle.name} Exterior Temp`;
          this.tempSensorService = this.getOrAddService(
            Service.TemperatureSensor,
            tempName,
            "ext-temp",
          );
        }
        this.tempSensorService.updateCharacteristic(
          Characteristic.CurrentTemperature,
          clampedTempC,
        );
      }

      // 5. Update EV Battery Service if vehicle is EV/PHEV
      if (
        this.evBatteryService &&
        typeof telemetry.ev_charge_percent === "number" &&
        Number.isFinite(telemetry.ev_charge_percent)
      ) {
        const level = Math.max(0, Math.min(100, Math.round(telemetry.ev_charge_percent)));
        this.evBatteryService.updateCharacteristic(Characteristic.BatteryLevel, level);
        this.evBatteryService.updateCharacteristic(
          Characteristic.StatusLowBattery,
          level < 20
            ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
            : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
        );
        const isCharging = String(telemetry.ev_charger_state || "").toUpperCase() === "CHARGING";
        this.evBatteryService.updateCharacteristic(
          Characteristic.ChargingState,
          isCharging
            ? Characteristic.ChargingState.CHARGING
            : Characteristic.ChargingState.NOT_CHARGING,
        );
      }

      if (this.consecutiveRefreshFailures >= 3) {
        this.platform.log.info(`[${this.vehicle.name}] MySubaru telemetry connection recovered.`);
      }
      this.consecutiveRefreshFailures = 0;

      this.platform.log.debug(
        `[${this.vehicle.name}] Telemetry refreshed (odometer=${telemetry.odometer ?? "N/A"}, state=${telemetry.vehicle_state ?? "N/A"})`,
      );
    } catch (error: unknown) {
      this.consecutiveRefreshFailures++;
      const conciseErr = formatLogError(error);
      if (options.wake || this.consecutiveRefreshFailures === 3) {
        this.platform.log.warn(
          `[${this.vehicle.name}] Could not refresh vehicle telemetry: ${conciseErr}`,
        );
      } else {
        this.platform.log.debug(
          `[${this.vehicle.name}] Transient telemetry refresh failure (${this.consecutiveRefreshFailures}): ${conciseErr}`,
        );
      }
    } finally {
      this.activeRefreshes = Math.max(0, this.activeRefreshes - 1);
    }
  }
}
