// SPDX-License-Identifier: Apache-2.0
/**
 * Managed MySubaru vehicle controller ported from G-Two/subarulink v0.7.22rc2
 * (`subarulink/controller.py`), scoped to the Homebridge-used surface.
 *
 * Original Python library: https://github.com/G-Two/subarulink
 */

import { toScalarString } from '../settings';
import * as api from './apiConst';
import {
  abortableSleep,
  asRecord,
  Connection,
  ConnectionOptions,
  isAbortError,
  isRecord,
  SubaruApiResponse,
  SubaruLogger,
} from './connection';
import * as sc from './const';
import {
  HttpUnauthorizedError,
  InvalidCredentials,
  InvalidPIN,
  PINLockoutProtect,
  RemoteServiceFailure,
  SubaruException,
  VehicleNotSupported,
} from './exceptions';
import { AsyncMutex } from './mutex';

export const SUBARULINK_PORT_VERSION = '0.7.22rc2';

export interface RawApiDataBucket {
  switchVehicle?: Record<string, unknown>;
  vehicleStatus?: SubaruApiResponse;
  condition?: SubaruApiResponse;
  climatePresetSettings?: SubaruApiResponse;
  remoteEngineStartSettings?: SubaruApiResponse;
}

export interface VehicleInfo {
  model_year: string;
  model_name: string;
  vehicle_name: string;
  vehicle_features: string[];
  subscription_features: string[];
  subscription_status: string;
  vehicle_status: Record<string, unknown>;
  climate: Record<string, unknown>[];
  last_fetch: Date;
  last_update: Date;
}

export interface ControllerOptions extends ConnectionOptions {
  country?: string;
  updateInterval?: number;
  fetchInterval?: number;
}

const MAX_REMOTE_COMMAND_RETRIES = 3;
const DEFAULT_WAIT_ATTEMPTS = 20;

/**
 * Parses Subaru API timestamp formats:
 * - "2020-04-25T23:35:55.000+0000"
 * - "2020-04-25T23:35:55+0000"
 * - "2020-04-25T23:35+0000"
 * - "2020-04-25T23:35:55Z"
 */
export function parseSubaruTimestamp(raw: unknown): Date | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  // Normalize "+0000" / "-0500" to "+00:00" / "-05:00" for V8 Date.parse
  let normalized = trimmed.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  // Insert ":00" seconds when format is "YYYY-MM-DDTHH:MM+HH:MM" or "YYYY-MM-DDTHH:MMZ"
  normalized = normalized.replace(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/,
    '$1:00$2',
  );

  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms);
}

function hasIntersection(a: readonly string[], b: readonly string[]): boolean {
  const setB = new Set(b);
  return a.some((item) => setB.has(item));
}

function isBadSensorValue(val: unknown): boolean {
  if (val === null || val === undefined) {
    return true;
  }
  if (typeof val === 'string') {
    return sc.BAD_SENSOR_VALUES.includes(val);
  }
  if (typeof val === 'number') {
    return sc.BAD_SENSOR_VALUES.includes(val) || sc.BAD_SENSOR_VALUES.includes(String(val));
  }
  if (typeof val === 'boolean') {
    return false;
  }
  // Non-scalar values (objects/arrays/symbols) are not valid sensor readings
  return true;
}

export class Controller {
  public readonly connection: Connection;
  public readonly version = SUBARULINK_PORT_VERSION;
  private readonly updateInterval: number;
  private readonly fetchInterval: number;
  private readonly vehicles = new Map<string, VehicleInfo>();
  private readonly controllerLock = new AsyncMutex();
  private readonly apiLock = new AsyncMutex();
  private readonly rawApiData = new Map<string, RawApiDataBucket>();
  private pin: string;
  private pinLockout = false;
  private readonly signal?: AbortSignal;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly logger?: SubaruLogger;

  constructor(
    username: string,
    password: string,
    deviceId: number,
    pin: string,
    deviceName: string,
    options?: ControllerOptions,
  ) {
    const country = options?.country ?? sc.COUNTRY_USA;
    this.connection = new Connection(username, password, deviceId, deviceName, country, options);
    this.updateInterval = options?.updateInterval ?? sc.POLL_INTERVAL;
    this.fetchInterval = options?.fetchInterval ?? sc.FETCH_INTERVAL;
    this.pin = pin;
    this.signal = options?.signal;
    this.sleepImpl = options?.sleepImpl ?? abortableSleep;
    this.logger = options?.logger;
  }

  public async connect(): Promise<boolean> {
    this.logger?.debug(`Connecting subarulink TS controller (port v${this.version})`);
    const vehicleList = await this.connection.connect();
    if (vehicleList.length > 0) {
      for (const vehicle of vehicleList) {
        this.parseVehicle(vehicle);
      }
      return true;
    }
    return false;
  }

  public get deviceRegistered(): boolean {
    return this.connection.deviceRegistered;
  }

  public get contactMethods(): Record<string, string> {
    return this.connection.authContactMethods;
  }

  public async requestAuthCode(contactMethod: string): Promise<boolean> {
    return this.connection.requestAuthCode(contactMethod);
  }

  public async submitAuthCode(code: string): Promise<boolean> {
    return this.connection.submitAuthCode(code);
  }

  public getSessionEpoch(): number {
    return this.connection.getSessionEpoch();
  }

  public resetSession(): void {
    this.connection.resetSession();
  }

  public async resetSessionIfEpoch(expectedEpoch?: number): Promise<void> {
    await this.apiLock.runExclusive(async () => {
      if (expectedEpoch === undefined || this.connection.getSessionEpoch() === expectedEpoch) {
        this.connection.resetSession();
      }
    });
  }

  public getVehicles(): string[] {
    return Array.from(this.vehicles.keys());
  }

  private getVehicle(vin: string): VehicleInfo {
    const upper = vin.toUpperCase();
    const vehicle = this.vehicles.get(upper);
    if (!vehicle) {
      throw new SubaruException(`Invalid VIN: ${vin}`);
    }
    return vehicle;
  }

  private effectiveApiGen(vin: string): string {
    const gen = this.getApiGen(vin);
    if (gen === api.API_FEATURE_G3_TELEMATICS || gen === api.API_FEATURE_G4_TELEMATICS) {
      return api.API_FEATURE_G2_TELEMATICS;
    }
    return gen;
  }

  public getModelYear(vin: string): string {
    return this.getVehicle(vin).model_year;
  }

  public getModelName(vin: string): string {
    return this.getVehicle(vin).model_name;
  }

  /** Returns whether the specified VIN is a PHEV (checks the PHEV feature flag; does not detect BEVs). */
  public getEvStatus(vin: string): boolean {
    return this.getVehicle(vin).vehicle_features.includes(api.API_FEATURE_PHEV);
  }

  public getRemoteStatus(vin: string): boolean {
    const vehicle = this.getVehicle(vin);
    return (
      hasIntersection(api.API_FEATURE_REMOTE_LIST, vehicle.subscription_features) &&
      this.getSubscriptionStatus(vin)
    );
  }

  public getResStatus(vin: string): boolean {
    const vehicle = this.getVehicle(vin);
    return (
      vehicle.vehicle_features.includes(api.API_FEATURE_REMOTE_START) && this.getRemoteStatus(vin)
    );
  }

  public static checkPowerWindows(
    features: readonly string[],
    conditionData: Record<string, unknown>,
  ): boolean {
    if (hasIntersection(api.API_FEATURE_WINDOWS_LIST, features)) {
      return true;
    }
    if (hasIntersection(api.API_FEATURE_MOONROOF_LIST, features)) {
      return true;
    }
    const rl = conditionData[api.API_WINDOW_REAR_LEFT_STATUS] ?? sc.WINDOW_UNKNOWN;
    const rr = conditionData[api.API_WINDOW_REAR_RIGHT_STATUS] ?? sc.WINDOW_UNKNOWN;
    return rl !== sc.WINDOW_UNKNOWN && rr !== sc.WINDOW_UNKNOWN;
  }

  public hasSunroof(vin: string): boolean {
    return hasIntersection(api.API_FEATURE_MOONROOF_LIST, this.getVehicle(vin).vehicle_features);
  }

  public hasTpms(vin: string): boolean {
    return this.getVehicle(vin).vehicle_features.includes(api.API_FEATURE_TPMS);
  }

  /** Returns whether the specified VIN has an active MySubaru Safety (Companion) service plan. */
  public getSafetyStatus(vin: string): boolean {
    const vehicle = this.getVehicle(vin);
    return (
      hasIntersection(api.API_FEATURE_INFO_LIST, vehicle.subscription_features) &&
      this.getSubscriptionStatus(vin)
    );
  }

  public getSubscriptionStatus(vin: string): boolean {
    return this.getVehicle(vin).subscription_status === api.API_FEATURE_ACTIVE;
  }

  public getApiGen(vin: string): string {
    return Controller.apiGenFromFeatures(this.getVehicle(vin).vehicle_features);
  }

  public static apiGenFromFeatures(features: readonly string[]): string {
    if (features.includes(api.API_FEATURE_G4_TELEMATICS)) {
      return api.API_FEATURE_G4_TELEMATICS;
    }
    if (features.includes(api.API_FEATURE_G3_TELEMATICS)) {
      return api.API_FEATURE_G3_TELEMATICS;
    }
    if (features.includes(api.API_FEATURE_G2_TELEMATICS)) {
      return api.API_FEATURE_G2_TELEMATICS;
    }
    if (features.includes(api.API_FEATURE_G1_TELEMATICS)) {
      return api.API_FEATURE_G1_TELEMATICS;
    }
    return 'unknown';
  }

  public vinToName(vin: string): string {
    return this.getVehicle(vin).vehicle_name;
  }

  public async getData(vin: string): Promise<VehicleInfo> {
    const upper = vin.toUpperCase();
    const vehicle = this.getVehicle(upper);
    if (Object.keys(vehicle.vehicle_status).length === 0) {
      await this.fetch(upper);
    }
    return this.getVehicle(upper);
  }

  public getRawData(vin: string): RawApiDataBucket {
    return this.rawApiData.get(vin.toUpperCase()) ?? {};
  }

  public async listClimatePresetNames(vin: string): Promise<string[]> {
    const upper = vin.toUpperCase();
    this.validateRemoteCapability(upper);
    const vehicle = this.getVehicle(upper);
    if (vehicle.climate.length === 0) {
      await this.fetchClimatePresets(upper);
    }
    return vehicle.climate
      .map((p) => (typeof p[sc.PRESET_NAME] === 'string' ? p[sc.PRESET_NAME] : ''))
      .filter(Boolean);
  }

  public async getClimatePresetByName(
    vin: string,
    presetName: string,
  ): Promise<Record<string, unknown> | null> {
    const upper = vin.toUpperCase();
    this.validateRemoteCapability(upper);
    const vehicle = this.getVehicle(upper);
    if (vehicle.climate.length === 0) {
      await this.fetchClimatePresets(upper);
    }
    for (const preset of vehicle.climate) {
      if (preset[sc.PRESET_NAME] === presetName) {
        return preset;
      }
    }
    return null;
  }

  public async fetch(vin: string, force = false): Promise<boolean> {
    const upper = vin.toUpperCase();
    return this.controllerLock.runExclusive(async () => {
      const vehicle = this.getVehicle(upper);
      const lastFetchSec = vehicle.last_fetch.getTime() / 1000;
      const nowSec = Date.now() / 1000;
      if (force || nowSec - lastFetchSec > this.fetchInterval) {
        const result = await this.fetchStatus(upper, force);
        if (result) {
          vehicle.last_fetch = new Date(nowSec * 1000);
        }
        return result;
      }
      return false;
    });
  }

  public async update(vin: string, force = false): Promise<boolean> {
    const upper = vin.toUpperCase();
    if (!this.getRemoteStatus(upper)) {
      throw new VehicleNotSupported('Active MySubaru Security Plus subscription required.');
    }
    return this.controllerLock.runExclusive(async () => {
      const vehicle = this.getVehicle(upper);
      const lastUpdateSec = vehicle.last_update.getTime() / 1000;
      const nowSec = Date.now() / 1000;
      if (force || nowSec - lastUpdateSec > this.updateInterval) {
        const result = await this.hardLocateUpdate(upper);
        vehicle.last_update = new Date(nowSec * 1000);
        return result;
      }
      return false;
    });
  }

  public async chargeStart(vin: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    if (this.getEvStatus(upper)) {
      const [success] = await this.remoteCommand(
        upper,
        api.API_EV_CHARGE_NOW,
        api.API_REMOTE_SVC_STATUS,
      );
      return success;
    }
    throw new VehicleNotSupported('PHEV charging not supported for this vehicle');
  }

  public async lock(vin: string): Promise<boolean> {
    const [success] = await this.actuate(vin.toUpperCase(), api.API_LOCK, {
      forceKeyInCar: false,
    });
    return success;
  }

  public async unlock(vin: string, door = sc.ALL_DOORS): Promise<boolean> {
    if (!sc.VALID_DOORS.has(door)) {
      throw new SubaruException(`Invalid door '${door}' specified for unlock command`);
    }
    const [success] = await this.actuate(vin.toUpperCase(), api.API_UNLOCK, {
      [sc.WHICH_DOOR]: door,
    });
    return success;
  }

  public async lights(vin: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    const pollUrl =
      this.effectiveApiGen(upper) === api.API_FEATURE_G1_TELEMATICS
        ? api.API_G1_HORN_LIGHTS_STATUS
        : api.API_REMOTE_SVC_STATUS;
    const [success] = await this.actuate(upper, api.API_LIGHTS, undefined, pollUrl);
    return success;
  }

  public async lightsStop(vin: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    const pollUrl =
      this.effectiveApiGen(upper) === api.API_FEATURE_G1_TELEMATICS
        ? api.API_G1_HORN_LIGHTS_STATUS
        : api.API_REMOTE_SVC_STATUS;
    const [success] = await this.actuate(upper, api.API_LIGHTS_STOP, undefined, pollUrl);
    return success;
  }

  public async horn(vin: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    const pollUrl =
      this.effectiveApiGen(upper) === api.API_FEATURE_G1_TELEMATICS
        ? api.API_G1_HORN_LIGHTS_STATUS
        : api.API_REMOTE_SVC_STATUS;
    const [success] = await this.actuate(upper, api.API_HORN_LIGHTS, undefined, pollUrl);
    return success;
  }

  public async hornStop(vin: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    const pollUrl =
      this.effectiveApiGen(upper) === api.API_FEATURE_G1_TELEMATICS
        ? api.API_G1_HORN_LIGHTS_STATUS
        : api.API_REMOTE_SVC_STATUS;
    const [success] = await this.actuate(upper, api.API_HORN_LIGHTS_STOP, undefined, pollUrl);
    return success;
  }

  public async remoteStop(vin: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    if (this.getResStatus(upper) || this.getEvStatus(upper)) {
      const [success] = await this.actuate(upper, api.API_G2_REMOTE_ENGINE_STOP);
      return success;
    }
    throw new VehicleNotSupported('Remote Start not supported for this vehicle');
  }

  public async remoteStart(vin: string, presetName: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    this.validateRemoteCapability(upper);
    const presetData = await this.getClimatePresetByName(upper, presetName);
    if (!presetData) {
      throw new SubaruException(`Climate preset '${presetName}' does not exist`);
    }

    let jsResp: SubaruApiResponse | null = null;
    let triesLeft = 2;
    while (triesLeft > 0) {
      let retryAfterReset = false;
      jsResp = await this.withVehicleContext(upper, async () => {
        try {
          return await this.post(api.API_G2_SAVE_RES_QUICK_START_SETTINGS, presetData);
        } catch (err) {
          if (err instanceof HttpUnauthorizedError) {
            // Session already cleared by Connection.post(); retry once.
            if (triesLeft > 1) {
              retryAfterReset = true;
              return null;
            }
            throw err;
          }
          if (this.isHttpStatusError(err, [403]) && triesLeft > 1) {
            this.connection.resetSession();
            retryAfterReset = true;
            return null;
          }
          throw err;
        }
      });
      if (retryAfterReset) {
        triesLeft--;
        continue;
      }
      if (jsResp?.success) {
        break;
      }
      if (this.isSessionRetryError(jsResp?.errorCode) && triesLeft > 1) {
        triesLeft--;
        continue;
      }
      break;
    }

    if (jsResp?.success) {
      const [success] = await this.actuate(upper, api.API_G2_REMOTE_ENGINE_START, presetData);
      return success;
    }
    throw new SubaruException(
      `Climate preset '${presetName}' failed (${toScalarString(jsResp?.errorCode) ?? 'unknown'})`,
    );
  }

  public invalidPinEntered(): boolean {
    return this.pinLockout;
  }

  public updateSavedPin(newPin: string): boolean {
    if (newPin !== this.pin) {
      this.pin = newPin;
      this.pinLockout = false;
      return true;
    }
    return false;
  }

  /**
   * Selects `vin` on the server and holds `apiLock` until `fn` completes.
   * Not reentrant: do not nest or call another method that acquires `apiLock` inside `fn`.
   */
  private async withVehicleContext<T>(vin: string, fn: () => Promise<T>): Promise<T> {
    return this.apiLock.runExclusive(async () => {
      await this.connection.validateSession(vin);
      return fn();
    });
  }

  private async get(
    url: string,
    params?: Record<string, string | number | boolean | null | undefined>,
  ): Promise<SubaruApiResponse> {
    const jsResp = await this.connection.get(url, params);
    this.checkErrorCode(jsResp);
    return jsResp;
  }

  private async post(url: string, jsonData?: unknown): Promise<SubaruApiResponse> {
    const jsResp = await this.connection.post(url, undefined, jsonData);
    this.checkErrorCode(jsResp);
    return jsResp;
  }

  private isSessionRetryError(errorCode: unknown): boolean {
    return errorCode === api.API_ERROR_SOA_403 || errorCode === api.API_ERROR_INVALID_TOKEN;
  }

  private isHttpStatusError(err: unknown, statuses: readonly number[]): boolean {
    if (!(err instanceof SubaruException)) {
      return false;
    }
    return statuses.some((s) => err.message.includes(`HTTP ${s}`));
  }

  private checkErrorCode(jsResp: SubaruApiResponse): void {
    const error = jsResp.errorCode;
    const errorStr = toScalarString(error) ?? 'unknown';
    if (error === api.API_ERROR_SOA_403 || error === api.API_ERROR_INVALID_TOKEN) {
      this.logger?.debug('SOA 403 / InvalidToken received - clearing session cookie');
      this.connection.resetSession();
    } else if (
      error === api.API_ERROR_INVALID_CREDENTIALS ||
      error === api.API_ERROR_G1_INVALID_PIN ||
      error === api.API_ERROR_G1_PIN_LOCKED
    ) {
      this.logger?.error('PIN is not valid for Subaru remote services');
      this.pinLockout = true;
      throw new InvalidPIN(`Invalid PIN! (${errorStr})`);
    } else if (
      error === api.API_ERROR_SERVICE_ALREADY_STARTED ||
      error === api.API_ERROR_G1_SERVICE_ALREADY_STARTED
    ) {
      // Handled by caller retry loop
    } else if (error === api.API_ERROR_DEVICE_NOT_AUTHENTICATED) {
      throw new InvalidCredentials(`2FA authentication required: ${errorStr}`);
    } else if (error) {
      this.logger?.error(`Unhandled Subaru API error code: ${errorStr}`);
      throw new SubaruException(`Unhandled API error: ${errorStr}`);
    }
  }

  private parseVehicle(vehicle: Record<string, unknown>): void {
    const vin = (toScalarString(vehicle.vin) ?? '').toUpperCase();
    if (!vin) {
      return;
    }
    const existingRaw = this.rawApiData.get(vin) ?? {};
    existingRaw.switchVehicle = vehicle;
    this.rawApiData.set(vin, existingRaw);

    const existing = this.vehicles.get(vin);
    this.vehicles.set(vin, {
      model_year: toScalarString(vehicle[api.API_VEHICLE_MODEL_YEAR]) ?? '',
      model_name: toScalarString(vehicle[api.API_VEHICLE_MODEL_NAME]) ?? '',
      vehicle_name: toScalarString(vehicle[api.API_VEHICLE_NAME]) ?? '',
      vehicle_features: Array.isArray(vehicle[api.API_VEHICLE_FEATURES])
        ? vehicle[api.API_VEHICLE_FEATURES].map((f) => toScalarString(f) ?? '').filter(Boolean)
        : [],
      subscription_features: Array.isArray(vehicle[api.API_VEHICLE_SUBSCRIPTION_FEATURES])
        ? vehicle[api.API_VEHICLE_SUBSCRIPTION_FEATURES]
            .map((f) => toScalarString(f) ?? '')
            .filter(Boolean)
        : [],
      subscription_status: toScalarString(vehicle[api.API_VEHICLE_SUBSCRIPTION_STATUS]) ?? '',
      vehicle_status: existing?.vehicle_status ?? {},
      climate: existing?.climate ?? [],
      last_fetch: existing?.last_fetch ?? new Date(Date.UTC(1980, 0, 2, 1, 0, 0)),
      last_update: existing?.last_update ?? new Date(Date.UTC(1980, 0, 2, 1, 0, 0)),
    });
  }

  private async remoteQuery(vin: string, cmd: string): Promise<SubaruApiResponse> {
    const upper = vin.toUpperCase();
    let triesLeft = 2;
    let jsResp: SubaruApiResponse | null = null;
    while (triesLeft > 0) {
      let retryAfterReset = false;
      jsResp = await this.withVehicleContext(upper, async () => {
        try {
          const apiGen = this.effectiveApiGen(upper);
          return await this.get(cmd.replace('api_gen', apiGen));
        } catch (err) {
          if (err instanceof HttpUnauthorizedError) {
            // Session already cleared by Connection.get(); validateSession() re-authenticates on retry.
            if (triesLeft > 1) {
              retryAfterReset = true;
              return null;
            }
            throw err;
          }
          if (this.isHttpStatusError(err, [403]) && triesLeft > 1) {
            this.connection.resetSession();
            retryAfterReset = true;
            return null;
          }
          throw err;
        }
      });
      if (retryAfterReset) {
        triesLeft--;
        continue;
      }
      if (jsResp?.success) {
        return jsResp;
      }
      if (this.isSessionRetryError(jsResp?.errorCode)) {
        triesLeft--;
      } else {
        triesLeft = 0;
      }
    }
    throw new SubaruException(
      `Remote query failed (${toScalarString(jsResp?.errorCode) ?? 'unknown'})`,
    );
  }

  private async remoteCommand(
    vin: string,
    cmd: string,
    pollUrl: string,
    data?: Record<string, unknown>,
  ): Promise<[boolean, SubaruApiResponse]> {
    const upper = vin.toUpperCase();
    let attempts = 0;
    while (attempts < MAX_REMOTE_COMMAND_RETRIES) {
      if (this.pinLockout) {
        throw new PINLockoutProtect(
          'Remote command with invalid PIN cancelled to prevent account lockout',
        );
      }
      attempts++;
      // Held through polling: the status endpoint may depend on the selected vehicle.
      const [tryAgain, success, jsResp] = await this.withVehicleContext(upper, () =>
        this.executeRemoteCommand(upper, cmd, data, pollUrl),
      );
      if (success) {
        return [true, jsResp];
      }
      if (!tryAgain) {
        break;
      }
    }
    throw new SubaruException('Unexpected error received from Subaru API during remote command');
  }

  /** Must be called while holding `apiLock` with `vin` selected via `withVehicleContext`. */
  private async executeRemoteCommand(
    vin: string,
    cmd: string,
    data: Record<string, unknown> | undefined,
    pollUrl: string,
  ): Promise<[boolean, boolean, SubaruApiResponse]> {
    const apiGen = this.effectiveApiGen(vin);
    const formData: Record<string, unknown> = {
      pin: this.pin,
      delay: 0,
      vin,
      ...data,
    };

    // Do not retry mutating remote commands on HTTP 401/403; Connection.post() clears the session on 401.
    const jsResp = await this.post(cmd.replace('api_gen', apiGen), formData);

    if (this.isSessionRetryError(jsResp.errorCode)) {
      return [true, false, jsResp];
    }
    if (
      jsResp.errorCode === api.API_ERROR_G1_SERVICE_ALREADY_STARTED ||
      jsResp.errorCode === api.API_ERROR_SERVICE_ALREADY_STARTED
    ) {
      await this.sleepImpl(10_000, this.signal);
      return [true, false, jsResp];
    }
    if (jsResp.success) {
      const respData = asRecord(jsResp.data);
      const reqId = toScalarString(respData[api.API_SERVICE_REQ_ID]) ?? '';
      const [success, pollResp] = await this.waitRequestStatus(vin, reqId, pollUrl);
      return [false, success, pollResp];
    }
    return [false, false, jsResp];
  }

  private async actuate(
    vin: string,
    cmd: string,
    data?: Record<string, unknown>,
    pollUrl = api.API_REMOTE_SVC_STATUS,
  ): Promise<[boolean, SubaruApiResponse]> {
    const formData: Record<string, unknown> = {
      delay: 0,
      vin,
      ...data,
    };
    if (!this.getRemoteStatus(vin)) {
      throw new VehicleNotSupported('Active MySubaru Security Plus subscription required.');
    }
    return this.remoteCommand(vin, cmd, pollUrl, formData);
  }

  private async getVehicleStatus(vin: string): Promise<SubaruApiResponse> {
    let triesLeft = 2;
    let jsResp: SubaruApiResponse | null = null;
    while (triesLeft > 0) {
      let retryAfterReset = false;
      jsResp = await this.withVehicleContext(vin, async () => {
        try {
          return await this.get(api.API_VEHICLE_STATUS);
        } catch (err) {
          if (err instanceof HttpUnauthorizedError) {
            // Session already cleared by Connection.get(); validateSession() re-authenticates on retry.
            if (triesLeft > 1) {
              retryAfterReset = true;
              return null;
            }
            throw err;
          }
          if (this.isHttpStatusError(err, [403]) && triesLeft > 1) {
            this.connection.resetSession();
            retryAfterReset = true;
            return null;
          }
          throw err;
        }
      });
      if (retryAfterReset) {
        triesLeft--;
        continue;
      }
      if (jsResp?.success) {
        return jsResp;
      }
      if (this.isSessionRetryError(jsResp?.errorCode) && triesLeft > 1) {
        triesLeft--;
        continue;
      }
      break;
    }
    return jsResp ?? {};
  }

  /**
   * Fetches cached cloud status (`vehicleStatus.json` + `condition/execute.json` for remote g2+).
   * Intentionally skips unused soft-poll `locate` and `vehicleHealth` calls and caches climate
   * presets unless empty or `refreshPresets` is true, cutting background polling from 6 calls to 2.
   */
  private async fetchStatus(vin: string, refreshPresets: boolean): Promise<boolean> {
    const vehicle = this.getVehicle(vin);
    const rawBucket = this.rawApiData.get(vin) ?? {};
    this.rawApiData.set(vin, rawBucket);

    const vsResp = await this.getVehicleStatus(vin);
    rawBucket.vehicleStatus = vsResp;
    if (!vsResp.success || !vsResp.data || typeof vsResp.data !== 'object') {
      return false;
    }
    const status = this.parseVehicleStatus(vsResp, vin);
    Object.assign(vehicle.vehicle_status, status);

    if (this.getRemoteStatus(vin) && this.effectiveApiGen(vin) === api.API_FEATURE_G2_TELEMATICS) {
      try {
        const condResp = await this.remoteQuery(vin, api.API_CONDITION);
        rawBucket.condition = condResp;
        if (condResp.success && condResp.data && typeof condResp.data === 'object') {
          const condStatus = this.parseCondition(condResp, vin);
          Object.assign(vehicle.vehicle_status, condStatus);
        }
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        if (err instanceof SubaruException && err.message.includes('HTTP 500')) {
          this.logger?.warn('HTTP 500 received when fetching vehicle condition from Subaru');
          return false;
        }
        throw err;
      }
    }

    if (
      (this.getResStatus(vin) || this.getEvStatus(vin)) &&
      (vehicle.climate.length === 0 || refreshPresets)
    ) {
      await this.fetchClimatePresets(vin);
    }

    return true;
  }

  private async hardLocateUpdate(vin: string): Promise<boolean> {
    const isG2 = this.effectiveApiGen(vin) === api.API_FEATURE_G2_TELEMATICS;
    const url = isG2 ? api.API_G2_LOCATE_UPDATE : api.API_G1_LOCATE_UPDATE;
    const pollUrl = isG2 ? api.API_G2_LOCATE_STATUS : api.API_G1_LOCATE_STATUS;
    const [, jsResp] = await this.remoteCommand(vin, url, pollUrl);
    if (jsResp.success) {
      const respData = asRecord(jsResp.data);
      if (respData.result) {
        this.parseLocation(vin, asRecord(respData.result));
        return true;
      }
    }
    return false;
  }

  private parseLocation(vin: string, result: Record<string, unknown>): void {
    const status = this.getVehicle(vin).vehicle_status;
    if (
      result[api.API_LONGITUDE] === sc.BAD_LONGITUDE &&
      result[api.API_LATITUDE] === sc.BAD_LATITUDE
    ) {
      status[sc.LOCATION_VALID] = false;
    } else {
      status[sc.LONGITUDE] = result[api.API_LONGITUDE];
      status[sc.LATITUDE] = result[api.API_LATITUDE];
      status[sc.LOCATION_VALID] = true;
    }
  }

  /** Must be called while holding `apiLock` with `vin` selected via `withVehicleContext`. */
  private async waitRequestStatus(
    vin: string,
    reqId: string,
    pollUrl: string,
    attempts = DEFAULT_WAIT_ATTEMPTS,
  ): Promise<[boolean, SubaruApiResponse]> {
    const params = { [api.API_SERVICE_REQ_ID]: reqId };
    let attemptsLeft = attempts;
    let pollIntervalMs = 2_000;
    let needsValidate = false;
    const apiGen = this.effectiveApiGen(vin);

    while (attemptsLeft > 0) {
      let resetAndRetry = false;
      let jsResp: SubaruApiResponse | null = null;
      try {
        if (needsValidate || this.connection.getSessionAge() > api.API_MAX_SESSION_AGE_MINS) {
          await this.connection.validateSession(vin);
          needsValidate = false;
        }
        try {
          jsResp = await this.get(pollUrl.replace('api_gen', apiGen), params);
        } catch (err) {
          if (err instanceof HttpUnauthorizedError) {
            // Session already cleared by Connection.get(); re-validate on next poll attempt.
            needsValidate = true;
            resetAndRetry = true;
            jsResp = null;
          } else if (this.isHttpStatusError(err, [403])) {
            this.connection.resetSession();
            needsValidate = true;
            resetAndRetry = true;
            jsResp = null;
          } else {
            throw err;
          }
        }
      } catch (err) {
        if (isAbortError(err)) {
          throw err;
        }
        if (this.isHttpStatusError(err, [500, 502, 503, 504]) && attemptsLeft > 1) {
          attemptsLeft--;
          await this.sleepImpl(pollIntervalMs, this.signal);
          pollIntervalMs = Math.min(pollIntervalMs * 1.5, 15_000);
          continue;
        }
        throw err;
      }

      if (resetAndRetry || !jsResp) {
        attemptsLeft--;
        await this.sleepImpl(pollIntervalMs, this.signal);
        pollIntervalMs = Math.min(pollIntervalMs * 1.5, 15_000);
        continue;
      }

      if (jsResp.errorCode) {
        const error = toScalarString(jsResp.errorCode) || 'unknown';
        if (this.isSessionRetryError(error)) {
          needsValidate = true;
          attemptsLeft--;
          await this.sleepImpl(pollIntervalMs, this.signal);
          continue;
        }
        throw new RemoteServiceFailure(`Remote service request failed: ${error}`);
      }

      if (isRecord(jsResp.data)) {
        const data = jsResp.data;
        const state = data.remoteServiceState;
        if (state === api.API_SERVICE_STATE_FINISHED) {
          if (data.success) {
            return [true, jsResp];
          }
          const rawCode = data.errorCode || jsResp.errorCode;
          let reason = (rawCode ? toScalarString(rawCode) : null) || 'unknown';
          const errDesc = data.errorDescription ? toScalarString(data.errorDescription) : null;
          if (errDesc) {
            reason = `${reason}: ${errDesc}`;
          }
          throw new RemoteServiceFailure(`Remote service request completed but failed: ${reason}`);
        }
        if (state === api.API_SERVICE_STATE_SCHEDULED) {
          attemptsLeft--;
          await this.sleepImpl(15_000, this.signal);
          continue;
        }
        if (state === api.API_SERVICE_STATE_STARTED) {
          attemptsLeft--;
          await this.sleepImpl(pollIntervalMs, this.signal);
          pollIntervalMs = Math.min(pollIntervalMs * 1.5, 15_000);
          continue;
        }
        attemptsLeft--;
        await this.sleepImpl(pollIntervalMs, this.signal);
      } else {
        attemptsLeft--;
        await this.sleepImpl(pollIntervalMs, this.signal);
      }
    }

    throw new RemoteServiceFailure(
      `Remote service request completion message never received: ${reqId}`,
    );
  }

  private async fetchClimatePresets(vin: string): Promise<boolean> {
    const upper = vin.toUpperCase();
    if (!this.getResStatus(upper) && !this.getEvStatus(upper)) {
      throw new VehicleNotSupported('Active MySubaru Security Plus subscription required.');
    }

    const rawBucket = this.rawApiData.get(upper) ?? {};
    this.rawApiData.set(upper, rawBucket);

    let subaruResp: SubaruApiResponse | null = null;
    let userResp: SubaruApiResponse | null = null;
    let triesLeft = 2;

    while (triesLeft > 0) {
      let retryAfterReset = false;
      const [sResp, uResp] = await this.withVehicleContext(upper, async () => {
        try {
          const s = await this.get(api.API_G2_FETCH_RES_SUBARU_PRESETS);
          if (!s.success) {
            return [s, { success: false }] as const;
          }
          const u = await this.get(api.API_G2_FETCH_RES_USER_PRESETS);
          return [s, u] as const;
        } catch (err) {
          if (err instanceof HttpUnauthorizedError) {
            // Session already cleared by Connection.get(); validateSession() re-authenticates on retry.
            if (triesLeft > 1) {
              retryAfterReset = true;
              return [null, null] as const;
            }
            throw err;
          }
          if (this.isHttpStatusError(err, [403]) && triesLeft > 1) {
            this.connection.resetSession();
            retryAfterReset = true;
            return [null, null] as const;
          }
          throw err;
        }
      });
      if (retryAfterReset) {
        triesLeft--;
        continue;
      }
      subaruResp = sResp;
      userResp = uResp;

      if (subaruResp?.success && userResp?.success) {
        break;
      }
      const errCode = !subaruResp?.success ? subaruResp?.errorCode : userResp?.errorCode;
      if (this.isSessionRetryError(errCode) && triesLeft > 1) {
        triesLeft--;
        continue;
      }
      break;
    }

    if (!subaruResp?.success || !userResp?.success) {
      return false;
    }

    const presets: Record<string, unknown>[] = [];
    rawBucket.climatePresetSettings = subaruResp;
    const rawBuiltIn = Array.isArray(subaruResp.data) ? subaruResp.data : [];
    const isEv = this.getEvStatus(upper);
    for (const item of rawBuiltIn) {
      let parsed: Record<string, unknown> | null = null;
      if (typeof item === 'string') {
        try {
          const decoded: unknown = JSON.parse(item);
          if (isRecord(decoded)) {
            parsed = decoded;
          }
        } catch {
          continue;
        }
      } else if (isRecord(item)) {
        parsed = item;
      }
      if (!parsed) {
        continue;
      }
      if (isEv && parsed.vehicleType === 'phev') {
        presets.push(parsed);
      } else if (!isEv && parsed.vehicleType === 'gas') {
        presets.push(parsed);
      }
    }

    rawBucket.remoteEngineStartSettings = userResp;
    const userData = userResp.data;
    if (typeof userData === 'string' && userData.trim()) {
      try {
        const parsedUser: unknown = JSON.parse(userData);
        if (Array.isArray(parsedUser)) {
          for (const entry of parsedUser) {
            if (isRecord(entry)) {
              presets.push(entry);
            }
          }
        }
      } catch {
        // Ignore malformed user presets string
      }
    } else if (Array.isArray(userData)) {
      for (const entry of userData) {
        if (isRecord(entry)) {
          presets.push(entry);
        }
      }
    }

    this.getVehicle(upper).climate = presets.map((p) => this.sanitizeSeatSettings(upper, p));
    return true;
  }

  private sanitizeSeatSettings(
    vin: string,
    preset: Record<string, unknown>,
  ): Record<string, unknown> {
    const features = this.getVehicle(vin).vehicle_features;
    const hasHeated = features.includes(api.API_FEATURE_REMOTE_HEATED_SEAT_FRONT);
    const hasVentilated = features.includes(api.API_FEATURE_REMOTE_VENTILATED_SEAT_FRONT);
    const result: Record<string, unknown> = { ...preset };
    if (hasHeated && hasVentilated) {
      return result;
    }
    for (const field of [sc.HEAT_SEAT_LEFT, sc.HEAT_SEAT_RIGHT]) {
      const val = (toScalarString(result[field]) ?? sc.HEAT_SEAT_OFF).toUpperCase();
      if (val.includes('_HEAT') && !hasHeated) {
        result[field] = sc.HEAT_SEAT_OFF;
      } else if (val.includes('_COOL') && !hasVentilated) {
        result[field] = sc.HEAT_SEAT_OFF;
      }
    }
    return result;
  }

  private validateRemoteCapability(vin: string): void {
    if (!this.getResStatus(vin) && !this.getEvStatus(vin)) {
      throw new VehicleNotSupported(
        'Active MySubaru Security Plus subscription and remote start capable vehicle required.',
      );
    }
  }

  private parseVehicleStatus(jsResp: SubaruApiResponse, vin: string): Record<string, unknown> {
    const data = asRecord(jsResp.data);
    const oldStatus = this.getVehicle(vin).vehicle_status;
    const status: Record<string, unknown> = {};

    const rawOdo = data[api.API_ODOMETER];
    const odoNum =
      typeof rawOdo === 'boolean' || (typeof rawOdo === 'string' && rawOdo.trim() === '')
        ? Number.NaN
        : Number(rawOdo);
    if (rawOdo !== null && rawOdo !== undefined && Number.isFinite(odoNum)) {
      status[sc.ODOMETER] = Math.trunc(odoNum);
    } else {
      status[sc.ODOMETER] = sc.BAD_ODOMETER;
    }

    const parsedTs = parseSubaruTimestamp(data[api.API_TIMESTAMP]);
    if (parsedTs) {
      status[sc.TIMESTAMP] = parsedTs;
    }

    const avgFuel = data[api.API_AVG_FUEL_CONSUMPTION];
    status[sc.AVG_FUEL_CONSUMPTION] = isBadSensorValue(avgFuel)
      ? (oldStatus[sc.AVG_FUEL_CONSUMPTION] ?? null)
      : avgFuel;

    const dte = data[api.API_DIST_TO_EMPTY];
    status[sc.DIST_TO_EMPTY] = isBadSensorValue(dte) ? (oldStatus[sc.DIST_TO_EMPTY] ?? null) : dte;

    const rawVehicleState = data[api.API_VEHICLE_STATE];
    const normalizedVehicleState =
      rawVehicleState === sc.IGNITION_ON_LEGACY ? sc.IGNITION_ON : rawVehicleState;
    status[sc.VEHICLE_STATE] = normalizedVehicleState || oldStatus[sc.VEHICLE_STATE] || null;

    // Only some (probably G3) vehicles properly report fuel remaining; 0 is a valid value
    if (
      data[api.API_REMAINING_FUEL_PERCENT] !== null &&
      data[api.API_REMAINING_FUEL_PERCENT] !== undefined
    ) {
      status[sc.REMAINING_FUEL_PERCENT] = data[api.API_REMAINING_FUEL_PERCENT];
    }

    if (this.hasTpms(vin)) {
      const round1 = (rawVal: unknown, prev: unknown): number | null => {
        if (
          !isBadSensorValue(rawVal) &&
          typeof rawVal !== 'boolean' &&
          !(typeof rawVal === 'string' && rawVal.trim() === '')
        ) {
          const n = Number(rawVal);
          if (Number.isFinite(n)) {
            return Math.round(n * 10) / 10;
          }
        }
        return typeof prev === 'number' && Number.isFinite(prev) ? prev : null;
      };
      status[sc.TIRE_PRESSURE_FL] = round1(
        data[api.API_TIRE_PRESSURE_FL],
        oldStatus[sc.TIRE_PRESSURE_FL],
      );
      status[sc.TIRE_PRESSURE_FR] = round1(
        data[api.API_TIRE_PRESSURE_FR],
        oldStatus[sc.TIRE_PRESSURE_FR],
      );
      status[sc.TIRE_PRESSURE_RL] = round1(
        data[api.API_TIRE_PRESSURE_RL],
        oldStatus[sc.TIRE_PRESSURE_RL],
      );
      status[sc.TIRE_PRESSURE_RR] = round1(
        data[api.API_TIRE_PRESSURE_RR],
        oldStatus[sc.TIRE_PRESSURE_RR],
      );
    }

    status[sc.LOCATION_VALID] = false;
    const lon = data[api.API_LONGITUDE];
    const lat = data[api.API_LATITUDE];
    if (
      lon !== sc.BAD_LONGITUDE &&
      lon !== null &&
      lon !== undefined &&
      lat !== sc.BAD_LATITUDE &&
      lat !== null &&
      lat !== undefined
    ) {
      status[sc.LONGITUDE] = lon;
      status[sc.LATITUDE] = lat;
      status[sc.LOCATION_VALID] = true;
    }

    return status;
  }

  private parseCondition(jsResp: SubaruApiResponse, vin: string): Record<string, unknown> {
    const data = asRecord(asRecord(jsResp.data).result);
    const features = this.getVehicle(vin).vehicle_features;

    const keepData: Record<string, unknown> = {
      [sc.DOOR_BOOT_POSITION]: data[api.API_DOOR_BOOT_POSITION],
      [sc.DOOR_ENGINE_HOOD_POSITION]: data[api.API_DOOR_ENGINE_HOOD_POSITION],
      [sc.DOOR_FRONT_LEFT_POSITION]: data[api.API_DOOR_FRONT_LEFT_POSITION],
      [sc.DOOR_FRONT_RIGHT_POSITION]: data[api.API_DOOR_FRONT_RIGHT_POSITION],
      [sc.DOOR_REAR_LEFT_POSITION]: data[api.API_DOOR_REAR_LEFT_POSITION],
      [sc.DOOR_REAR_RIGHT_POSITION]: data[api.API_DOOR_REAR_RIGHT_POSITION],
      [sc.LAST_UPDATED_DATE]: data[api.API_LAST_UPDATED_DATE],
    };

    const parsedTs = parseSubaruTimestamp(data[api.API_LAST_UPDATED_DATE]);
    if (parsedTs) {
      keepData[sc.TIMESTAMP] = parsedTs;
    }

    if (Controller.checkPowerWindows(features, data)) {
      keepData[sc.WINDOW_FRONT_LEFT_STATUS] = data[api.API_WINDOW_FRONT_LEFT_STATUS];
      keepData[sc.WINDOW_FRONT_RIGHT_STATUS] = data[api.API_WINDOW_FRONT_RIGHT_STATUS];
      keepData[sc.WINDOW_REAR_LEFT_STATUS] = data[api.API_WINDOW_REAR_LEFT_STATUS];
      keepData[sc.WINDOW_REAR_RIGHT_STATUS] = data[api.API_WINDOW_REAR_RIGHT_STATUS];
    }

    if (this.hasSunroof(vin)) {
      keepData[sc.WINDOW_SUNROOF_STATUS] = data[api.API_WINDOW_SUNROOF_STATUS];
    }

    keepData[sc.LOCK_FRONT_LEFT_STATUS] = data[api.API_LOCK_FRONT_LEFT_STATUS];
    keepData[sc.LOCK_FRONT_RIGHT_STATUS] = data[api.API_LOCK_FRONT_RIGHT_STATUS];
    keepData[sc.LOCK_REAR_LEFT_STATUS] = data[api.API_LOCK_REAR_LEFT_STATUS];
    keepData[sc.LOCK_REAR_RIGHT_STATUS] = data[api.API_LOCK_REAR_RIGHT_STATUS];
    keepData[sc.LOCK_BOOT_STATUS] = data[api.API_LOCK_BOOT_STATUS];

    if (this.getEvStatus(vin)) {
      const evDte = Number(data[api.API_EV_DISTANCE_TO_EMPTY] ?? 0);
      keepData[sc.EV_DISTANCE_TO_EMPTY] = Number.isFinite(evDte) ? Math.trunc(evDte) : 0;
      const evSoc = Number(data[api.API_EV_STATE_OF_CHARGE_PERCENT] ?? 0);
      keepData[sc.EV_STATE_OF_CHARGE_PERCENT] = Number.isFinite(evSoc) ? evSoc : 0;
      keepData[sc.EV_IS_PLUGGED_IN] = data[api.API_EV_IS_PLUGGED_IN];
      keepData[sc.EV_CHARGER_STATE_TYPE] = data[api.API_EV_CHARGER_STATE_TYPE];

      const rawTimeToFull = data[api.API_EV_TIME_TO_FULLY_CHARGED];
      if (
        data[api.API_EV_CHARGER_STATE_TYPE] === sc.CHARGING &&
        parsedTs &&
        !isBadSensorValue(rawTimeToFull) &&
        Number.isFinite(Number(rawTimeToFull))
      ) {
        const eta = new Date(parsedTs.getTime() + Math.trunc(Number(rawTimeToFull)) * 60_000);
        keepData[sc.EV_TIME_TO_FULLY_CHARGED_UTC] = eta;
        keepData[sc.EV_TIME_TO_FULLY_CHARGED] = eta;
      } else {
        keepData[sc.EV_TIME_TO_FULLY_CHARGED_UTC] = null;
        keepData[sc.EV_TIME_TO_FULLY_CHARGED] = null;
      }
    }

    return keepData;
  }
}
