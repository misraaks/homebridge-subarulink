#!/usr/bin/env node
/**
 * Comprehensive End-to-End Local & Mocked Verification Suite for homebridge-subarulink.
 *
 * Tests:
 * 1. Real `.runtime/venv/bin/python` + `subarulink>=0.7.21` API signature & constant audit.
 * 2. Real `python/subaru_bridge.py` JSON-RPC framing, malformed payload handling, error reporting, and shutdown.
 * 3. Full `SubaruPythonBridge` <-> `subaru_bridge.py` integration using a realistic MockController:
 *    - CLI-compatible `subarulink.cfg` generation (`0600`, `default_vin`, `save_creds`, `remote_start_preset`)
 *    - 2FA workflows (`2fa_required`, case-insensitive `2fa_code_sent`, `two_factor_code` auto-submit)
 *    - `VehicleInfo["vehicle_status"]` extraction (doors, windows, locks, 0-value edge cases, °F -> °C fallback)
 *    - Remote commands (`lock`, `unlock` door modes, case-insensitive `remote_start` preset, `remote_stop`)
 *    - Concurrent non-blocking RPC execution (urgent `lock` finishes while slow `get_telemetry` is running)
 *    - Automatic daemon SIGKILL crash recovery (respawn + automatic re-`init` before next command)
 * 4. Homebridge v2.4.0 API registration & cached `PlatformAccessory` restart resilience
 *    (verifies zero duplicate UUID/subtype errors and stale service pruning).
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const VENV_PYTHON = path.join(PLUGIN_ROOT, '.runtime', 'venv', 'bin', 'python');
const BRIDGE_SCRIPT = path.join(PLUGIN_ROOT, 'python', 'subaru_bridge.py');

const require = createRequire(import.meta.url);
const { SubaruPythonBridge } = require(path.join(PLUGIN_ROOT, 'dist', 'pythonBridge.js'));
const { SubaruLinkPlatform } = require(path.join(PLUGIN_ROOT, 'dist', 'platform.js'));
const { SubaruVehicleAccessory } = require(path.join(PLUGIN_ROOT, 'dist', 'platformAccessory.js'));
const { formatLogError } = require(path.join(PLUGIN_ROOT, 'dist', 'settings.js'));
const pluginEntry = require(path.join(PLUGIN_ROOT, 'dist', 'index.js'));
const hbDistDir = path.dirname(require.resolve('homebridge'));
const { HomebridgeAPI } = require(path.join(hbDistDir, 'api.js'));

function createSilentLogger() {
  const logs = [];
  const push = (level) => (...args) => {
    logs.push({ level, msg: args.map(String).join(' ') });
  };
  const logger = Object.assign(push('info'), {
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
    success: push('info'),
    log: push('info'),
    logs,
  });
  return logger;
}

async function testUpstreamPackageSignatures() {
  console.log('1. Verifying isolated Python (>=3.14) & subarulink (>=0.7.21) upstream signatures...');
  assert.ok(fs.existsSync(VENV_PYTHON), `Missing venv python at ${VENV_PYTHON}`);

  const auditJson = execFileSync(
    VENV_PYTHON,
    [
      '-c',
      `
import inspect, json, sys, subarulink, subarulink.const as sc
from subarulink import Controller, controller

info = {
    "python_version": list(sys.version_info[:3]),
    "subarulink_version": subarulink.__version__,
    "init_params": list(inspect.signature(Controller.__init__).parameters.keys()),
    "unlock_params": list(inspect.signature(Controller.unlock).parameters.keys()),
    "remote_start_params": list(inspect.signature(Controller.remote_start).parameters.keys()),
    "request_auth_code_callable": callable(getattr(Controller, "request_auth_code", None)),
    "request_auth_code_params": list(inspect.signature(Controller.request_auth_code).parameters.keys()),
    "submit_auth_code_callable": callable(getattr(Controller, "submit_auth_code", None)),
    "submit_auth_code_params": list(inspect.signature(Controller.submit_auth_code).parameters.keys()),
    "has_device_registered": hasattr(Controller, "device_registered"),
    "has_contact_methods": hasattr(Controller, "contact_methods"),
    "api_server_keys": None,
    "vehicle_info_keys": list(controller.VehicleInfo.__annotations__.keys()),
    "vehicle_status_const": sc.VEHICLE_STATUS,
    "doors": {
        "fl": sc.DOOR_FRONT_LEFT_POSITION,
        "fr": sc.DOOR_FRONT_RIGHT_POSITION,
        "rl": sc.DOOR_REAR_LEFT_POSITION,
        "rr": sc.DOOR_REAR_RIGHT_POSITION,
        "boot": sc.DOOR_BOOT_POSITION,
        "hood": sc.DOOR_ENGINE_HOOD_POSITION,
    },
    "unlock_consts": {
        "all": sc.ALL_DOORS,
        "drivers": sc.DRIVERS_DOOR,
        "tailgate": sc.TAILGATE_DOOR,
    },
}
try:
    from subarulink._subaru_api.const import API_SERVER as _API_SERVER
    if isinstance(_API_SERVER, dict):
        info["api_server_keys"] = sorted(str(k) for k in _API_SERVER.keys())
except Exception:
    pass
print(json.dumps(info))
`,
    ],
    { encoding: 'utf8' },
  ).trim();

  const audit = JSON.parse(auditJson);
  assert.ok(
    audit.python_version[0] > 3 || (audit.python_version[0] === 3 && audit.python_version[1] >= 14),
    `Expected Python >= 3.14, got ${audit.python_version.join('.')}`,
  );
  assert.deepEqual(audit.init_params, [
    'self',
    'websession',
    'username',
    'password',
    'device_id',
    'pin',
    'device_name',
    'country',
    'update_interval',
    'fetch_interval',
  ]);
  assert.deepEqual(audit.unlock_params, ['self', 'vin', 'door']);
  assert.deepEqual(audit.remote_start_params, ['self', 'vin', 'preset_name']);
  assert.equal(audit.request_auth_code_callable, true);
  assert.ok(audit.request_auth_code_params.includes('contact_method'));
  assert.equal(audit.submit_auth_code_callable, true);
  assert.ok(audit.submit_auth_code_params.includes('code'));
  assert.equal(audit.has_device_registered, true);
  assert.equal(audit.has_contact_methods, true);
  if (audit.api_server_keys !== null) {
    assert.ok(audit.api_server_keys.includes('USA'), 'Expected USA in API_SERVER');
    assert.ok(audit.api_server_keys.includes('CAN'), 'Expected CAN in API_SERVER');
  }
  assert.equal(audit.vehicle_status_const, 'vehicle_status');
  assert.ok(audit.vehicle_info_keys.includes('vehicle_status'));
  console.log(
    `   ✓ Verified Python ${audit.python_version.join('.')} + subarulink v${audit.subarulink_version} API signatures & constants`,
  );
}

async function testBridgeHelpersUnit() {
  console.log('1b. Testing Python bridge contact-method resolution and 2FA session cookie helpers...');
  assert.ok(fs.existsSync(VENV_PYTHON), `Missing venv python at ${VENV_PYTHON}`);

  const pyScript = `
import asyncio
from http.cookies import SimpleCookie
import importlib.util
import json
import os
import stat
import tempfile
import time
import aiohttp
from yarl import URL

spec = importlib.util.spec_from_file_location("subaru_bridge_mod", ${JSON.stringify(BRIDGE_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. _default_api_host() unconditional checks
assert mod._default_api_host("USA") == "mobileapi.prod.subarucs.com"
assert mod._default_api_host("CAN") == "mobileapi.ca.prod.subarucs.com"
assert mod._default_api_host("ZZZ") == "mobileapi.prod.subarucs.com"

# 2. _resolve_contact_method() checks
daemon = mod.SubaruBridgeDaemon()

unmasked = {"userName": "driver@example.com", "phone": "555-555-1234"}
assert daemon._resolve_contact_method("userName", unmasked) == "userName"
assert daemon._resolve_contact_method("username", unmasked) == "userName"
assert daemon._resolve_contact_method("PHONE", unmasked) == "phone"
assert daemon._resolve_contact_method("driver@example.com", unmasked) == "userName"
assert daemon._resolve_contact_method("DRIVER@EXAMPLE.COM", unmasked) == "userName"
assert daemon._resolve_contact_method("555-555-1234", unmasked) == "phone"
assert daemon._resolve_contact_method("+1 (555) 555-1234", unmasked) == "phone"
assert daemon._resolve_contact_method("15555551234", unmasked) == "phone"
assert daemon._resolve_contact_method("email", unmasked) == "userName"
assert daemon._resolve_contact_method("e-mail", unmasked) == "userName"
assert daemon._resolve_contact_method("sms", unmasked) == "phone"
assert daemon._resolve_contact_method("text", unmasked) == "phone"

masked = {"userName": "u***@example.com", "phone": "***-***-1234"}
assert daemon._resolve_contact_method("user@example.com", masked) == "userName"
assert daemon._resolve_contact_method("+1 (555) 555-1234", masked) == "phone"
assert daemon._resolve_contact_method("555-555-1234", {"phone": "1-***-***-1234"}) == "phone"
assert daemon._resolve_contact_method("5555551234", {"phone": "XXX-XXX-1234"}) == "phone"

# Ordered alias priority: canonical userName/phone beat generic substring keys
priority_methods = {
    "altEmail": "alt@example.com",
    "userName": "primary@example.com",
    "mobileBackup": "555-000-0000",
    "phone": "555-555-1234",
}
assert daemon._resolve_contact_method("email", priority_methods) == "userName"
assert daemon._resolve_contact_method("sms", priority_methods) == "phone"

# None/blank values must not match aliases, keys, or "none"
with_none = {"userName": "u***@example.com", "phone": None, "blank": "   "}
assert daemon._resolve_contact_method("sms", with_none) is None
assert daemon._resolve_contact_method("phone", with_none) is None
assert daemon._resolve_contact_method("none", with_none) is None
assert daemon._resolve_contact_method("", with_none) is None
assert daemon._resolve_contact_method("other@different.org", masked) is None
assert daemon._resolve_contact_method("555-555-9999", masked) is None
assert daemon._resolve_contact_method("user@example.com", {"userName": "*@*"}) is None

# Ambiguous multi-matches must return None
assert daemon._resolve_contact_method("555-555-1234", {"phone1": "***-***-1234", "phone2": "XXX-XXX-1234"}) is None
assert daemon._resolve_contact_method("user@example.com", {"email1": "u***@example.com", "email2": "us***@example.com"}) is None

# 3. _save_pending_2fa_session() and _load_pending_2fa_session() with real aiohttp.ClientSession
async def run_cookie_tests():
    with tempfile.TemporaryDirectory(prefix="hb-subaru-cookie-test-") as td:
        session_file = os.path.join(td, "2fa-session.json")

        # 3a. Host-only cookie + unquoted wire encoding preservation + domain-scoped cookie round-trip
        async with aiohttp.ClientSession() as s1:
            d1 = mod.SubaruBridgeDaemon()
            d1.session = s1
            sc_host = SimpleCookie()
            sc_host.load("JSESSIONID=0000abc:node1=xyz; Path=/; Secure; HttpOnly")
            s1.cookie_jar.update_cookies(
                sc_host,
                response_url=URL("https://mobileapi.prod.subarucs.com/g2v33/login.json"),
            )
            sc_domain = SimpleCookie()
            sc_domain.load("SUBARU_WAF=waf_token_99; Domain=.subarucs.com; Path=/; Secure")
            s1.cookie_jar.update_cookies(
                sc_domain,
                response_url=URL("https://mobileapi.prod.subarucs.com/g2v33/login.json"),
            )
            saved = d1._save_pending_2fa_session(
                session_file,
                "Driver@Example.com",
                "USA",
                1719482051,
                {"userName": "u***@example.com", "phone": None},
            )
            assert saved is True
            assert os.path.exists(session_file)
            assert stat.S_IMODE(os.stat(session_file).st_mode) == 0o600
            with open(session_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            assert data["version"] == 1
            assert data["contact_methods"] == {"userName": "u***@example.com"}
            by_name = {c["name"]: c for c in data["cookies"]}
            assert by_name["JSESSIONID"]["host_only"] is True
            assert by_name["JSESSIONID"]["coded_value"] == "0000abc:node1=xyz"
            assert by_name["SUBARU_WAF"]["host_only"] is False

        async with aiohttp.ClientSession() as s2:
            d2 = mod.SubaruBridgeDaemon()
            d2.session = s2
            meta = d2._load_pending_2fa_session(session_file, "driver@example.com", "usa", 1719482051)
            assert meta == {"contact_methods": {"userName": "u***@example.com"}}

            ok_url = URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json")
            sub_url = URL("https://sub.mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json")
            other_url = URL("https://example.com/g2v33/twoStepAuthVerify.json")

            stored_s2 = {c.key: c for c in s2.cookie_jar}
            assert stored_s2["JSESSIONID"].coded_value == "0000abc:node1=xyz"

            ok_cookies = s2.cookie_jar.filter_cookies(ok_url)
            assert "JSESSIONID" in ok_cookies
            assert ok_cookies["JSESSIONID"].value == "0000abc:node1=xyz"
            assert "SUBARU_WAF" in ok_cookies
            assert ok_cookies["SUBARU_WAF"].value == "waf_token_99"

            sub_cookies = s2.cookie_jar.filter_cookies(sub_url)
            assert "JSESSIONID" not in sub_cookies, "Host-only JSESSIONID must not leak to subdomains"
            assert "SUBARU_WAF" in sub_cookies, "Domain-scoped cookie must match subdomains"

            other_cookies = s2.cookie_jar.filter_cookies(other_url)
            assert "JSESSIONID" not in other_cookies
            assert "SUBARU_WAF" not in other_cookies

        # 3b. CAN default host fallback when cookie has empty domain in JSON
        can_file = os.path.join(td, "2fa-can.json")
        with open(can_file, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "version": 1,
                    "username": "can@example.com",
                    "country": "CAN",
                    "device_id": 1719482052,
                    "created_at": time.time(),
                    "expires_at": time.time() + 600,
                    "contact_methods": {"userName": "c***@example.com"},
                    "cookies": [
                        {
                            "name": "JSESSIONID",
                            "value": "CAN_TOKEN",
                            "coded_value": "CAN_TOKEN",
                            "domain": "",
                            "host_only": True,
                            "path": "/",
                            "expires": "",
                            "max_age": "",
                            "secure": True,
                            "httponly": True,
                            "samesite": "",
                        }
                    ],
                },
                f,
            )
        async with aiohttp.ClientSession() as s_can:
            d_can = mod.SubaruBridgeDaemon()
            d_can.session = s_can
            assert d_can._load_pending_2fa_session(can_file, "can@example.com", "CAN", 1719482052) is not None
            can_cookies = s_can.cookie_jar.filter_cookies(
                URL("https://mobileapi.ca.prod.subarucs.com/g2v33/twoStepAuthVerify.json")
            )
            assert "JSESSIONID" in can_cookies and can_cookies["JSESSIONID"].value == "CAN_TOKEN"
            usa_cookies = s_can.cookie_jar.filter_cookies(
                URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json")
            )
            assert "JSESSIONID" not in usa_cookies

        # 3c. Expired, mismatched, corrupt, non-dict, and partial bad 2nd cookie -> None, empty jar, file deleted
        invalid_cases = [
            # expired
            json.dumps({
                "version": 1, "username": "u@e.com", "country": "USA", "device_id": 100,
                "created_at": time.time() - 3600, "expires_at": time.time() - 10,
                "contact_methods": {}, "cookies": [{"name": "JSESSIONID", "value": "X", "domain": "mobileapi.prod.subarucs.com", "host_only": True, "path": "/"}],
            }),
            # mismatched identity
            json.dumps({
                "version": 1, "username": "other@e.com", "country": "USA", "device_id": 100,
                "created_at": time.time(), "expires_at": time.time() + 600,
                "contact_methods": {}, "cookies": [{"name": "JSESSIONID", "value": "X", "domain": "mobileapi.prod.subarucs.com", "host_only": True, "path": "/"}],
            }),
            # corrupt JSON
            "{not valid json",
            # non-dict cookie entry
            json.dumps({
                "version": 1, "username": "u@e.com", "country": "USA", "device_id": 100,
                "created_at": time.time(), "expires_at": time.time() + 600,
                "contact_methods": {}, "cookies": ["bad"],
            }),
            # partial bad 2nd cookie (must abort cleanly without polluting cookie_jar)
            json.dumps({
                "version": 1, "username": "u@e.com", "country": "USA", "device_id": 100,
                "created_at": time.time(), "expires_at": time.time() + 600,
                "contact_methods": {}, "cookies": [
                    {"name": "JSESSIONID", "value": "GOOD", "domain": "mobileapi.prod.subarucs.com", "host_only": True, "path": "/"},
                    {"name": "BAD", "value": "X", "domain": "bad host/evil", "host_only": True, "path": "/"},
                ],
            }),
        ]
        for idx, raw_content in enumerate(invalid_cases):
            bad_file = os.path.join(td, f"bad-{idx}.json")
            with open(bad_file, "w", encoding="utf-8") as f:
                f.write(raw_content)
            async with aiohttp.ClientSession() as s_bad:
                d_bad = mod.SubaruBridgeDaemon()
                d_bad.session = s_bad
                res = d_bad._load_pending_2fa_session(bad_file, "u@e.com", "USA", 100)
                assert res is None, f"Expected None for invalid case {idx}"
                assert len(s_bad.cookie_jar) == 0, f"Expected empty cookie_jar for invalid case {idx}"
                assert not os.path.exists(bad_file), f"Expected file deleted for invalid case {idx}"

asyncio.run(run_cookie_tests())
print("OK")
`;

  const out = execFileSync(VENV_PYTHON, ['-c', pyScript], { encoding: 'utf8' }).trim();
  assert.equal(out, 'OK');
  console.log('   ✓ Contact-method resolution and 2FA session cookie helpers passed');
}

async function testRawJsonRpcFramingAndErrors() {
  console.log('2. Testing raw JSON-RPC framing, error handling, and clean shutdown...');
  const proc = spawn(VENV_PYTHON, ['-u', BRIDGE_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  let waiter = null;

  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        responses.push(JSON.parse(line));
        if (waiter) waiter();
      }
    }
  });

  const waitForCount = (n) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timed out waiting for ${n} responses`)), 5000);
      const check = () => {
        if (responses.length >= n) {
          clearTimeout(t);
          waiter = null;
          resolve();
        }
      };
      waiter = check;
      check();
    });

  // Malformed JSON, unknown method, uninitialized controller, then shutdown
  proc.stdin.write('not-valid-json\n');
  proc.stdin.write(JSON.stringify({ id: 10, method: 'non_existent_method', params: {} }) + '\n');
  proc.stdin.write(JSON.stringify({ id: 11, method: 'discover_vehicles', params: {} }) + '\n');
  await waitForCount(3);

  const errParse = responses.find((r) => r.id === null);
  assert.ok(errParse?.error?.includes('JSONDecodeError'), 'Expected JSONDecodeError on invalid JSON');

  const errUnknown = responses.find((r) => r.id === 10);
  assert.ok(errUnknown?.error?.includes('Unknown RPC method'));

  const errUninit = responses.find((r) => r.id === 11);
  assert.ok(errUninit?.error?.includes('Controller not initialized'));

  proc.stdin.write(JSON.stringify({ id: 12, method: 'shutdown', params: {} }) + '\n');
  await waitForCount(4);
  const resShutdown = responses.find((r) => r.id === 12);
  assert.deepEqual(resShutdown.result, { shutdown: true });

  const exitCode = await new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  assert.equal(exitCode, 0, 'Expected clean exit code 0 after shutdown RPC');
  console.log('   ✓ Raw JSON-RPC framing, error responses, and clean shutdown passed');
}

function writeMockSitecustomize(dirPath, stateLogPath) {
  const code = `
import asyncio
import datetime
import json
import os
import subarulink
import subarulink.const as sc
from yarl import URL

LOG_FILE = ${JSON.stringify(stateLogPath)}

def _record(event):
    items = []
    if os.path.exists(LOG_FILE):
        with open(LOG_FILE, "r", encoding="utf-8") as f:
            items = json.load(f)
    items.append(event)
    with open(LOG_FILE, "w", encoding="utf-8") as f:
        json.dump(items, f)

class MockController:
    def __init__(self, websession, username, password, device_id, pin, device_name, country="USA", update_interval=7200, fetch_interval=300):
        self._websession = websession
        self._username = username
        self._country = country
        self._pin = pin
        self._pin_invalid = False
        self._expired_simulated = False
        self._connect_called = False
        self._vehicles_loaded = False
        self.device_registered = username not in ("needs2fa@example.com", "fail2fareq@example.com")
        self.contact_methods = {
            "userName": "u***@example.com",
            "phone": "***-***-1234",
            "secondaryPhone": None,
        }
        _record({"type": "init", "username": username, "device_id": device_id, "pid": os.getpid()})

    async def connect(self):
        if os.environ.get("MOCK_NETWORK_OUTAGE") == "1":
            raise subarulink.SubaruException("aiohttp.ClientConnectionError")
        _record({"type": "connect"})
        self._connect_called = True
        if self._websession is not None:
            self._websession.cookie_jar.update_cookies(
                {"JSESSIONID": "SYNTHETIC_2FA_TOKEN_001"},
                response_url=URL("https://mobileapi.prod.subarucs.com/g2v33/login.json"),
            )
        if self.device_registered:
            self._vehicles_loaded = True
        return True

    async def request_auth_code(self, method):
        _record({"type": "request_2fa", "method": method})
        if self._username == "fail2fareq@example.com":
            return False
        return method in self.contact_methods and bool(self.contact_methods[method])

    async def submit_auth_code(self, code):
        if os.environ.get("MOCK_NETWORK_OUTAGE") == "1":
            raise subarulink.SubaruException("aiohttp.ClientConnectionError")
        jsess = None
        if self._websession is not None:
            cookies = self._websession.cookie_jar.filter_cookies(
                URL("https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json")
            )
            if cookies.get("JSESSIONID") is not None:
                jsess = cookies.get("JSESSIONID").value
        _record({
            "type": "submit_2fa",
            "code": code,
            "has_jsessionid": bool(jsess),
            "jsessionid": jsess,
            "connected_before": self._connect_called,
        })
        if os.environ.get("MOCK_STALE_2FA_SESSION") == "1" and not self._connect_called:
            raise subarulink.SubaruException(
                "HTTP 401: Session expired "
                "RequestInfo(url=URL('https://mobileapi.prod.subarucs.com/g2v33/twoStepAuthVerify.json'), headers={'Cookie': 'JSESSIONID=SYNTHETIC_2FA_TOKEN_001'})"
            )
        if code == "654321":
            self.device_registered = True
            return True
        return False

    def get_vehicles(self):
        return ["JF2BTANC0R0000001", "JF2GTAPC0P0000002"] if self._vehicles_loaded else []

    def vin_to_name(self, vin):
        return "Outback XT" if vin.endswith("1") else "Crosstrek PHEV"

    def get_model_year(self, vin):
        return "2025" if vin.endswith("1") else "2024"

    def get_model_name(self, vin):
        return "Outback" if vin.endswith("1") else "Crosstrek Hybrid"

    def get_api_gen(self, vin):
        return "g3" if vin.endswith("1") else "g2"

    def get_ev_status(self, vin):
        return vin.endswith("2")

    def get_remote_status(self, vin):
        return True

    def get_res_status(self, vin):
        return True

    def get_safety_status(self, vin):
        return True

    def get_subscription_status(self, vin):
        return True

    def has_tpms(self, vin):
        return True

    def has_sunroof(self, vin):
        return True

    async def list_climate_preset_names(self, vin):
        return ["Full Heat", "Full Cool", "Auto", "Winter Defrost"]

    async def fetch(self, vin, force=False):
        if vin == "JF2EXPIRED0000003" and not self._expired_simulated:
            self._expired_simulated = True
            raise subarulink.SubaruException(
                "HTTP 401: <!DOCTYPE html><html><body><h1>Oops!</h1></body></html> "
                "RequestInfo(url=URL('https://mobileapi.prod.subarucs.com/g2v33/validateSession.json'), headers={'Cookie': 'JSESSIONID=SECRET'})"
            )
        if vin == "JF2PERM4010000004":
            raise subarulink.SubaruException(
                "HTTP 401: <!DOCTYPE html><html><body><h1>Oops! We can't seem to find the page you're looking for.</h1></body></html> "
                "RequestInfo(url=URL('https://mobileapi.prod.subarucs.com/g2v33/validateSession.json'), headers={'Cookie': 'JSESSIONID=SECRET'})"
            )
        if os.environ.get("MOCK_SLOW_FETCH") == "1" and not force:
            await asyncio.sleep(0.35)
        return True

    async def update(self, vin, force=False):
        return True

    async def get_data(self, vin):
        return {
            "model_year": self.get_model_year(vin),
            "model_name": self.get_model_name(vin),
            "vehicle_name": self.vin_to_name(vin),
            "vehicle_status": {
                sc.ODOMETER: 0 if vin.endswith("2") else 12450,
                sc.DIST_TO_EMPTY: 0 if vin.endswith("2") else 310,
                sc.AVG_FUEL_CONSUMPTION: "16383" if vin.endswith("2") else 27.4,
                sc.VEHICLE_STATE: sc.IGNITION_OFF,
                sc.DOOR_FRONT_LEFT_POSITION: sc.DOOR_OPEN,
                sc.DOOR_FRONT_RIGHT_POSITION: sc.DOOR_CLOSED,
                sc.DOOR_REAR_LEFT_POSITION: sc.DOOR_CLOSED,
                sc.DOOR_REAR_RIGHT_POSITION: sc.DOOR_CLOSED,
                sc.DOOR_BOOT_POSITION: sc.DOOR_CLOSED,
                sc.DOOR_ENGINE_HOOD_POSITION: sc.NOT_EQUIPPED,
                sc.WINDOW_FRONT_LEFT_STATUS: sc.WINDOW_CLOSED,
                sc.WINDOW_SUNROOF_STATUS: sc.SUNROOF_TILT,
                sc.WINDOW_REAR_LEFT_STATUS: sc.WINDOW_UNKNOWN,
                sc.LOCK_FRONT_LEFT_STATUS: sc.LOCK_UNLOCKED if vin.endswith("1") else sc.LOCK_LOCKED,
                sc.LOCK_FRONT_RIGHT_STATUS: sc.LOCK_LOCKED,
                sc.EV_STATE_OF_CHARGE_PERCENT: 0.0 if vin.endswith("2") else None,
                sc.EV_CHARGER_STATE_TYPE: sc.CHARGING if vin.endswith("2") else None,
                sc.TIMESTAMP: datetime.datetime(2026, 10, 29, 12, 0, tzinfo=datetime.UTC),
            },
        }

    def get_raw_data(self, vin):
        return {
            "condition": {
                "data": {
                    "result": {
                        "externalTempFahrenheit": 68.0,
                        "batteryVoltage": "12.6",
                    }
                }
            }
        }

    def invalid_pin_entered(self):
        return self._pin_invalid

    def update_saved_pin(self, new_pin):
        self._pin = new_pin
        self._pin_invalid = False
        return True

    async def lock(self, vin):
        _record({"type": "cmd", "cmd": "lock", "vin": vin})
        return True

    async def unlock(self, vin, door=sc.ALL_DOORS):
        _record({"type": "cmd", "cmd": "unlock", "vin": vin, "door": door})
        return door in sc.VALID_DOORS

    async def remote_start(self, vin, preset_name):
        _record({"type": "cmd", "cmd": "remote_start", "vin": vin, "preset": preset_name})
        return preset_name in ["Full Heat", "Full Cool", "Auto", "Winter Defrost"]

    async def remote_stop(self, vin):
        _record({"type": "cmd", "cmd": "remote_stop", "vin": vin})
        return True

    async def horn(self, vin):
        return True

    async def horn_stop(self, vin):
        return True

    async def lights(self, vin):
        return True

    async def lights_stop(self, vin):
        return True

    async def charge_start(self, vin):
        return True

subarulink.Controller = MockController
`;
  fs.writeFileSync(path.join(dirPath, 'sitecustomize.py'), code, 'utf8');
}

async function testBridgeLifecycleConcurrencyAndCrashRecovery() {
  console.log('3. Testing SubaruPythonBridge telemetry, commands, 2FA, concurrency, and SIGKILL crash recovery...');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-subarulink-test-'));
  const logPath = path.join(tmpDir, 'events.json');
  writeMockSitecustomize(tmpDir, logPath);

  const mockEnv = {
    PYTHONPATH: tmpDir,
    MOCK_SLOW_FETCH: '1',
  };

  try {
    // 3.0 Verify default paths live 100% inside Homebridge storagePath (Verified Plugin requirement)
    const defaultPathCheck = new SubaruPythonBridge(
      createSilentLogger(),
      { platform: 'SubaruLink', name: 'SubaruLink' },
      tmpDir,
    );
    assert.equal(defaultPathCheck.runtimeDir, path.join(tmpDir, 'subarulink', '.runtime'));
    assert.equal(defaultPathCheck.stateFilePath, path.join(tmpDir, 'subarulink', 'subarulink.cfg'));
    assert.equal(
      defaultPathCheck.twoFactorSessionFilePath,
      path.join(tmpDir, 'subarulink', '2fa-session.json'),
    );
    assert.equal(
      defaultPathCheck.venvPythonPath,
      path.join(tmpDir, 'subarulink', '.runtime', 'venv', 'bin', 'python'),
    );

    const sessionFilePath = path.join(tmpDir, 'subarulink', '2fa-session.json');
    const stateFilePath = path.join(tmpDir, 'subarulink', 'subarulink.cfg');
    const readEvents = () => (fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : []);
    const reset2faState = (loggerObj) => {
      fs.rmSync(sessionFilePath, { force: true });
      fs.rmSync(stateFilePath, { force: true });
      fs.rmSync(logPath, { force: true });
      loggerObj.logs.length = 0;
    };

    // 3a. Comprehensive 2FA regression flows
    const logger2fa = createSilentLogger();

    // 3a.1 Unmatched contact method must fail cleanly (error log, no "code sent", no 2fa-session.json, no null method advertised)
    reset2faState(logger2fa);
    const bridgeInvalidMethod = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'not-a-valid-option',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridgeInvalidMethod.start(), false);
    await bridgeInvalidMethod.stop();
    assert.ok(
      logger2fa.logs.some((l) => l.level === 'error' && l.msg.includes('not-a-valid-option')),
      'Expected error log for unmatched contact method',
    );
    assert.ok(
      !logger2fa.logs.some((l) => l.msg.includes('verification code sent')),
      'Must never log code sent when contact method is unmatched',
    );
    assert.ok(
      !logger2fa.logs.some((l) => l.msg.includes('secondaryPhone')),
      'Null/blank contact methods must never be advertised in logs',
    );
    assert.equal(fs.existsSync(sessionFilePath), false, 'Must not write 2fa-session.json on unmatched method');

    // 3a.2 Upstream request_auth_code() -> False must fail cleanly (error log, no "code sent", no 2fa-session.json)
    reset2faState(logger2fa);
    const bridgeReqRejected = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'fail2fareq@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'email',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridgeReqRejected.start(), false);
    await bridgeReqRejected.stop();
    assert.ok(
      logger2fa.logs.some((l) => l.level === 'error' && l.msg.includes('rejected')),
      'Expected error log when request_auth_code() returns False',
    );
    assert.ok(
      !logger2fa.logs.some((l) => l.msg.includes('verification code sent')),
      'Must never log code sent when request_auth_code() returns False',
    );
    assert.equal(fs.existsSync(sessionFilePath), false, 'Must not write 2fa-session.json on rejected request');

    // 3a.3 Masked value resolution -> session persistence (0600) -> non-6-digit & wrong-code retry -> pre-connect happy path
    reset2faState(logger2fa);
    const bridge2faReq = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'user@example.com', // masked email match -> 'userName'
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridge2faReq.start(), false, 'Expected start() to return false while waiting for 2FA code');
    await bridge2faReq.stop();
    assert.ok(
      logger2fa.logs.some((l) => l.level === 'warn' && l.msg.includes('sent via "userName"')),
      'Expected code sent warning via resolved "userName"',
    );
    assert.ok(fs.existsSync(sessionFilePath), 'Expected 2fa-session.json to be created');
    assert.equal(fs.statSync(sessionFilePath).mode & 0o777, 0o600, 'Expected 0600 perms on 2fa-session.json');
    const savedSession = JSON.parse(fs.readFileSync(sessionFilePath, 'utf8'));
    assert.equal(savedSession.cookies[0].name, 'JSESSIONID');

    // Restart with non-6-digit code ("12345"): 0 submit_2fa, 0 connect, session preserved
    fs.rmSync(logPath, { force: true });
    logger2fa.logs.length = 0;
    const bridgeNon6Digit = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'user@example.com',
        twoFactorCode: '12345',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridgeNon6Digit.start(), false);
    await bridgeNon6Digit.stop();
    const non6Events = readEvents();
    assert.equal(non6Events.filter((e) => e.type === 'submit_2fa').length, 0);
    assert.equal(non6Events.filter((e) => e.type === 'connect').length, 0);
    assert.ok(logger2fa.logs.some((l) => l.level === 'error' && l.msg.includes('6 digits')));
    assert.ok(fs.existsSync(sessionFilePath), 'Non-6-digit typo must preserve 2fa-session.json');

    // Restart with wrong 6-digit code ("000000"): 1 submit_2fa (pre-connect, with JSESSIONID), 0 connect, session preserved
    fs.rmSync(logPath, { force: true });
    logger2fa.logs.length = 0;
    const bridgeWrongCode = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'user@example.com',
        twoFactorCode: '000000',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridgeWrongCode.start(), false);
    await bridgeWrongCode.stop();
    const wrongEvents = readEvents();
    const wrongSubmits = wrongEvents.filter((e) => e.type === 'submit_2fa');
    assert.equal(wrongSubmits.length, 1, 'Wrong 6-digit code must not double-submit');
    assert.equal(wrongSubmits[0].connected_before, false);
    assert.equal(wrongSubmits[0].has_jsessionid, true);
    assert.equal(wrongEvents.filter((e) => e.type === 'connect').length, 0, 'Wrong code must not trigger fresh connect');
    assert.ok(logger2fa.logs.some((l) => l.level === 'error' && l.msg.includes('rejected')));
    assert.ok(fs.existsSync(sessionFilePath), 'Wrong 6-digit code must preserve 2fa-session.json for retry');

    // Restart with valid 6-digit code ("654321"): pre-connect succeeds with restored JSESSIONID -> connect loads vehicles -> session deleted
    fs.rmSync(logPath, { force: true });
    logger2fa.logs.length = 0;
    const bridge2faSubmit = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'user@example.com',
        twoFactorCode: '654321',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridge2faSubmit.start(), true, 'Expected start() to return true when valid 2FA code is submitted');
    const post2faVehicles = await bridge2faSubmit.discoverVehicles();
    assert.equal(post2faVehicles.length, 2, 'Expected connect() after pre-connect 2FA to populate vehicles');
    await bridge2faSubmit.stop();
    const okEvents = readEvents();
    const okSubmitIdx = okEvents.findIndex((e) => e.type === 'submit_2fa');
    const okConnectIdx = okEvents.findIndex((e) => e.type === 'connect');
    assert.ok(okSubmitIdx >= 0 && okConnectIdx > okSubmitIdx, 'Expected submit_2fa before connect');
    assert.equal(okEvents[okSubmitIdx].connected_before, false);
    assert.equal(okEvents[okSubmitIdx].jsessionid, 'SYNTHETIC_2FA_TOKEN_001');
    assert.equal(fs.existsSync(sessionFilePath), false, 'Expected 2fa-session.json deleted after success');
    assert.ok(
      logger2fa.logs.some((l) => l.level === 'info' && l.msg.includes('clear the temporary 2FA fields')),
      'Expected info reminder to clear temporary 2FA fields',
    );
    assert.ok(
      !logger2fa.logs.some((l) => l.msg.includes('SYNTHETIC_2FA_TOKEN_001')),
      'Cookie values must never appear in Homebridge logs',
    );

    // 3a.4 Startup network outage preservation (MOCK_NETWORK_OUTAGE=1) & stale session fallback (MOCK_STALE_2FA_SESSION=1)
    reset2faState(logger2fa);
    const bridgeOutageReq = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'sms',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridgeOutageReq.start(), false);
    await bridgeOutageReq.stop();
    assert.ok(fs.existsSync(sessionFilePath));

    const bridgeOutageFail = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorCode: '654321',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: { ...mockEnv, MOCK_NETWORK_OUTAGE: '1' } },
    );
    assert.equal(await bridgeOutageFail.start(), false);
    await bridgeOutageFail.stop();
    assert.ok(fs.existsSync(sessionFilePath), 'Startup outage failing connect() must preserve 2fa-session.json');

    const bridgeOutageRecover = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorCode: '654321',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridgeOutageRecover.start(), true);
    await bridgeOutageRecover.stop();
    assert.equal(fs.existsSync(sessionFilePath), false);

    // Stale 401 session fallback -> connect() clears deferred 2fa-session.json -> fallback submit_auth_code succeeds
    reset2faState(logger2fa);
    const bridgeStaleReq = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorContactMethod: 'userName',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    assert.equal(await bridgeStaleReq.start(), false);
    await bridgeStaleReq.stop();
    assert.ok(fs.existsSync(sessionFilePath));

    logger2fa.logs.length = 0;
    const bridgeStaleFallback = new SubaruPythonBridge(
      logger2fa,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        twoFactorCode: '654321',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: { ...mockEnv, MOCK_STALE_2FA_SESSION: '1' } },
    );
    assert.equal(await bridgeStaleFallback.start(), true, 'Expected fallback connect() -> submit_auth_code() to succeed');
    const fallbackVehicles = await bridgeStaleFallback.discoverVehicles();
    assert.equal(fallbackVehicles.length, 2, 'Expected vehicles loaded after fallback 2FA');
    await bridgeStaleFallback.stop();
    assert.equal(fs.existsSync(sessionFilePath), false, 'Expected 2fa-session.json deleted after fallback');
    assert.ok(
      !logger2fa.logs.some((l) => l.msg.includes('SYNTHETIC_2FA_TOKEN_001')),
      'Sanitized fallback logs must never contain JSESSIONID',
    );

    // 3a.5 Raw JSON-RPC test for request_2fa / submit_2fa (used by scripts/interactive-auth.mjs)
    reset2faState(logger2fa);
    {
      const rawProc = spawn(VENV_PYTHON, ['-u', BRIDGE_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...mockEnv },
      });
      const rpcResponses = [];
      let rpcBuf = '';
      let rpcWaiter = null;
      rawProc.stdout.on('data', (chunk) => {
        rpcBuf += chunk.toString('utf8');
        let idx;
        while ((idx = rpcBuf.indexOf('\n')) >= 0) {
          const line = rpcBuf.slice(0, idx).trim();
          rpcBuf = rpcBuf.slice(idx + 1);
          if (line) {
            rpcResponses.push(JSON.parse(line));
            if (rpcWaiter) rpcWaiter();
          }
        }
      });
      const sendRawRpc = (id, method, params) => {
        const targetCount = rpcResponses.length + 1;
        rawProc.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`Raw RPC ${method} timed out`)), 10000);
          const check = () => {
            if (rpcResponses.length >= targetCount) {
              clearTimeout(t);
              rpcWaiter = null;
              resolve(rpcResponses[rpcResponses.length - 1]);
            }
          };
          rpcWaiter = check;
          check();
        });
      };

      const rInit = await sendRawRpc(1, 'init', {
        username: 'needs2fa@example.com',
        password: 'secret',
        pin: '1234',
        state_file: stateFilePath,
        two_factor_session_file: sessionFilePath,
      });
      assert.equal(rInit.result.status, '2fa_required');
      assert.equal(rInit.result.contact_methods.secondaryPhone, undefined);

      fs.writeFileSync(sessionFilePath, '{"dummy":true}', { mode: 0o600 });
      const rBadMethod = await sendRawRpc(2, 'request_2fa', { contact_method: 'not-a-valid-option' });
      assert.equal(rBadMethod.result.success, false);
      assert.ok(rBadMethod.result.message.includes('not-a-valid-option'));
      assert.equal(fs.existsSync(sessionFilePath), false, 'Failed request_2fa must clear stale 2fa-session.json');

      fs.writeFileSync(sessionFilePath, '{"dummy":true}', { mode: 0o600 });
      const rSms = await sendRawRpc(3, 'request_2fa', { contact_method: 'sms' });
      assert.equal(rSms.result.success, true);
      assert.equal(rSms.result.contact_method, 'phone');
      assert.equal(rSms.result.destination, '***-***-1234');

      const rBadCode = await sendRawRpc(4, 'submit_2fa', { code: '123' });
      assert.equal(rBadCode.result.success, false);
      assert.ok(rBadCode.result.message.includes('6 digits'));

      const rGoodCode = await sendRawRpc(5, 'submit_2fa', { code: '654321' });
      assert.equal(rGoodCode.result.success, true);
      assert.equal(rGoodCode.result.device_registered, true);
      assert.equal(fs.existsSync(sessionFilePath), false, 'Successful submit_2fa must delete 2fa-session.json');

      await sendRawRpc(6, 'shutdown', {});
      await new Promise((resolve) => rawProc.on('exit', resolve));
    }

    // Remove state files from 2FA tests so Step 3b verifies automatic deviceId generation + persistence from scratch
    fs.rmSync(stateFilePath, { force: true });
    fs.rmSync(sessionFilePath, { force: true });

    // 3b. Standard session + CLI config parity + telemetry + commands + concurrency + crash recovery
    const logger = createSilentLogger();
    const bridge = new SubaruPythonBridge(
      logger,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'driver@example.com',
        password: 'secret',
        pin: '1234',
        country: 'USA',
        deviceName: 'homebridge-pi5',
        vin: 'jf2btanc0r0000001',
        defaultPreset: 'Full Heat',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );

    const started = await bridge.start();
    assert.equal(started, true);

    // Check CLI-compatible subarulink.cfg
    const cfgPath = path.join(tmpDir, 'subarulink', 'subarulink.cfg');
    assert.ok(fs.existsSync(cfgPath), 'Expected subarulink.cfg to be written');
    const cfgStat = fs.statSync(cfgPath);
    assert.equal(cfgStat.mode & 0o777, 0o600, 'Expected 0600 permissions on subarulink.cfg');
    const cfgData = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.ok(
      Number.isInteger(cfgData.device_id) && cfgData.device_id > 1700000000,
      'Expected auto-generated persistent integer device_id',
    );
    assert.equal(cfgData.default_vin, 'JF2BTANC0R0000001');
    assert.equal(cfgData.save_creds, 'Y');
    assert.equal(cfgData.remote_start_preset, 'Full Heat');

    // Verify a second SubaruPythonBridge instance reuses the persisted device_id from subarulink.cfg
    const bridgeReloadCheck = new SubaruPythonBridge(
      logger,
      {
        platform: 'SubaruLink',
        name: 'SubaruLink',
        username: 'driver@example.com',
        password: 'secret',
        pin: '1234',
      },
      tmpDir,
      { venvPythonPath: VENV_PYTHON, env: mockEnv },
    );
    await bridgeReloadCheck.start();
    const cfgDataReloaded = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(
      cfgDataReloaded.device_id,
      cfgData.device_id,
      'Expected auto-generated device_id to persist across restarts',
    );
    await bridgeReloadCheck.stop();

    const vehicles = await bridge.discoverVehicles();
    assert.equal(vehicles.length, 2);
    assert.equal(vehicles[0].name, 'Outback XT');
    assert.equal(vehicles[1].is_ev, true);

    // Check Outback telemetry (doors, windows, locks, °F -> °C conversion, NOT_EQUIPPED hood filtered)
    const t1 = await bridge.getTelemetry('JF2BTANC0R0000001', { force: true });
    assert.equal(t1.odometer, 12450);
    assert.equal(t1.doors.front_left_door, 'OPEN');
    assert.equal(t1.doors.front_right_door, 'CLOSED');
    assert.equal(t1.doors.hood, undefined, 'NOT_EQUIPPED hood must be omitted');
    assert.equal(t1.windows.front_left_window, 'CLOSE');
    assert.equal(t1.windows.sunroof, 'TILT');
    assert.equal(t1.windows.rear_left_window, undefined, 'UNKNOWN window must be omitted');
    assert.equal(t1.locks.front_left_lock, 'UNLOCKED');
    assert.equal(t1.external_temp, 20.0, 'Expected 68°F converted to 20.0°C');
    assert.equal(t1.battery_voltage, 12.6);

    // Check PHEV zero-value edge cases & BAD_SENSOR_VALUES ("16383") filtering
    const t2 = await bridge.getTelemetry('JF2GTAPC0P0000002', { force: true });
    assert.equal(t2.odometer, 0, 'Odometer 0 must be preserved as 0, not null');
    assert.equal(t2.dist_to_empty, 0, 'DTE 0 must be preserved as 0, not null');
    assert.equal(t2.ev_charge_percent, 0, 'EV charge 0% must be preserved as 0, not null');
    assert.equal(t2.avg_fuel, null, 'Sentinel 16383 must be filtered out as null');

    // Concurrency test: start slow background poll (350ms) and immediately fire urgent lock command
    const t0 = Date.now();
    const slowPollPromise = bridge.getTelemetry('JF2BTANC0R0000001', { wake: false, force: false });
    await new Promise((r) => setTimeout(r, 20));
    const lockOk = await bridge.executeCommand('JF2BTANC0R0000001', 'lock');
    const lockElapsed = Date.now() - t0;
    assert.equal(lockOk, true);
    assert.ok(
      lockElapsed < 250,
      `Expected urgent lock command to finish concurrently (<250ms), took ${lockElapsed}ms`,
    );
    await slowPollPromise;

    // Test case-insensitive preset matching and door unlock constants
    assert.equal(
      await bridge.executeCommand('JF2BTANC0R0000001', 'remote_start', { preset: 'winter defrost' }),
      true,
    );
    assert.equal(
      await bridge.executeCommand('JF2BTANC0R0000001', 'unlock', { door: 'DRIVERS_DOOR' }),
      true,
    );

    // Test transient HTTP 401 session expiry auto-reconnect & HTML/cookie sanitization in Python bridge
    const recoveredTelemetry = await bridge.getTelemetry('JF2EXPIRED0000003', { force: true });
    assert.equal(recoveredTelemetry.vin, 'JF2EXPIRED0000003', 'Expected auto-reconnect retry to succeed on transient HTTP 401');
    await assert.rejects(
      () => bridge.getTelemetry('JF2PERM4010000004', { force: true }),
      (err) => {
        assert.ok(!err.message.includes('<!DOCTYPE'), 'Python bridge error must strip HTML body');
        assert.ok(!err.message.includes('JSESSIONID'), 'Python bridge error must strip session cookies');
        assert.ok(err.message.includes('/g2v33/validateSession.json'), 'Python bridge error should include endpoint path');
        return true;
      },
    );

    // Crash recovery test: SIGKILL the underlying Python daemon and immediately run executeCommand
    const eventsBeforeKill = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    const initCountBefore = eventsBeforeKill.filter((e) => e.type === 'init').length;
    assert.ok(bridge.proc && bridge.proc.pid, 'Expected active Python child process');
    bridge.proc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 60));

    const postCrashOk = await bridge.executeCommand('JF2BTANC0R0000001', 'remote_stop');
    assert.equal(postCrashOk, true, 'Expected command after daemon crash to auto-respawn, re-init, and succeed');

    const eventsAfterKill = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    const initCountAfter = eventsAfterKill.filter((e) => e.type === 'init').length;
    assert.equal(initCountAfter, initCountBefore + 1, 'Expected automatic init RPC after daemon crash');

    await bridge.stop();
    console.log('   ✓ Bridge 2FA, CLI config sync, telemetry, concurrency, and SIGKILL crash recovery passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testHomebridgeV2CachedAccessoryRestart() {
  console.log('4. Testing Homebridge v2.4.0 API registration & cached PlatformAccessory restart...');
  const hapWarnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => {
    const line = args.map(String).join(' ');
    if (line.includes('HAP-NodeJS WARNING')) {
      hapWarnings.push(line);
    }
    origWarn(...args);
  };

  try {
    const api = new HomebridgeAPI();
    const initializer = typeof pluginEntry === 'function' ? pluginEntry : pluginEntry.default;
    assert.equal(typeof initializer, 'function', 'Plugin entrypoint must export initializer function');
    initializer(api);

    const logger = createSilentLogger();
    const baseConfig = {
      platform: 'SubaruLink',
      name: 'SubaruLink',
      defaultPreset: 'Full Heat',
      additionalPresets: ['Full Cool', 'Auto', 'Morning (Warm)!'],
      exposeTailgateUnlockSwitch: true,
      exposeLightsSwitch: true,
      exposeHornSwitch: true,
      exposeLocateSwitch: true,
      exposeDoorWindowSensors: true,
    };

    // Instantiate platform without credentials so it doesn't auto-launch daemon on didFinishLaunching
    const platform = new SubaruLinkPlatform(logger, baseConfig, api);

    const mockTelemetry = {
      vin: 'JF2GTAPC0P0000002',
      odometer: 8500,
      external_temp: 18.5,
      ev_charge_percent: 82,
      ev_charger_state: 'CHARGING',
      doors: {
        front_left_door: 'OPEN',
        front_right_door: 'CLOSED',
      },
      windows: {
        front_left_window: 'CLOSE',
        sunroof: 'TILT',
      },
      locks: {
        front_left_lock: 'UNLOCKED',
        front_right_lock: 'LOCKED',
      },
      raw: {},
    };

    platform.bridge = {
      hasActiveCommand: () => false,
      getTelemetry: async () => mockTelemetry,
      executeCommand: async () => true,
    };

    const vehicle = {
      vin: 'JF2GTAPC0P0000002',
      name: 'Crosstrek PHEV',
      model_year: '2024',
      model_name: 'Crosstrek Hybrid',
      api_gen: 'g2',
      is_ev: true,
      has_remote: true,
      has_res: true,
      has_safety: true,
      has_subscription: true,
      has_tpms: true,
      has_sunroof: true,
      climate_presets: ['Full Heat', 'Full Cool', 'Auto'],
    };

    const uuid = api.hap.uuid.generate(`subarulink-${vehicle.vin}`);
    const accessory = new api.platformAccessory(vehicle.name, uuid);

    // Boot #1: Fresh accessory
    const handler1 = new SubaruVehicleAccessory(platform, accessory, vehicle);
    await handler1.refreshTelemetry({ force: true });
    accessory._associatedHAPAccessory.validateAccessory(false);

    const { Service, Characteristic } = api.hap;
    assert.equal(
      accessory
        .getServiceById(Service.ContactSensor, 'sensor-front_left_door')
        .getCharacteristic(Characteristic.ContactSensorState).value,
      Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.ContactSensor, 'sensor-front_left_window')
        .getCharacteristic(Characteristic.ContactSensorState).value,
      Characteristic.ContactSensorState.CONTACT_DETECTED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.ContactSensor, 'sensor-sunroof')
        .getCharacteristic(Characteristic.ContactSensorState).value,
      Characteristic.ContactSensorState.CONTACT_NOT_DETECTED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.LockMechanism, 'lock-doors')
        .getCharacteristic(Characteristic.LockCurrentState).value,
      Characteristic.LockCurrentState.UNSECURED,
    );
    assert.equal(
      accessory
        .getServiceById(Service.TemperatureSensor, 'ext-temp')
        .getCharacteristic(Characteristic.CurrentTemperature).value,
      18.5,
    );
    assert.equal(
      accessory
        .getServiceById(Service.Battery, 'ev-battery')
        .getCharacteristic(Characteristic.BatteryLevel).value,
      82,
    );
    handler1.dispose();

    // Boot #2: Simulated Homebridge restart with cached accessory AND modified config
    platform.config.defaultPreset = 'Winter Defrost';
    platform.config.additionalPresets = ['Full Cool']; // 'Auto' and 'Morning (Warm)!' removed!
    platform.config.exposeHornSwitch = false; // Horn disabled!

    const handler2 = new SubaruVehicleAccessory(platform, accessory, vehicle);
    accessory._associatedHAPAccessory.validateAccessory(false);

    assert.equal(
      accessory.getServiceById(Service.Switch, 'remote-start-auto'),
      undefined,
      'Removed additionalPreset switch should be pruned from cached accessory',
    );
    assert.equal(
      accessory.getServiceById(Service.Switch, 'remote-start-morning-warm'),
      undefined,
      'Removed custom preset switch should be pruned from cached accessory',
    );
    assert.equal(
      accessory.getServiceById(Service.Switch, 'panic-horn'),
      undefined,
      'Disabled horn switch should be pruned from cached accessory',
    );
    assert.equal(
      accessory
        .getServiceById(Service.Switch, 'remote-start-primary')
        .getCharacteristic(Characteristic.ConfiguredName).value,
      'Crosstrek PHEV Remote Start - Winter Defrost',
    );
    assert.deepEqual(hapWarnings, [], `Unexpected HAP-NodeJS warnings: ${hapWarnings.join('; ')}`);

    // Verify HTML / RequestInfo sanitization & transient poll failure suppression
    const rawHtmlErr = `SubaruException: HTTP 401: <!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN">\n<html><head><title>AdminPortal</title></head><body><h1>Oops! We can't seem to find the page you're looking for.</h1></body></html>\nRequestInfo(url=URL('https://mobileapi.prod.subarucs.com/g2v33/validateSession.json'), method='GET', headers=<CIMultiDictProxy('Cookie': 'JSESSIONID=SECRET123')>)`;
    const sanitized = formatLogError(new Error(rawHtmlErr));
    assert.ok(!sanitized.includes('\n'), 'Sanitized log error must be single-line');
    assert.ok(!sanitized.includes('JSESSIONID'), 'Sanitized log error must strip session cookies');
    assert.ok(!sanitized.includes('<!DOCTYPE'), 'Sanitized log error must strip HTML markup');
    assert.ok(sanitized.includes('/g2v33/validateSession.json'), 'Sanitized log error should preserve endpoint path');

    // Regression test for CodeQL js/incomplete-multi-character-sanitization (nested/unclosed angle brackets)
    const nestedHtmlErr =
      'HTTP 502: <html><body><h1>502 <scrip<script>t>alert(1)</script> Bad <script Gateway</h1></body></html>';
    const sanitizedNested = formatLogError(new Error(nestedHtmlErr));
    assert.ok(!sanitizedNested.includes('<'), 'Sanitized log error must not leave "<" from nested/unclosed tags');
    assert.ok(!sanitizedNested.includes('>'), 'Sanitized log error must not leave ">" from nested/unclosed tags');
    assert.ok(!sanitizedNested.toLowerCase().includes('<script'), 'Sanitized log error must not contain <script');
    assert.ok(sanitizedNested.includes('502'), 'Sanitized log error should retain readable status summary');

    logger.logs.length = 0;
    platform.bridge.getTelemetry = async () => {
      throw new Error(rawHtmlErr);
    };
    await handler2.refreshTelemetry({ wake: false, force: false }); // failure #1 -> debug only
    await handler2.refreshTelemetry({ wake: false, force: false }); // failure #2 -> debug only
    assert.equal(
      logger.logs.filter((l) => l.level === 'warn').length,
      0,
      'First 2 transient background poll failures should log at debug, not warn',
    );
    await handler2.refreshTelemetry({ wake: false, force: false }); // failure #3 -> single concise warn
    const warns = logger.logs.filter((l) => l.level === 'warn');
    assert.equal(warns.length, 1, 'Expected 1 warn on 3rd consecutive poll failure');
    assert.ok(!warns[0].msg.includes('JSESSIONID') && !warns[0].msg.includes('\n'));

    handler2.dispose();
    console.log('   ✓ Homebridge v2.4.0 cached PlatformAccessory restart, HAP name validation & log hygiene passed');
  } finally {
    console.warn = origWarn;
  }
}

async function main() {
  console.log('==============================================================');
  console.log('  homebridge-subarulink End-to-End Verification Smoke Suite   ');
  console.log('==============================================================');
  await testUpstreamPackageSignatures();
  await testBridgeHelpersUnit();
  await testRawJsonRpcFramingAndErrors();
  await testBridgeLifecycleConcurrencyAndCrashRecovery();
  await testHomebridgeV2CachedAccessoryRestart();
  console.log('==============================================================');
  console.log('  ALL SMOKE & INTEGRATION TESTS PASSED!                       ');
  console.log('==============================================================');
}

main().catch((err) => {
  console.error('\nSMOKE TEST FAILED:', err);
  process.exitCode = 1;
});
