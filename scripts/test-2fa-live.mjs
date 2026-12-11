#!/usr/bin/env node
/**
 * Interactive manual verification harness for live MySubaru 2FA registration.
 *
 * Exercises the exact restart-based SubaruPythonBridge -> python/subaru_bridge.py
 * flow in an isolated temporary storage directory so your existing Homebridge
 * config and `subarulink.cfg` are never read or modified.
 *
 * Usage:
 *   pnpm run build && pnpm run bootstrap   # once, if not already built
 *   node scripts/test-2fa-live.mjs [--keep-temp] [--venv-python /path/to/python]
 *
 * Dev-only script (excluded from npm package via package.json "files").
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DIST_BRIDGE_PATH = path.join(PLUGIN_ROOT, 'dist', 'pythonBridge.js');
const DEFAULT_VENV_PYTHON = path.join(PLUGIN_ROOT, '.runtime', 'venv', 'bin', 'python');

const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const opts = {
    keepTemp: argv.includes('--keep-temp'),
    venvPython: DEFAULT_VENV_PYTHON,
  };
  const venvIdx = argv.indexOf('--venv-python');
  if (venvIdx >= 0 && argv[venvIdx + 1]) {
    opts.venvPython = path.resolve(argv[venvIdx + 1]);
  }
  return opts;
}

function createPromptHelper() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = (question) =>
    new Promise((resolve) => rl.question(question, (ans) => resolve(ans.trim())));

  const askSecret = (question) =>
    new Promise((resolve) => {
      if (!process.stdin.isTTY) {
        rl.question(question, (ans) => resolve(ans.trim()));
        return;
      }
      // Pause readline so raw keystrokes can be masked cleanly without echoing characters
      rl.pause();
      process.stdout.write(question);
      const stdin = process.stdin;
      const wasRaw = stdin.isRaw;
      stdin.setRawMode(true);
      stdin.resume();

      let value = '';
      const onData = (buf) => {
        const str = buf.toString('utf8');
        for (const ch of str) {
          if (ch === '\r' || ch === '\n') {
            stdin.removeListener('data', onData);
            stdin.setRawMode(Boolean(wasRaw));
            process.stdout.write('\n');
            rl.resume();
            resolve(value.trim());
            return;
          }
          if (ch === '\u0003') {
            stdin.removeListener('data', onData);
            stdin.setRawMode(Boolean(wasRaw));
            process.stdout.write('\n');
            process.kill(process.pid, 'SIGINT');
            return;
          }
          if (ch === '\u007f' || ch === '\b') {
            if (value.length > 0) {
              value = value.slice(0, -1);
              process.stdout.write('\b \b');
            }
          } else {
            value += ch;
            process.stdout.write('*');
          }
        }
      };
      stdin.on('data', onData);
    });

  const askYesNo = async (question, defaultYes = false) => {
    const hint = defaultYes ? '[Y/n]' : '[y/N]';
    const ans = (await ask(`${question} ${hint}: `)).toLowerCase();
    if (!ans) return defaultYes;
    return ans === 'y' || ans === 'yes';
  };

  return {
    ask,
    askSecret,
    askYesNo,
    close: () => rl.close(),
  };
}

function createCapturingLogger() {
  const logs = [];
  const emit = (level, prefix) => (...args) => {
    const msg = args.map(String).join(' ');
    logs.push({ level, msg });
    const tag = `[${level.toUpperCase()}]`;
    if (level === 'error') {
      console.error(`  ${prefix}${tag} ${msg}`);
    } else if (level === 'warn') {
      console.warn(`  ${prefix}${tag} ${msg}`);
    } else {
      console.log(`  ${prefix}${tag} ${msg}`);
    }
  };
  const logger = Object.assign(emit('info', ''), {
    info: emit('info', ''),
    warn: emit('warn', ''),
    error: emit('error', ''),
    debug: emit('debug', ''),
    success: emit('info', ''),
    log: emit('info', ''),
    logs,
    clear: () => {
      logs.length = 0;
    },
  });
  return logger;
}

function assertNoSecretsInLogs(logs, secrets) {
  const needles = secrets.filter((s) => typeof s === 'string' && s.length >= 4);
  for (const entry of logs) {
    for (const secret of needles) {
      assert.ok(
        !entry.msg.includes(secret),
        `Sensitive value leaked in ${entry.level} log line!`,
      );
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(DIST_BRIDGE_PATH)) {
    console.error('Missing compiled dist/pythonBridge.js. Run `pnpm run build` first.');
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(opts.venvPython)) {
    console.error(
      `Missing isolated Python venv at ${opts.venvPython}. Run \`pnpm run bootstrap\` first (or pass --venv-python).`,
    );
    process.exitCode = 1;
    return;
  }

  const { SubaruPythonBridge } = require(DIST_BRIDGE_PATH);
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-subarulink-live-2fa-'));
  const subaruDir = path.join(tmpStorage, 'subarulink');
  const sessionFilePath = path.join(subaruDir, '2fa-session.json');
  const stateFilePath = path.join(subaruDir, 'subarulink.cfg');

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (opts.keepTemp) {
      console.log(`\nKeeping temporary storage dir (--keep-temp): ${tmpStorage}`);
      console.log('Remember to delete it manually when done (it contains subarulink.cfg).');
    } else {
      fs.rmSync(tmpStorage, { recursive: true, force: true });
      console.log(`\nCleaned up temporary storage dir: ${tmpStorage}`);
    }
  };

  process.on('SIGINT', () => {
    console.log('\nInterrupted — cleaning up...');
    cleanup();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });

  const prompt = createPromptHelper();
  const observedCookieValues = [];

  try {
    console.log('==================================================================');
    console.log('  Homebridge SubaruLink - Live Interactive 2FA Verification Tool  ');
    console.log('==================================================================');
    console.log(`Isolated temp storage: ${tmpStorage}`);
    console.log('Your real Homebridge config and subarulink.cfg will NOT be touched.\n');

    const username = await prompt.ask('MySubaru Username (email): ');
    const password = await prompt.askSecret('MySubaru Password (hidden): ');
    const pin = await prompt.askSecret('MySubaru 4-digit PIN (hidden): ');
    const countryInput = (await prompt.ask('Country (USA or CAN) [USA]: ')).toUpperCase();
    const country = countryInput === 'CAN' ? 'CAN' : 'USA';
    const deviceName =
      (await prompt.ask('Throwaway Device Name [homebridge-subarulink-2fa-test]: ')) ||
      'homebridge-subarulink-2fa-test';

    if (!username || !password || !pin) {
      throw new Error('Username, password, and 4-digit PIN are required.');
    }

    const baseConfig = {
      platform: 'SubaruLink',
      name: 'SubaruLink',
      username,
      password,
      pin,
      country,
      deviceName,
    };

    const runBridgeRestart = async (extraConfig, { discover = false } = {}) => {
      const logger = createCapturingLogger();
      const bridge = new SubaruPythonBridge(
        logger,
        { ...baseConfig, ...extraConfig },
        tmpStorage,
        { venvPythonPath: opts.venvPython },
      );
      let ok = false;
      let vehicles = [];
      try {
        ok = await bridge.start();
        if (ok && discover) {
          vehicles = await bridge.discoverVehicles();
        }
      } finally {
        await bridge.stop();
      }
      assertNoSecretsInLogs(logger.logs, [password, ...observedCookieValues]);
      return { ok, vehicles, logs: logger.logs };
    };

    // ------------------------------------------------------------------
    // Step 1: Initial login (2fa_required) + invalid contact method test
    // ------------------------------------------------------------------
    console.log('\n--- Step 1/5: Initial login (expect 2fa_required) ---');
    const step1 = await runBridgeRestart({ twoFactorContactMethod: '', twoFactorCode: '' });
    assert.equal(step1.ok, false, 'Expected new deviceId to require 2FA');
    assert.ok(
      step1.logs.some((l) => l.level === 'warn' && l.msg.includes('MySubaru 2FA is required')),
      'Expected 2fa_required warning with available contact methods',
    );
    assert.equal(fs.existsSync(sessionFilePath), false, 'Expected no 2fa-session.json on 2fa_required');
    console.log('✓ Step 1a passed: 2fa_required logged with formatted contact methods.');

    console.log('\n--- Step 1b/5: Invalid contact method (expect error, never "code sent") ---');
    const step1b = await runBridgeRestart({
      twoFactorContactMethod: 'not-a-valid-contact-method',
      twoFactorCode: '',
    });
    assert.equal(step1b.ok, false, 'Expected invalid contact method to fail');
    assert.ok(
      step1b.logs.some((l) => l.level === 'error'),
      'Expected error log for invalid contact method',
    );
    assert.ok(
      !step1b.logs.some((l) => l.msg.includes('verification code sent')),
      'Must NEVER claim code sent on invalid contact method',
    );
    assert.equal(
      fs.existsSync(sessionFilePath),
      false,
      'Must NOT create 2fa-session.json when request fails',
    );
    console.log('✓ Step 1b passed: invalid contact method rejected cleanly.');

    // ------------------------------------------------------------------
    // Step 2: Request real 2FA code (Restart #1)
    // ------------------------------------------------------------------
    console.log('\n--- Step 2/5: Request real 2FA code (simulated Restart #1) ---');
    console.log(
      'Tip: Test the issue #11 fix by entering your actual email address, phone number, "email", "sms", or "userName"/"phone".',
    );

    let chosenMethod = '';
    while (true) {
      chosenMethod = await prompt.ask('Enter value for twoFactorContactMethod: ');
      if (!chosenMethod) {
        console.log('Please enter a non-empty contact method.');
        continue;
      }

      const step2 = await runBridgeRestart({
        twoFactorContactMethod: chosenMethod,
        twoFactorCode: '',
      });
      assert.equal(step2.ok, false, 'Expected start() === false while waiting for 6-digit code');

      const sentLog = step2.logs.find((l) => l.msg.includes('verification code sent'));
      if (!sentLog) {
        console.log('Request did not send a code (see error above). Try another value.');
        continue;
      }

      const persistWarn = step2.logs.find((l) =>
        l.msg.includes('Temporary 2FA session cookies could not be persisted'),
      );
      if (persistWarn) {
        console.warn('! Note: session_persisted was false; verification will use fallback login.');
      } else {
        assert.ok(fs.existsSync(sessionFilePath), 'Expected 2fa-session.json to exist on disk');
        const mode = fs.statSync(sessionFilePath).mode & 0o777;
        assert.equal(mode, 0o600, `Expected 0600 permissions on 2fa-session.json, got ${mode.toString(8)}`);

        const saved = JSON.parse(fs.readFileSync(sessionFilePath, 'utf8'));
        for (const c of saved.cookies || []) {
          if (c?.value) observedCookieValues.push(String(c.value));
        }
        const cookieSummary = (saved.cookies || []).map(
          (c) => `${c.name} (domain=${c.domain}, host_only=${c.host_only}, path=${c.path})`,
        );
        const ttlSec = Math.round((saved.expires_at || 0) - Date.now() / 1000);
        console.log(`✓ Persisted 2fa-session.json (0600, TTL ~${ttlSec}s): ${cookieSummary.join('; ')}`);
      }

      const arrived = await prompt.askYesNo('Did the 6-digit MySubaru 2FA code arrive?', true);
      if (arrived) {
        break;
      }
      const retryReq = await prompt.askYesNo('Request again with a different contact method?', false);
      if (!retryReq) {
        throw new Error('Aborted because 2FA code was not received.');
      }
    }

    // ------------------------------------------------------------------
    // Step 3: Optional typo checks (non-6-digit and/or wrong 6-digit)
    // ------------------------------------------------------------------
    console.log('\n--- Step 3/5: Optional typo / retry preservation checks ---');
    if (await prompt.askYesNo('Test non-6-digit typo ("12345")? (0 MySubaru attempts used)', true)) {
      const step3a = await runBridgeRestart({
        twoFactorContactMethod: chosenMethod,
        twoFactorCode: '12345',
      });
      assert.equal(step3a.ok, false);
      assert.ok(
        step3a.logs.some((l) => l.level === 'error' && l.msg.includes('6 digits')),
        'Expected 6-digit validation error',
      );
      assert.ok(fs.existsSync(sessionFilePath), 'Expected 2fa-session.json preserved after 5-digit typo');
      console.log('✓ Non-6-digit typo rejected locally and preserved 2fa-session.json.');
    }

    if (
      await prompt.askYesNo(
        'Test wrong 6-digit code ("000000")? (uses 1 of Subaru\'s 3 OTP attempts)',
        false,
      )
    ) {
      const step3b = await runBridgeRestart({
        twoFactorContactMethod: chosenMethod,
        twoFactorCode: '000000',
      });
      assert.equal(step3b.ok, false);
      assert.ok(step3b.logs.some((l) => l.level === 'error'), 'Expected error on wrong 6-digit code');
      assert.ok(
        !step3b.logs.some((l) => l.msg.includes('Pre-connect 2FA verify fell back to fresh login')),
        'Wrong 6-digit code should NOT fall back to a fresh login',
      );
      assert.ok(fs.existsSync(sessionFilePath), 'Expected 2fa-session.json preserved for retry');
      console.log('✓ Wrong 6-digit code rejected cleanly without double-submission; session preserved.');
    }

    // ------------------------------------------------------------------
    // Step 4: Submit real 6-digit code in a brand-new process (Restart #2)
    // ------------------------------------------------------------------
    console.log('\n--- Step 4/5: Submit real 6-digit code (simulated Restart #2) ---');
    let verified = false;
    let usedFallback = false;
    let discoveredVehicles = [];

    while (!verified) {
      const code = await prompt.ask('Enter the 6-digit MySubaru verification code: ');
      const step4 = await runBridgeRestart(
        {
          twoFactorContactMethod: chosenMethod,
          twoFactorCode: code,
        },
        { discover: true },
      );

      if (step4.ok) {
        verified = true;
        usedFallback = step4.logs.some((l) =>
          l.msg.includes('Pre-connect 2FA verify fell back to fresh login'),
        );
        discoveredVehicles = step4.vehicles;
        assert.equal(
          fs.existsSync(sessionFilePath),
          false,
          'Expected 2fa-session.json to be deleted after successful registration',
        );
        assert.ok(
          step4.logs.some((l) => l.level === 'info' && l.msg.includes('clear the temporary 2FA fields')),
          'Expected info reminder to clear temporary 2FA fields',
        );
      } else {
        const retry = await prompt.askYesNo('Code was not accepted. Try entering the code again?', true);
        if (!retry) {
          throw new Error('2FA verification failed.');
        }
      }
    }

    console.log(
      usedFallback
        ? '✓ Step 4 passed via FALLBACK path (connect() -> submit_auth_code()).'
        : '✓ Step 4 passed via PRE-CONNECT persisted JSESSIONID path (no fallback needed)!',
    );
    console.log(`✓ Discovered ${discoveredVehicles.length} vehicle(s):`);
    for (const v of discoveredVehicles) {
      const redactedVin = v.vin ? `***${String(v.vin).slice(-4)}` : 'unknown';
      console.log(`  - ${v.name} (${v.model_year} ${v.model_name}, VIN ${redactedVin}, gen=${v.api_gen})`);
    }
    console.log('✓ Confirmed 2fa-session.json was deleted and no secrets/cookies appeared in logs.');

    // ------------------------------------------------------------------
    // Step 5: Post-registration restart with cleared 2FA fields (Restart #3)
    // ------------------------------------------------------------------
    console.log('\n--- Step 5/5: Post-registration restart (expect immediate connect, no 2FA) ---');
    const step5 = await runBridgeRestart({ twoFactorContactMethod: '', twoFactorCode: '' });
    assert.equal(step5.ok, true, 'Expected registered deviceId to connect immediately without 2FA');
    assert.equal(fs.existsSync(sessionFilePath), false);

    let registeredDeviceId = '(unknown)';
    if (fs.existsSync(stateFilePath)) {
      const cfg = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      registeredDeviceId = cfg.device_id;
    }

    console.log('\n==================================================================');
    console.log('  ALL LIVE 2FA VERIFICATION STEPS PASSED!                         ');
    console.log('==================================================================');
    console.log(`Registered throwaway device: "${deviceName}" (deviceId: ${registeredDeviceId})`);
    console.log(
      'Optional cleanup: remove this test device from MySubaru -> Authorized Devices.',
    );
  } catch (err) {
    console.error('\nLive 2FA verification failed:', err.message);
    process.exitCode = 1;
  } finally {
    prompt.close();
    cleanup();
  }
}

main();
