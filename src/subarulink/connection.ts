// SPDX-License-Identifier: Apache-2.0
/**
 * Managed HTTPS session for the MySubaru Connected Services mobile app API,
 * ported from G-Two/subarulink v0.7.22rc2 (`subarulink/connection.py`).
 *
 * Original Python library: https://github.com/G-Two/subarulink
 */

import {
  API_2FA_AUTH_VERIFY,
  API_2FA_CONTACT,
  API_2FA_SEND_VERIFICATION,
  API_ERROR_ACCOUNT_LOCKED,
  API_ERROR_INVALID_ACCOUNT,
  API_ERROR_INVALID_CREDENTIALS,
  API_ERROR_PASSWORD_WARNING,
  API_ERROR_TOO_MANY_ATTEMPTS,
  API_ERROR_VEHICLE_SETUP,
  API_LOGIN,
  API_MAX_SESSION_AGE_MINS,
  API_MOBILE_APP,
  API_SELECT_VEHICLE,
  API_SERVER,
  API_VALIDATE_SESSION,
  API_VERSION,
} from './apiConst';
import { stripHtmlMarkup, toScalarString } from '../settings';
import { CookieJar, isRecord } from './cookieJar';
import {
  HttpUnauthorizedError,
  IncompleteCredentials,
  InvalidCredentials,
  SubaruException,
  TwoFactorAcceptedPendingPropagation,
} from './exceptions';
import { AsyncMutex } from './mutex';

export { isRecord };

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SubaruLogger {
  debug(message: string, ...parameters: unknown[]): void;
  info(message: string, ...parameters: unknown[]): void;
  warn(message: string, ...parameters: unknown[]): void;
  error(message: string, ...parameters: unknown[]): void;
}

export interface SubaruApiResponse extends Record<string, unknown> {
  success?: unknown;
  errorCode?: unknown;
  data?: unknown;
  serviceType?: unknown;
}

/** Narrows an unknown JSON value to a plain object record, returning `{}` otherwise. */
export function asRecord(val: unknown): Record<string, unknown> {
  return isRecord(val) ? val : {};
}

export interface ConnectionOptions {
  cookieJar?: CookieJar;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  logger?: SubaruLogger;
}

const API_VERSION_RETRY_LIMIT = 5;
const MAX_REDIRECT_HOPS = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REGISTRATION_POLL_ATTEMPTS = 10;
const REGISTRATION_POLL_DELAY_MS = 3_000;

const MOBILE_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 10; Android SDK built for x86 Build/QSR1.191030.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/74.0.3729.185 Mobile Safari/537.36';

export function isAbortError(err: unknown): boolean {
  if (!isRecord(err) && !(err instanceof Error)) {
    return false;
  }
  const name = 'name' in err && typeof err.name === 'string' ? err.name : undefined;
  const code = 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  return name === 'AbortError' || code === 'ABORT_ERR';
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && isAbortError(reason)) {
    return reason;
  }
  const err = new Error('Operation aborted');
  err.name = 'AbortError';
  return err;
}

function extractSetCookieHeaders(headers: Headers): string[] {
  const hdrs = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof hdrs.getSetCookie === 'function') {
    return hdrs.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function sanitizeResponseText(rawText: string): string {
  if (/<[a-z!/][^>]*>/i.test(rawText) || /<!DOCTYPE/i.test(rawText)) {
    const h1Match = rawText.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const titleMatch = rawText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const summary = stripHtmlMarkup(h1Match?.[1] || titleMatch?.[1] || rawText)
      .replace(/\s+/g, ' ')
      .trim();
    const result = summary || 'HTML error response';
    return result.length > 160 ? `${result.slice(0, 157)}...` : result;
  }
  const collapsed = rawText.replace(/\s+/g, ' ').trim();
  return collapsed.length > 160 ? `${collapsed.slice(0, 157)}...` : collapsed;
}

function appendQueryParams(
  url: URL,
  params?: Record<string, string | number | boolean | null | undefined>,
): void {
  if (!params) {
    return;
  }
  for (const [key, val] of Object.entries(params)) {
    if (val === undefined || val === null) {
      continue;
    }
    url.searchParams.append(key, String(val));
  }
}

function buildUrlEncodedForm(
  data: Record<string, string | number | boolean | null | undefined>,
): string {
  const sp = new URLSearchParams();
  for (const [key, val] of Object.entries(data)) {
    // Matches aiohttp.FormData encoding where None is serialized as "None"
    sp.append(key, val === null || val === undefined ? 'None' : String(val));
  }
  return sp.toString();
}

export class Connection {
  private readonly username: string;
  private readonly password: string;
  private readonly deviceId: number;
  private readonly deviceName: string;
  private readonly country: 'USA' | 'CAN';
  private apiVersion = API_VERSION;
  private apiVersionRetries = 0;
  private readonly lock = new AsyncMutex();
  private vehicles: Record<string, unknown>[] = [];
  private readonly baseHeaders: Record<string, string>;
  public readonly cookieJar: CookieJar;
  private readonly fetchImpl: FetchLike;
  private readonly signal?: AbortSignal;
  private readonly timeoutMs: number;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly logger?: SubaruLogger;

  private authenticated = false;
  private registered = false;
  private authLockout = false;
  private sessionEpoch = 0;
  private currentVin = '';
  private listOfVins: string[] = [];
  private sessionLoginTimeSec = 0;
  private authContactOptions: Record<string, string> = {};

  constructor(
    username: string,
    password: string,
    deviceId: number,
    deviceName: string,
    country: string,
    options?: ConnectionOptions,
  ) {
    this.username = username;
    this.password = password;
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.country = (country || 'USA').toUpperCase() === 'CAN' ? 'CAN' : 'USA';
    this.cookieJar = options?.cookieJar ?? new CookieJar();
    this.fetchImpl = options?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.signal = options?.signal;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.sleepImpl = options?.sleepImpl ?? abortableSleep;
    this.logger = options?.logger;

    this.baseHeaders = {
      'User-Agent': MOBILE_USER_AGENT,
      Origin: 'file://',
      'X-Requested-With': API_MOBILE_APP[this.country],
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate',
      Accept: '*/*',
    };
  }

  public get serverHost(): string {
    return API_SERVER[this.country];
  }

  public get currentApiVersion(): string {
    return this.apiVersion;
  }

  public get deviceRegistered(): boolean {
    return this.registered;
  }

  public get authContactMethods(): Record<string, string> {
    return this.authContactOptions;
  }

  public async connect(): Promise<Record<string, unknown>[]> {
    this.vehicles = [];
    await this.authenticate();
    await this.getVehicleData();
    if (!this.deviceRegistered) {
      await this.getContactMethods();
    }
    return this.vehicles;
  }

  /**
   * Requests a 2FA verification code. Sends parameters in URL query string on POST
   * (empty body) and bypasses the `authenticated` guard, matching subarulink/connection.py.
   */
  public async requestAuthCode(contactMethod: string): Promise<boolean> {
    if (!(contactMethod in this.authContactOptions)) {
      this.logger?.error('Invalid 2FA contact method requested');
      return false;
    }
    this.logger?.debug('Requesting MySubaru 2FA code');
    const jsResp = await this.open(API_2FA_SEND_VERIFICATION, {
      method: 'POST',
      params: {
        contactMethod,
        languagePreference: 'EN',
      },
    });
    if (jsResp && Object.keys(jsResp).length > 0) {
      if (jsResp.success === false) {
        return false;
      }
      return true;
    }
    return false;
  }

  /**
   * Submits a 6-digit 2FA verification code. Sends parameters in URL query string on POST
   * (empty body) and bypasses the `authenticated` guard so pre-connect persisted-session
   * verification works before `connect()` runs.
   */
  public async submitAuthCode(code: string, makePermanent = true): Promise<boolean> {
    if (!/^[0-9]{6}$/.test(code)) {
      this.logger?.error('2FA code must be 6 digits');
      return false;
    }
    this.logger?.debug('Validating MySubaru 2FA response');
    const params: Record<string, string | number> = {
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      verificationCode: code,
    };
    if (makePermanent) {
      params.rememberDevice = 'on';
    }

    const jsResp = await this.open(API_2FA_AUTH_VERIFY, {
      method: 'POST',
      params,
    });
    if (jsResp && jsResp.success) {
      this.logger?.debug('MySubaru device authorized; polling for registration propagation');
      let attempts = 0;
      while (!this.registered) {
        if (attempts >= MAX_REGISTRATION_POLL_ATTEMPTS) {
          throw new TwoFactorAcceptedPendingPropagation(
            'MySubaru accepted the 2FA code, but device registration did not propagate within 30s; restart Homebridge to retry.',
          );
        }
        attempts++;
        await this.sleepImpl(REGISTRATION_POLL_DELAY_MS, this.signal);
        await this.authenticate();
        this.currentVin = '';
      }
      return true;
    }
    return false;
  }

  public async validateSession(vin: string): Promise<boolean> {
    if (this.getSessionAge() > API_MAX_SESSION_AGE_MINS) {
      this.logger?.debug(
        `Session age exceeded ${API_MAX_SESSION_AGE_MINS} minutes, forcing re-authentication`,
      );
      this.resetSession();
    }
    let result = false;
    if (this.cookieJar.size > 0 && this.authenticated) {
      try {
        const jsResp = await this.open(API_VALIDATE_SESSION, { method: 'GET' });
        if (jsResp.success) {
          if (vin !== this.currentVin) {
            this.logger?.debug('Switching Subaru API vehicle context');
            if (await this.selectVehicle(vin)) {
              result = true;
            }
          } else {
            result = true;
          }
        }
      } catch (err) {
        if (err instanceof HttpUnauthorizedError) {
          this.logger?.info('HTTP 401 received validating session, re-authenticating');
          this.resetSession();
        } else if (err instanceof SubaruException && err.message.includes('HTTP 403')) {
          this.resetSession();
        } else {
          throw err;
        }
      }
    }

    if (!result) {
      await this.authenticate(vin);
      if (await this.selectVehicle(vin)) {
        result = true;
      }
    }
    if (!result) {
      throw new SubaruException('Failed to establish validated MySubaru vehicle session');
    }
    return result;
  }

  public getSessionAge(): number {
    if (this.sessionLoginTimeSec <= 0) {
      return 0;
    }
    return Math.floor((Date.now() / 1000 - this.sessionLoginTimeSec) / 60);
  }

  public getSessionEpoch(): number {
    return this.sessionEpoch;
  }

  public resetSession(): void {
    this.cookieJar.clear();
    this.currentVin = '';
    this.sessionLoginTimeSec = 0;
    this.sessionEpoch++;
  }

  public async get(
    url: string,
    params?: Record<string, string | number | boolean | null | undefined>,
  ): Promise<SubaruApiResponse> {
    if (!this.authenticated) {
      return {};
    }
    try {
      return await this.open(url, { method: 'GET', headers: this.baseHeaders, params });
    } catch (err) {
      if (err instanceof HttpUnauthorizedError) {
        this.handleUnauthorized(url);
      }
      throw err;
    }
  }

  public async post(
    url: string,
    params?: Record<string, string | number | boolean | null | undefined>,
    jsonData?: unknown,
  ): Promise<SubaruApiResponse> {
    if (!this.authenticated) {
      return {};
    }
    try {
      return await this.open(url, { method: 'POST', headers: this.baseHeaders, params, jsonData });
    } catch (err) {
      if (err instanceof HttpUnauthorizedError) {
        this.handleUnauthorized(url);
      }
      throw err;
    }
  }

  private handleUnauthorized(url: string): void {
    this.logger?.warn(`HTTP 401 received from ${url}, clearing session`);
    this.resetSession();
  }

  private async authenticate(vin?: string): Promise<boolean> {
    if (this.authLockout) {
      throw new InvalidCredentials(
        'MySubaru authentication locked out after credential/account error; update credentials and restart Homebridge.',
      );
    }
    if (!this.username || !this.password || !this.deviceId) {
      throw new IncompleteCredentials('Connection requires email and password and device id.');
    }

    const formData: Record<string, string | number | null> = {
      env: 'cloudprod',
      loginUsername: this.username,
      password: this.password,
      deviceId: this.deviceId,
      passwordToken: null,
      selectedVin: vin ?? null,
      pushToken: null,
      deviceType: 'android',
    };

    const jsResp = await this.open(API_LOGIN, {
      method: 'POST',
      headers: this.baseHeaders,
      formData,
    });

    if (jsResp.success) {
      this.authLockout = false;
      this.authenticated = true;
      this.sessionLoginTimeSec = Date.now() / 1000;
      this.sessionEpoch++;
      const data = asRecord(jsResp.data);
      this.registered = Boolean(data.deviceRegistered);
      const rawVehicles = Array.isArray(data.vehicles) ? data.vehicles : [];
      this.listOfVins = rawVehicles
        .map((v) => {
          const rec = asRecord(v);
          return typeof rec.vin === 'string' ? rec.vin : '';
        })
        .filter(Boolean);
      this.currentVin = '';
      return true;
    }

    this.authenticated = false;
    this.currentVin = '';

    if (jsResp.errorCode) {
      const error = toScalarString(jsResp.errorCode) || 'Unknown authentication error';
      const lockoutCodes = new Set([
        API_ERROR_INVALID_ACCOUNT,
        API_ERROR_INVALID_CREDENTIALS,
        API_ERROR_PASSWORD_WARNING,
        API_ERROR_ACCOUNT_LOCKED,
        API_ERROR_TOO_MANY_ATTEMPTS,
      ]);
      if (lockoutCodes.has(error)) {
        this.authLockout = true;
        this.resetSession();
      }
      if (error === API_ERROR_INVALID_ACCOUNT) {
        this.logger?.error('Invalid MySubaru account');
        throw new InvalidCredentials(error);
      }
      if (error === API_ERROR_INVALID_CREDENTIALS) {
        this.logger?.error('MySubaru client authentication failed');
        throw new InvalidCredentials(error);
      }
      if (error === API_ERROR_PASSWORD_WARNING) {
        this.logger?.error('Multiple MySubaru password failures.');
        throw new InvalidCredentials(error);
      }
      if (error === API_ERROR_ACCOUNT_LOCKED) {
        this.logger?.error('MySubaru account locked due to too many failed login attempts.');
        throw new InvalidCredentials(error);
      }
      if (error === API_ERROR_TOO_MANY_ATTEMPTS) {
        this.logger?.error('Too many MySubaru login attempts.');
        throw new InvalidCredentials(error);
      }
      throw new InvalidCredentials(error);
    }

    throw new InvalidCredentials('Authentication failed without errorCode');
  }

  private async selectVehicle(vin: string): Promise<Record<string, unknown> | null> {
    const params = { vin, _: Math.floor(Date.now() / 1000) };
    const jsResp = await this.get(API_SELECT_VEHICLE, params);
    if (jsResp.success) {
      this.currentVin = vin;
      return isRecord(jsResp.data) ? jsResp.data : null;
    }
    if (!jsResp.success && jsResp.errorCode === API_ERROR_VEHICLE_SETUP) {
      this.logger?.warn('VEHICLESETUPERROR received. Resetting session.');
      this.resetSession();
      return null;
    }
    this.resetSession();
    throw new SubaruException(
      `Failed to switch vehicle ${toScalarString(jsResp.errorCode) ?? 'unknown'} - resetting session.`,
    );
  }

  private async getVehicleData(): Promise<void> {
    this.vehicles = [];
    for (const vin of this.listOfVins) {
      const params = { vin, _: Math.floor(Date.now() / 1000) };
      const jsResp = await this.get(API_SELECT_VEHICLE, params);
      if (!('data' in jsResp) || !isRecord(jsResp.data)) {
        throw new SubaruException(`Unexpected response fetching vehicle data for ${vin}`);
      }
      this.vehicles.push(jsResp.data);
      this.currentVin = vin;
    }
  }

  private async getContactMethods(): Promise<void> {
    const jsResp = await this.open(API_2FA_CONTACT, { method: 'POST' });
    const contacts: Record<string, string> = {};
    if (isRecord(jsResp.data)) {
      for (const [k, v] of Object.entries(jsResp.data)) {
        const s = toScalarString(v);
        if (s !== null) {
          contacts[k] = s;
        }
      }
    }
    this.authContactOptions = contacts;
  }

  private bumpApiVersion(): boolean {
    if (this.apiVersionRetries >= API_VERSION_RETRY_LIMIT) {
      return false;
    }
    const match = /\d+$/.exec(this.apiVersion);
    if (!match) {
      return false;
    }
    const bumped = Number.parseInt(match[0], 10) + 1;
    this.apiVersion = `${this.apiVersion.slice(0, match.index)}${bumped}`;
    this.apiVersionRetries++;
    return true;
  }

  private composeSignal(): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    if (this.signal) {
      return AbortSignal.any([this.signal, timeoutSignal]);
    }
    return timeoutSignal;
  }

  private async open(
    urlPath: string,
    options: {
      method: 'GET' | 'POST';
      headers?: Record<string, string>;
      formData?: Record<string, string | number | boolean | null | undefined>;
      jsonData?: unknown;
      params?: Record<string, string | number | boolean | null | undefined>;
      baseUrl?: string;
    },
  ): Promise<SubaruApiResponse> {
    const managedVersion = !options.baseUrl;

    return this.lock.runExclusive(async () => {
      const initialVersion = this.apiVersion;
      const initialRetries = this.apiVersionRetries;
      try {
        while (true) {
          if (this.signal?.aborted) {
            throw createAbortError(this.signal.reason);
          }

          const baseUrl = options.baseUrl ?? `https://${this.serverHost}${this.apiVersion}`;
          const initialUrl = new URL(baseUrl + urlPath);
          appendQueryParams(initialUrl, options.params);

          let currentUrl = initialUrl;
          let currentMethod: 'GET' | 'POST' = options.method;
          let currentBody: string | undefined;
          let contentType: string | undefined;

          if (options.jsonData !== undefined) {
            currentBody = JSON.stringify(options.jsonData);
            contentType = 'application/json';
          } else if (options.formData !== undefined) {
            currentBody = buildUrlEncodedForm(options.formData);
            contentType = 'application/x-www-form-urlencoded';
          }

          let resp: Response;
          let rawText = '';
          let shouldRetry404 = false;
          let hops = 0;

          try {
            while (true) {
              const reqHeaders: Record<string, string> = {
                ...this.baseHeaders,
                ...options.headers,
              };
              if (contentType && currentBody !== undefined) {
                reqHeaders['Content-Type'] = contentType;
              }
              const cookieHeader = this.cookieJar.getCookieHeader(currentUrl);
              if (cookieHeader) {
                reqHeaders.Cookie = cookieHeader;
              }

              resp = await this.fetchImpl(currentUrl.toString(), {
                method: currentMethod,
                headers: reqHeaders,
                body: currentBody,
                redirect: 'manual',
                signal: this.composeSignal(),
              });

              const setCookies = extractSetCookieHeaders(resp.headers);
              if (setCookies.length > 0) {
                this.cookieJar.updateFromResponse(currentUrl, setCookies);
              }

              if (
                resp.status === 301 ||
                resp.status === 302 ||
                resp.status === 303 ||
                resp.status === 307 ||
                resp.status === 308
              ) {
                const location = resp.headers.get('location');
                if (!location) {
                  break;
                }
                hops++;
                if (hops > MAX_REDIRECT_HOPS) {
                  throw new SubaruException(
                    `Too many HTTP redirects (${hops}) [${currentUrl.pathname}]`,
                  );
                }
                // Drain body on redirect responses to avoid leaking sockets
                try {
                  await resp.arrayBuffer();
                } catch {
                  // Ignore body drain failures
                }
                const nextUrl = new URL(location, currentUrl);
                if (initialUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
                  throw new SubaruException(
                    `Refusing insecure HTTP redirect [${currentUrl.pathname}]`,
                  );
                }
                const preservesBody =
                  resp.status !== 301 &&
                  resp.status !== 302 &&
                  resp.status !== 303 &&
                  currentBody !== undefined;
                if (
                  preservesBody &&
                  nextUrl.hostname.toLowerCase() !== initialUrl.hostname.toLowerCase()
                ) {
                  throw new SubaruException(
                    `Refusing cross-host POST redirect [${currentUrl.pathname}]`,
                  );
                }
                currentUrl = nextUrl;
                if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
                  currentMethod = 'GET';
                  currentBody = undefined;
                  contentType = undefined;
                }
                continue;
              }
              break;
            }

            if (resp.status === 404 && managedVersion && this.bumpApiVersion()) {
              this.logger?.warn(
                `HTTP 404 for ${currentUrl.pathname} -- Subaru API version may have changed, retrying with ${this.apiVersion}`,
              );
              try {
                await resp.arrayBuffer();
              } catch {
                // Ignore drain failure
              }
              shouldRetry404 = true;
            } else {
              rawText = await resp.text();
            }
          } catch (err: unknown) {
            if (this.signal?.aborted || isAbortError(err)) {
              if (this.signal?.aborted) {
                throw createAbortError(this.signal.reason);
              }
              throw new SubaruException(`HTTP request timed out [${currentUrl.pathname}]`, {
                cause: err,
              });
            }
            if (err instanceof SubaruException) {
              throw err;
            }
            const errName =
              typeof err === 'object' &&
              err !== null &&
              'name' in err &&
              typeof err.name === 'string'
                ? err.name
                : undefined;
            if (errName === 'TimeoutError') {
              throw new SubaruException(`HTTP request timed out [${currentUrl.pathname}]`, {
                cause: err,
              });
            }
            const errMsg =
              err instanceof Error
                ? err.message
                : typeof err === 'object' &&
                    err !== null &&
                    'message' in err &&
                    typeof err.message === 'string'
                  ? err.message
                  : (toScalarString(err) ?? 'Unknown error');
            throw new SubaruException(
              `Network error: ${errMsg || 'Unknown error'} [${currentUrl.pathname}]`,
              { cause: err },
            );
          }

          if (shouldRetry404) {
            continue;
          }

          if (resp.status === 401) {
            const safeMsg = sanitizeResponseText(rawText);
            throw new HttpUnauthorizedError(
              `HTTP ${resp.status}${safeMsg ? `: ${safeMsg}` : ''} [${currentUrl.pathname}]`,
            );
          }

          if (resp.status > 299) {
            const safeMsg = sanitizeResponseText(rawText);
            throw new SubaruException(
              `HTTP ${resp.status}${safeMsg ? `: ${safeMsg}` : ''} [${currentUrl.pathname}]`,
            );
          }

          let jsResp: unknown;
          try {
            jsResp = JSON.parse(rawText);
          } catch (err) {
            const safeMsg = sanitizeResponseText(rawText);
            throw new SubaruException(
              `Invalid JSON response (HTTP ${resp.status})${safeMsg ? `: ${safeMsg}` : ''} [${currentUrl.pathname}]`,
              { cause: err },
            );
          }

          if (!isRecord(jsResp) || (!('success' in jsResp) && !('serviceType' in jsResp))) {
            throw new SubaruException(`Unexpected response [${currentUrl.pathname}]`);
          }

          return jsResp;
        }
      } catch (err) {
        this.apiVersion = initialVersion;
        this.apiVersionRetries = initialRetries;
        throw err;
      }
    });
  }
}
