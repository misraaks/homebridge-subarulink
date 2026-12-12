# Homebridge SubaruLink

[![npm](https://img.shields.io/npm/v/homebridge-subarulink.svg)](https://www.npmjs.com/package/homebridge-subarulink)
[![CI](https://github.com/misraaks/homebridge-subarulink/actions/workflows/ci.yml/badge.svg)](https://github.com/misraaks/homebridge-subarulink/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

A zero-dependency native TypeScript [Homebridge](https://homebridge.io) Dynamic Platform plugin that exposes **MySubaru Connected Services** (formerly **Subaru STARLINK**) vehicles to Apple HomeKit, with the MySubaru protocol ported from [G-Two/subarulink](https://github.com/G-Two/subarulink) (`v0.7.21`, Apache-2.0).

---

## Highlights

- **100% Native TypeScript & Zero Runtime Dependencies:** Runs directly in Node.js (`v22`, `v24`, or `v26`) using Node's built-in `fetch`—no Python, no `uv`, no post-install scripts, no external binary downloads, and instant startup on Linux (including Alpine/musl Docker and Raspberry Pi), macOS, and Windows.
- **Full Homebridge UI Configuration (Simplified 2FA):** Configure your MySubaru account, masked 4-digit PIN, climate presets, polling intervals, and initial Two-Factor Authentication (2FA) directly inside the Homebridge UI using an **Email / SMS** dropdown—no terminal or manual `subarulink.cfg` file required.
- **12V Battery Safe & Efficient by Default:** Background polling (`fetchIntervalMinutes`, default `15` min) queries only MySubaru's cloud cache (`vehicleStatus` + `condition`) and never wakes your car's telematics module on a timer.
- **Strict Homebridge Storage Isolation:** Persists device identity (`subarulink.cfg`) and temporary 2FA session cookies (`2fa-session.json`) strictly inside `<homebridge-storage-path>/subarulink/` with `0600` permissions.

---

## HomeKit Services & Subscription Requirements

Available HomeKit services depend on your vehicle's hardware/generation (`g1`–`g4`) and your active **MySubaru Connected Services** plan (**US** and **Canada** accounts supported):

| HomeKit Service | Action / Telemetry | Required MySubaru Plan |
| :--- | :--- | :--- |
| **Door Lock (`LockMechanism`)** | Lock doors, unlock (`ALL_DOORS`, `DRIVERS_DOOR`, or `TAILGATE_DOOR`), plus lock-state sync when reported by vehicle | **Security / Security Plus / Companion+** |
| **Remote Start (`Switch`)** | Primary switch for default climate preset (e.g., `Full Heat`) + optional switches for extra presets (`Full Cool`, `Auto`, or custom app presets). Turning **Off** early sends `remote_stop` | **Security / Security Plus / Companion+** *(push-button start / RES or PHEV)* |
| **Flash Lights & Horn (`Switch`)** | Trigger or stop hazard lights (`lights` / `lights_stop`) and horn (`horn` / `horn_stop`) | **Security / Security Plus / Companion+** |
| **Unlock Tailgate (`Switch`)** | Optional momentary switch to unlock only the rear gate (`TAILGATE_DOOR`) | **Security / Security Plus / Companion+** *(supported models)* |
| **Refresh Vehicle Status (`Switch`)** | Momentary switch waking the car's DCM on demand (`update` + `fetch`) | **Security / Security Plus / Companion+** |
| **EV Battery & Charge (`Battery` / `Switch`)** | State-of-charge %, low-battery status, charging state, and `charge_start` trigger | **Security / Security Plus / Companion+** *(PHEV / EV models)* |
| **Contact Sensors (`ContactSensor`)** | Doors, Trunk/Tailgate, Engine Hood, plus dynamic Power Window & Sunroof sensors when reported | **Security / Security Plus / Companion+** *(required by Subaru API for live door/window condition reports)* |

> **Note:** Accounts with only the base **MySubaru Safety / Companion** plan (or an inactive subscription) can still authenticate and discover vehicles, but Subaru's backend restricts active remote commands (`lock`, `unlock`, `remote_start`, `update`) and live door/window condition queries to **Security / Companion+** subscribers.

---

## Installation

### Option 1: Homebridge UI (Recommended)

1. Open the **Homebridge UI** and go to the **Plugins** tab.
2. Search for **`homebridge-subarulink`** and click **Install**.
3. Enter your **MySubaru Username**, **Password**, **4-Digit PIN**, and **Country** (`USA` or `CAN`), then click **Save**.

### Option 2: Command Line

```bash
npm install -g homebridge-subarulink
```

### Recommended: Enable Child Bridge Mode

Because cellular vehicle commands take ~8–12 seconds for the vehicle to acknowledge, running SubaruLink as a **Child Bridge** prevents slow cellular responses from delaying other accessories in HomeKit:

1. In Homebridge UI, go to **Plugins → Homebridge SubaruLink → Wrench Icon → Bridge Settings**.
2. Toggle **Run as a Separate Child Bridge** to **On**, click **Save**, and restart Homebridge.
3. Pair the Child Bridge QR code in the Apple Home app.

---

## Completing First-Time Two-Factor Authentication (2FA)

MySubaru requires 2FA once per `deviceId` to authorize a new device on your account.

### Method A: Directly in the Homebridge UI (No Terminal Needed)

1. Configure your **Username**, **Password**, and **PIN** in the plugin settings and restart Homebridge.
2. Open **Plugin Settings → Device Identity & Two-Factor Authentication (2FA)**, choose **Email** or **SMS / Phone** under **2FA Contact Method**, save, and restart Homebridge to send the 6-digit verification code (the pending verification session is saved temporarily across the restart).
3. Paste the 6-digit code you received into **2FA 6-Digit Verification Code**, save, and restart Homebridge promptly while the verification session is active.
4. Once connected, your authorized `deviceId` is persisted automatically in `<homebridge-storage-path>/subarulink/subarulink.cfg`. Leaving the 2FA fields set afterward is completely safe (already-used codes are ignored once registered). To force a fresh code if a previous code expires, set **2FA Contact Method** to **Not Set (Default)**, restart, and then re-select **Email** or **SMS / Phone**.

### Method B: Migrating an Existing `subarulink.cfg` (Skip 2FA)

If you already use `subarulink` (for example via CLI or Home Assistant) and have an existing `subarulink.cfg`, copy its `"device_id"` integer and `"device_name"` into **Device ID** and **Device Name** under **Device Identity & Two-Factor Authentication (2FA)**. MySubaru will recognize your authorized device immediately without requiring 2FA.

---

## Upgrading from `v1.0.x` to `v2.0.0`

- Your existing `<homebridge-storage-path>/subarulink/subarulink.cfg` and registered `deviceId` are preserved automatically—**no re-registration or 2FA is required**.
- `v2.0.0` no longer uses Python or `uv`. You may optionally delete the old `<homebridge-storage-path>/subarulink/.runtime` folder to reclaim disk space.
- If you previously left a legacy text value (such as `userName` or an email address) in **2FA Contact Method**, re-select **Not Set (Default)** (or **Email** / **SMS / Phone**) under **Device Identity & Two-Factor Authentication (2FA)** the next time you edit settings in the Homebridge UI.

---

## 12V Auxiliary Battery Protection

- **Server Cache Poll Interval (`fetchIntervalMinutes`, default: `15`):** Queries Subaru's cloud cache (`vehicleStatus` + `condition`). Your vehicle automatically uploads fresh status to Subaru's servers whenever you turn off the ignition or run a remote command. **This never wakes the car and uses 0% of your 12V battery.**
- **Active Vehicle Wake Interval (`updateIntervalMinutes`, default: `0` / Disabled):** Leave this set to **`0`** for normal use. Setting a positive value schedules periodic cellular wakeups (minimum `60` minutes; `120+` recommended), which draw power from the 12V battery if the car sits undriven for several days.

---

## Development

Requires **Node.js** (`22.x`, `24.x`, or `26.x`) and **pnpm**:

```bash
pnpm install
pnpm run build
pnpm test            # runs offline CookieJar, protocol, 2FA, Homebridge v2 & verification suite
```

---

## Credits & Disclaimer

- MySubaru Connected Services protocol and controller logic in `src/subarulink/` is ported to TypeScript from [G-Two/subarulink](https://github.com/G-Two/subarulink) (`v0.7.21`, licensed under Apache-2.0); see [NOTICE](./NOTICE).
- **AI Disclosure:** This project is `ai-generated` (built with Google Gemini 4 Argon and Gemini 4 Neon under human direction, review, and testing) — see [AI_DISCLOSURE.md](./AI_DISCLOSURE.md).
- **Disclaimer:** This project is an independent, unofficial community integration and is not affiliated with, endorsed by, or sponsored by Subaru Corporation, Subaru of America, Inc., or Subaru Canada, Inc. Subaru, MySubaru, and STARLINK are trademarks of Subaru Corporation. Use at your own risk.
