# Changelog

All notable changes to **Homebridge SubaruLink** are documented here.

## [2.0.1-beta.2] - 2026-12-31

### Changes

- **Native ESM packaging:** Switched the published plugin bundle (`dist/`) and interactive 2FA CLI (`scripts/interactive-auth.mjs`) to native ESM (`"type": "module"`).
- **Homebridge v2 engine floor:** Tightened `engines.homebridge` to `^2.0.0` (Node.js `^22.20.0 || ^24 || ^26`).

## [2.0.1-beta.1] - 2026-12-23

Pre-release tracking upstream `G-Two/subarulink` `v0.7.22rc2`.

### Changes

- **HTTP 401 session recovery:** Clear cached session cookies on HTTP 401 from any MySubaru endpoint (including `selectVehicle` and final failures) so the next request re-authenticates immediately instead of reusing a stale session. Read-only queries (`vehicleStatus`, `condition`, climate presets, and remote-service status polling) retry once after re-authenticating; mutating remote commands fail fast without re-POSTing.
- **Multi-vehicle serialization:** Consolidated per-vehicle and session locks into a single `apiLock` held through remote command polling (`withVehicleContext`) to prevent concurrent operations for different vehicles from switching server-side vehicle context mid-command (`VEHICLESETUPERROR`).
- **`IGNITION_ON` vehicle state normalization:** Updated `sc.IGNITION_ON` to `'IGNITION_ON'` and normalized legacy `'IGN-ON'` responses to `'IGNITION_ON'` (preserving `sc.IGNITION_ON_LEGACY`).
- **Fuel remaining from `vehicleStatus.json`:** Read `remainingFuelPercent` from the more reliable `vehicleStatus.json` endpoint instead of `condition/execute.json` (also enabling fuel readings on Safety-only plans).

## [2.0.0] - 2026-12-12

### Highlights

- **Native Node.js / TypeScript rewrite (no Python required):** Replaced the v1.x Python bridge and virtual environment with a built-in TypeScript client for faster startup, lower memory/disk usage, and no Python runtime setup.
- **Responsive Apple Home commands & priority queueing:** HomeKit write requests now return immediately while commands execute in the background, dropping duplicate taps and serializing commands across your account (with a configurable pause, default `2` s). Simultaneous **Remote Start + Unlock** automations automatically run Remote Start first so your doors stay unlocked.
- **Optional Stateless Buttons mode:** Added an opt-in **Use Stateless Buttons for Lock & Remote Start** setting for users who prefer press-and-reset buttons over stateful tiles when physical key-fob changes lag in MySubaru's cloud cache.
- **Improved 2FA & log hygiene:** Simplified Homebridge UI 2FA flow with automatic session persistence across restarts, plus automatic redaction of VINs and device IDs in Homebridge logs.

### Upgrading from v1.x

- **No re-authentication required:** Your existing `subarulink.cfg` device registration carries over automatically—you do not need to re-run 2FA.
- **Reclaim disk space (remove leftover Python files):** v2.0 no longer uses Python. You can safely delete the old `<homebridge-storage-path>/subarulink/.runtime` folder to free disk space (on startup, the plugin will also log the exact path if that folder is still present).
- **2FA Contact Method dropdown:** If you previously left a text value (like `userName`) in **2FA Contact Method** on v1.x, re-select **Not Set (Default)** (or **Email** / **SMS / Phone**) the next time you save settings in the Homebridge UI.
