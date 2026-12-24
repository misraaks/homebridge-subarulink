// SPDX-License-Identifier: Apache-2.0
/**
 * Zero-dependency RFC-6265 HTTP CookieJar for Node.js `fetch`, with atomic
 * JSON serialization matching the `2fa-session.json` schema.
 */

export interface StoredCookie {
  name: string;
  value: string;
  coded_value: string;
  domain: string;
  host_only: boolean;
  path: string;
  expires: string;
  max_age: string;
  secure: boolean;
  httponly: boolean;
  samesite: string;
}

interface InternalCookie extends StoredCookie {
  expiresAtMs: number | null;
  creationOrder: number;
}

export type SubaruWireValue =
  | string
  | number
  | boolean
  | Date
  | null
  | undefined
  | ReadonlyArray<SubaruWireValue>
  | { [key: string]: SubaruWireValue };

export type SubaruWireRecord = Record<string, SubaruWireValue>;

/** Type guard checking that `val` is a non-null plain object record (not an array). */
export function isRecord(val: unknown): val is SubaruWireRecord {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

const CONTROL_OR_SEMI_RE = /[\r\n;]/;
const INVALID_HOST_RE = /[\s/?#@\\]/;

function isIpAddress(host: string): boolean {
  // IPv4 or bracketed/unbracketed IPv6
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/**
 * RFC-6265 §5.1.3 domain-match: `host` domain-matches `domain`.
 */
export function domainMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  const d = domain.toLowerCase();
  if (!h || !d) {
    return false;
  }
  if (h === d) {
    return true;
  }
  if (isIpAddress(h)) {
    return false;
  }
  return h.endsWith(`.${d}`);
}

/**
 * RFC-6265 §5.1.4 default-path calculation from the request URI path.
 */
export function defaultPathFor(uriPath: string): string {
  if (!uriPath || !uriPath.startsWith("/")) {
    return "/";
  }
  if (uriPath === "/") {
    return "/";
  }
  const lastSlash = uriPath.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "/";
  }
  return uriPath.slice(0, lastSlash);
}

/**
 * RFC-6265 §5.1.4 path-match with strict path-segment boundaries.
 */
export function pathMatches(requestPath: string, cookiePath: string): boolean {
  const reqPath = requestPath || "/";
  const cPath = cookiePath || "/";
  if (reqPath === cPath) {
    return true;
  }
  if (reqPath.startsWith(cPath)) {
    if (cPath.endsWith("/")) {
      return true;
    }
    return reqPath.charAt(cPath.length) === "/";
  }
  return false;
}

function unquoteCookieValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1);
  }
  return raw;
}

function cookieKey(domain: string, cookiePath: string, name: string): string {
  return `${domain.toLowerCase()}\0${cookiePath}\0${name}`;
}

export class CookieJar {
  private readonly store = new Map<string, InternalCookie>();
  private orderCounter = 0;

  public get size(): number {
    return this.store.size;
  }

  public clear(): void {
    this.store.clear();
  }

  /**
   * Parses `Set-Cookie` headers from a response and stores valid cookies
   * according to RFC-6265 domain/path/expiry rules.
   */
  public updateFromResponse(
    responseUrl: URL,
    setCookieHeaders: ReadonlyArray<string>,
    nowMs = Date.now(),
  ): void {
    const requestHost = responseUrl.hostname.toLowerCase();
    const defaultPath = defaultPathFor(responseUrl.pathname);

    for (const rawHeader of setCookieHeaders) {
      if (!rawHeader || typeof rawHeader !== "string") {
        continue;
      }
      const segments = rawHeader.split(";");
      const nameValue = segments[0]?.trim() ?? "";
      const eqIdx = nameValue.indexOf("=");
      if (eqIdx <= 0) {
        continue;
      }
      const name = nameValue.slice(0, eqIdx).trim();
      const codedValue = nameValue.slice(eqIdx + 1).trim();
      if (!name || CONTROL_OR_SEMI_RE.test(name) || CONTROL_OR_SEMI_RE.test(codedValue)) {
        continue;
      }

      let domain = requestHost;
      let hostOnly = true;
      let cookiePath = defaultPath;
      let expires = "";
      let maxAge = "";
      let secure = false;
      let httponly = false;
      let samesite = "";
      let hasMaxAge = false;
      let maxAgeSeconds = 0;
      let expiresMs: number | null = null;
      let rejectedDomain = false;

      for (const segment of segments.slice(1)) {
        const attr = segment.trim();
        if (!attr) {
          continue;
        }
        const attrEq = attr.indexOf("=");
        const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
        const attrVal = attrEq === -1 ? "" : attr.slice(attrEq + 1).trim();

        switch (attrName) {
          case "domain": {
            if (!attrVal) {
              // RFC-6265 §5.2.3: ignore empty Domain attribute-value (keep host-only)
              break;
            }
            const cleaned = attrVal.replace(/^\.+/, "").toLowerCase();
            if (!cleaned || INVALID_HOST_RE.test(cleaned)) {
              rejectedDomain = true;
            } else if (!domainMatches(requestHost, cleaned)) {
              // RFC-6265 §5.3 step 6: reject cross-domain cookies
              rejectedDomain = true;
            } else {
              domain = cleaned;
              hostOnly = false;
            }
            break;
          }
          case "path": {
            if (attrVal.startsWith("/")) {
              cookiePath = attrVal;
            } else {
              cookiePath = defaultPath;
            }
            break;
          }
          case "max-age": {
            if (/^-?\d+$/.test(attrVal)) {
              hasMaxAge = true;
              maxAge = attrVal;
              maxAgeSeconds = Number.parseInt(attrVal, 10);
            }
            break;
          }
          case "expires": {
            const parsed = Date.parse(attrVal);
            if (!Number.isNaN(parsed)) {
              expires = attrVal;
              expiresMs = parsed;
            }
            break;
          }
          case "secure":
            secure = true;
            break;
          case "httponly":
            httponly = true;
            break;
          case "samesite":
            samesite = attrVal;
            break;
          default:
            break;
        }
      }

      if (rejectedDomain) {
        continue;
      }

      // Max-Age takes precedence over Expires per RFC-6265 §5.3
      let expiresAtMs: number | null = null;
      if (hasMaxAge) {
        expiresAtMs = maxAgeSeconds <= 0 ? 0 : nowMs + maxAgeSeconds * 1000;
      } else if (expiresMs !== null) {
        expiresAtMs = expiresMs;
      }

      const key = cookieKey(domain, cookiePath, name);
      if (expiresAtMs !== null && expiresAtMs <= nowMs) {
        this.store.delete(key);
        continue;
      }

      const existing = this.store.get(key);
      this.store.set(key, {
        name,
        value: unquoteCookieValue(codedValue),
        coded_value: codedValue,
        domain,
        host_only: hostOnly,
        path: cookiePath,
        expires,
        max_age: maxAge,
        secure,
        httponly,
        samesite,
        expiresAtMs,
        creationOrder: existing ? existing.creationOrder : this.orderCounter++,
      });
    }
  }

  /**
   * Returns all matching non-expired cookies for `requestUrl`, ordered
   * longest-path-first (ties broken by creation order per RFC-6265 §5.4).
   */
  public getCookiesForUrl(requestUrl: URL, nowMs = Date.now()): Array<StoredCookie> {
    const reqHost = requestUrl.hostname.toLowerCase();
    const reqPath = requestUrl.pathname || "/";
    const isHttps = requestUrl.protocol === "https:";

    const matched: Array<InternalCookie> = [];
    for (const [key, cookie] of this.store.entries()) {
      if (cookie.expiresAtMs !== null && cookie.expiresAtMs <= nowMs) {
        this.store.delete(key);
        continue;
      }
      if (cookie.secure && !isHttps) {
        continue;
      }
      const hostOk = cookie.host_only
        ? reqHost === cookie.domain
        : domainMatches(reqHost, cookie.domain);
      if (!hostOk) {
        continue;
      }
      if (!pathMatches(reqPath, cookie.path)) {
        continue;
      }
      matched.push(cookie);
    }

    matched.sort((a, b) => {
      if (b.path.length !== a.path.length) {
        return b.path.length - a.path.length;
      }
      return a.creationOrder - b.creationOrder;
    });

    return matched.map(({ expiresAtMs: _e, creationOrder: _o, ...stored }) => stored);
  }

  /**
   * Returns the RFC-6265 `Cookie` header string for `requestUrl`, or `''` if none match.
   */
  public getCookieHeader(requestUrl: URL, nowMs = Date.now()): string {
    const cookies = this.getCookiesForUrl(requestUrl, nowMs);
    if (cookies.length === 0) {
      return "";
    }
    return cookies.map((c) => `${c.name}=${c.coded_value || c.value}`).join("; ");
  }

  /**
   * Exports all non-expired cookies in the `2fa-session.json` schema format.
   */
  public exportCookies(defaultHost: string, nowMs = Date.now()): Array<StoredCookie> {
    const out: Array<StoredCookie> = [];
    for (const [key, cookie] of this.store.entries()) {
      if (cookie.expiresAtMs !== null && cookie.expiresAtMs <= nowMs) {
        this.store.delete(key);
        continue;
      }
      out.push({
        name: cookie.name,
        value: cookie.value,
        coded_value: cookie.coded_value || cookie.value,
        domain: cookie.domain || defaultHost.toLowerCase(),
        host_only: Boolean(cookie.host_only),
        path: cookie.path || "/",
        expires: cookie.expires || "",
        max_age: cookie.max_age || "",
        secure: Boolean(cookie.secure),
        httponly: Boolean(cookie.httponly),
        samesite: cookie.samesite || "",
      });
    }
    return out;
  }

  /**
   * Atomically validates and imports cookies from `2fa-session.json`.
   * Throws on any invalid entry and guarantees the jar is cleared if validation fails.
   */
  public importCookies(
    rawCookies: unknown,
    defaultHost: string,
    createdAtSeconds?: number,
    nowMs = Date.now(),
  ): void {
    if (!Array.isArray(rawCookies) || rawCookies.length === 0) {
      this.clear();
      throw new Error("Pending 2FA session has no cookies");
    }

    const baseMs =
      typeof createdAtSeconds === "number" &&
      Number.isFinite(createdAtSeconds) &&
      createdAtSeconds > 0
        ? createdAtSeconds * 1000
        : nowMs;

    const staged: Array<{ key: string; entry: InternalCookie }> = [];

    try {
      for (const raw of rawCookies) {
        if (!isRecord(raw)) {
          throw new Error("Invalid cookie entry");
        }
        const entry = raw;
        const name = entry.name;
        const value = entry.value;
        if (
          typeof name !== "string" ||
          !name ||
          CONTROL_OR_SEMI_RE.test(name) ||
          typeof value !== "string" ||
          CONTROL_OR_SEMI_RE.test(value)
        ) {
          throw new Error("Cookie entry missing valid name/value");
        }

        const rawDomain = typeof entry.domain === "string" ? entry.domain.trim() : "";
        const host = (rawDomain.replace(/^\.+/, "") || defaultHost).toLowerCase();
        if (!host || INVALID_HOST_RE.test(host)) {
          throw new Error("Invalid cookie host");
        }

        const rawPath = typeof entry.path === "string" ? entry.path.trim() : "";
        const normPath = rawPath.startsWith("/") ? rawPath : rawPath ? `/${rawPath}` : "/";
        if (CONTROL_OR_SEMI_RE.test(normPath)) {
          throw new Error("Invalid cookie path");
        }

        const rawCoded = entry.coded_value;
        const codedValue =
          typeof rawCoded === "string" && rawCoded && !CONTROL_OR_SEMI_RE.test(rawCoded)
            ? rawCoded
            : value;

        const expires = typeof entry.expires === "string" ? entry.expires : "";
        const maxAge = typeof entry.max_age === "string" ? entry.max_age : "";
        const samesite = typeof entry.samesite === "string" ? entry.samesite : "";
        const hostOnly = entry.host_only === false ? false : true;
        const secure = Boolean(entry.secure);
        const httponly = Boolean(entry.httponly);

        let expiresAtMs: number | null = null;
        if (maxAge && /^-?\d+$/.test(maxAge)) {
          const secs = Number.parseInt(maxAge, 10);
          expiresAtMs = secs <= 0 ? 0 : baseMs + secs * 1000;
        } else if (expires) {
          const parsed = Date.parse(expires);
          if (!Number.isNaN(parsed)) {
            expiresAtMs = parsed;
          }
        }

        if (expiresAtMs !== null && expiresAtMs <= nowMs) {
          continue;
        }

        const key = cookieKey(host, normPath, name);
        staged.push({
          key,
          entry: {
            name,
            value,
            coded_value: codedValue,
            domain: host,
            host_only: hostOnly,
            path: normPath,
            expires,
            max_age: maxAge,
            secure,
            httponly,
            samesite,
            expiresAtMs,
            creationOrder: this.orderCounter++,
          },
        });
      }

      if (staged.length === 0) {
        throw new Error("All persisted cookies expired");
      }

      this.clear();
      for (const { key, entry } of staged) {
        this.store.set(key, entry);
      }
    } catch (error) {
      this.clear();
      throw error;
    }
  }
}
