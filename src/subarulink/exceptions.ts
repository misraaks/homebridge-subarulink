// SPDX-License-Identifier: Apache-2.0
/**
 * Exceptions for the TypeScript port of G-Two/subarulink (v0.7.22rc2).
 *
 * Original Python library: https://github.com/G-Two/subarulink
 */

export class SubaruException extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class InvalidPIN extends SubaruException {}

export class IncompleteCredentials extends SubaruException {}

export class InvalidCredentials extends SubaruException {}

export class PINLockoutProtect extends SubaruException {}

export class VehicleNotSupported extends SubaruException {}

export class RemoteServiceFailure extends SubaruException {}

export class TwoFactorAcceptedPendingPropagation extends SubaruException {}

/** HTTP 401 received from the Subaru API (lets Connection and Controller detect expired sessions cleanly). */
export class HttpUnauthorizedError extends SubaruException {}

/** Realm-safe type guard for SubaruException subclasses without `instanceof`. */
export function isSubaruError<T extends SubaruException>(
  error: unknown,
  ErrorClass: new (...args: Array<never>) => T,
): error is T {
  return error instanceof Error && error.name === ErrorClass.name;
}
