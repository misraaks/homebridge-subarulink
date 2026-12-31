# Homebridge SubaruLink

[![npm](https://img.shields.io/npm/v/homebridge-subarulink.svg)](https://www.npmjs.com/package/homebridge-subarulink)
[![CI](https://github.com/misraaks/homebridge-subarulink/actions/workflows/ci.yml/badge.svg)](https://github.com/misraaks/homebridge-subarulink/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

A [Homebridge](https://homebridge.io) plugin for **MySubaru Connected Services** (formerly **Subaru STARLINK**) vehicles in the **US** and **Canada**.

## Supported Features

Available accessories depend on your vehicle model and active MySubaru plan:

| Apple Home Accessory       | What It Does                                                                                                                             | Required Plan                                              |
| :------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------- |
| **Door Lock**              | Lock and unlock doors (`All Doors`, `Driver's Door`, or `Tailgate`), with lock-state sync where supported                                | Security / Security Plus / Companion+                      |
| **Remote Start**           | Start your vehicle with your default climate preset (e.g. `Full Heat`) plus optional extra preset switches; turning off stops the engine | Security / Security Plus / Companion+ _(RES or PHEV)_      |
| **Lights & Horn**          | Flash hazard lights or sound the horn (and stop them)                                                                                    | Security / Security Plus / Companion+                      |
| **Unlock Tailgate**        | Optional switch to unlock only the rear gate                                                                                             | Security / Security Plus / Companion+ _(supported models)_ |
| **Refresh Vehicle Status** | On-demand switch to wake the car and pull fresh sensor readings                                                                          | Security / Security Plus / Companion+                      |
| **EV Battery & Charging**  | Battery percentage, low-battery alert, charging state, and Start Charge switch                                                           | Security / Security Plus / Companion+ _(PHEV / EV)_        |
| **Contact Sensors**        | Doors, trunk/tailgate, hood, plus power windows and sunroof where reported                                                               | Security / Security Plus / Companion+                      |

> Accounts on the base **Safety / Companion** plan (or without an active subscription) can still connect and discover vehicles, but Subaru restricts remote commands and live door/window status to **Security / Companion+** subscribers.

## Installation

1. In the **Homebridge UI**, open the **Plugins** tab, search for **`homebridge-subarulink`**, and click **Install**.
2. Enter your **MySubaru Email**, **MySubaru Password**, **4-Digit Security PIN**, and **Region** (`USA` or `CAN`), then click **Save**.

Or install via CLI:

```bash
npm install -g homebridge-subarulink
```

### Recommended: Run as a Child Bridge

Cellular commands to a vehicle typically take 8–12 seconds. Running SubaruLink as a **Child Bridge** keeps slow vehicle responses from delaying the rest of your Apple Home accessories:

1. Go to **Plugins → Homebridge SubaruLink → Wrench Icon → Bridge Settings**.
2. Enable **Run as a Separate Child Bridge**, save, and restart Homebridge.
3. Pair the Child Bridge QR code in the Apple Home app.

## First-Time Two-Factor Authentication (2FA)

MySubaru requires 2FA once to authorize Homebridge as a trusted device.

1. Save your **MySubaru Email**, **MySubaru Password**, and **4-Digit Security PIN** in plugin settings and restart Homebridge.
2. Open **Plugin Settings → Two-Factor Authentication & Device Identity**, pick **Email** or **SMS / Phone** under **2FA Contact Method**, save, and restart Homebridge to receive a 6-digit code.
3. Paste the 6-digit code into **2FA 6-Digit Verification Code**, save, and restart Homebridge within a few minutes.
4. Once connected, you're done—leaving the 2FA fields filled in afterward is harmless. _(If a code expires before you enter it, set **2FA Contact Method** back to **Not Set (Default)**, restart, then re-select **Email** or **SMS / Phone** to send a new one.)_

**Migrating from another `subarulink` setup (e.g. Home Assistant)?** Copy your existing `device_id` and `device_name` from `subarulink.cfg` into **Device ID** and **Device Name** under the 2FA section to skip 2FA.

## 12V Battery Safety

- **Cloud Status Check Interval** (default: `15` min): Reads Subaru's cloud cache only—it never wakes the car and uses no 12V battery.
- **Active Vehicle Wake Interval** (default: `0` / disabled): Leave at `0` for normal use. Polling the car directly on a schedule drains the 12V battery if the vehicle sits undriven for several days.

## Command Queue & Optional Stateless Buttons

- **Fire-and-Forget Queueing:** Apple Home write requests return immediately while commands run in the background, dropping duplicate taps so slow MySubaru responses never cause repeated unlocks. Commands across your account are serialized with a configurable pause (**Delay Between Queued Commands**, default `2` s), and **Remote Start** automatically runs ahead of a simultaneous **Unlock** because starting the engine locks the doors.
- **Stateless Buttons (Opt-In):** MySubaru's cached lock and engine state can lag behind physical key-fob changes. If you prefer press-and-reset buttons (`Lock Doors`, `Unlock Doors`, `Remote Start`, `Stop Engine`) instead of stateful Apple Home tiles, enable **Use Stateless Buttons for Lock & Remote Start** in settings. Note that stateless switches do not use the native Lock icon, Siri's lock/unlock phrasing, or Apple Home's Face ID/passcode unlock confirmation prompt.

## Upgrading from v1.x

- Your existing device registration (`subarulink.cfg`) carries over automatically—no need to re-run 2FA.
- You can optionally delete the old `<homebridge-storage-path>/subarulink/.runtime` folder to free disk space.
- If you left a text value (like `userName`) in **2FA Contact Method** on v1.x, re-select **Not Set (Default)** (or **Email** / **SMS / Phone**) the next time you save settings in the Homebridge UI.

## Development

Requires Node.js (`22.x`, `24.x`, or `26.x`) with [Vite+](https://viteplus.dev) (`vp`) or `pnpm`:

```bash
# With Vite+ (recommended)
vp install
vp run validate

# Or with pnpm directly (no global vp install required)
pnpm install
pnpm exec vp run validate
```

## Credits & Disclaimer

- MySubaru protocol logic in `src/subarulink/` is ported from [G-Two/subarulink](https://github.com/G-Two/subarulink) (Apache-2.0); see [NOTICE](./NOTICE).
- Fire-and-forget `IntentRunner`, account-wide priority `CommandQueue`, VIN/device ID log redaction, and optional stateless buttons mode inspired by [lnguyen/homebridge-subarulink](https://github.com/lnguyen/homebridge-subarulink) (Apache-2.0).
- **AI Disclosure:** See [AI_DISCLOSURE.md](./AI_DISCLOSURE.md).
- **Disclaimer:** Unofficial community plugin, not affiliated with or endorsed by Subaru Corporation, Subaru of America, Inc., or Subaru Canada, Inc. Use at your own risk.
