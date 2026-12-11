#!/usr/bin/env python3
"""
Persistent JSON-RPC over stdio bridge for G-Two/subarulink (>= 0.7.21).

Maintains a single asynchronous aiohttp.ClientSession and subarulink.Controller
instance so Homebridge can execute commands (`remote_start`, `remote_stop`, `lock`,
`unlock`, `horn`, `horn_stop`, `lights`, `lights_stop`, `charge_start`, `fetch`,
`update`) and query telemetry and climate presets concurrently without paying a
cold login handshake penalty on every HomeKit interaction.
"""

import asyncio
import datetime
from http.cookies import CookieError, SimpleCookie
import json
import os
import re
import secrets
import sys
import time
import traceback
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

import aiohttp
import subarulink
from subarulink import Controller, SubaruException
import subarulink.const as sc
from yarl import URL

DEFAULT_API_HOSTS: Dict[str, str] = {
    "USA": "mobileapi.prod.subarucs.com",
    "CAN": "mobileapi.ca.prod.subarucs.com",
}
try:
    from subarulink._subaru_api.const import API_SERVER as _SUBARU_API_SERVER
except Exception:
    _SUBARU_API_SERVER = {}

PENDING_2FA_SESSION_FILENAME = "2fa-session.json"
PENDING_2FA_SESSION_TTL_SECONDS = 1800
PENDING_2FA_SESSION_VERSION = 1


BAD_BINARY_VALUES: Set[str] = {
    str(v).upper()
    for v in getattr(sc, "BAD_BINARY_SENSOR_VALUES", ["UNKNOWN", "NOT_EQUIPPED"])
    if v is not None
} | {"UNKNOWN", "NOT_EQUIPPED", "NONE", ""}

BAD_NUMERIC_STRINGS: Set[str] = {
    str(v)
    for v in getattr(sc, "BAD_SENSOR_VALUES", ["16383", "65535", "32767"])
    if v is not None
} | {"UNKNOWN", "NOT_EQUIPPED", "NONE", ""}


def _first_valid(*candidates: Any) -> Any:
    """Return the first non-None candidate that is not a sentinel error value (preserving 0 / 0.0)."""
    for val in candidates:
        if val is None:
            continue
        if isinstance(val, str) and val.strip().upper() in BAD_NUMERIC_STRINGS:
            continue
        if val in getattr(sc, "BAD_SENSOR_VALUES", []):
            continue
        return val
    return None


def _to_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def _strip_html_markup(text: str) -> str:
    """Repeatedly strip HTML tags and remove any remaining angle brackets."""
    current = text
    while True:
        updated = re.sub(r"<[^>]*>", " ", current)
        if updated == current:
            break
        current = updated
    return re.sub(r"[<>]", "", current)


def _sanitize_error_message(raw_msg: str) -> str:
    """
    Strips multi-line HTML error pages, aiohttp RequestInfo dumps (which may contain
    session cookies/headers), and collapses whitespace into a concise single-line message.
    """
    if not raw_msg:
        return "Unknown error"

    msg = raw_msg
    # Extract endpoint path from RequestInfo before stripping it
    endpoint = ""
    req_idx = msg.find("RequestInfo(")
    if req_idx != -1:
        url_match = re.search(r"url=URL\('https?://[^/]+(/[^']*)'\)", msg[req_idx:])
        if url_match:
            endpoint = url_match.group(1)
        msg = msg[:req_idx]

    # Strip HTML documents or tags (e.g., MySubaru 401/502/503 AdminPortal pages)
    if "<!DOCTYPE" in msg.upper() or "<html" in msg.lower():
        h1_match = re.search(r"<h1[^>]*>(.*?)</h1>", msg, flags=re.IGNORECASE | re.DOTALL)
        title_match = re.search(r"<title[^>]*>(.*?)</title>", msg, flags=re.IGNORECASE | re.DOTALL)
        summary = ""
        if h1_match:
            summary = re.sub(r"\s+", " ", _strip_html_markup(h1_match.group(1))).strip()
        elif title_match:
            summary = re.sub(r"\s+", " ", _strip_html_markup(title_match.group(1))).strip()

        prefix = re.split(r"<!DOCTYPE|<html", msg, maxsplit=1, flags=re.IGNORECASE)[0].strip().rstrip(":")
        if summary:
            msg = f"{prefix} ({summary})" if prefix else summary
        else:
            msg = f"{prefix} (HTML error response)" if prefix else "HTML error response"

    msg = re.sub(r"\s+", " ", msg).strip().rstrip(":")
    if endpoint:
        msg = f"{msg} [{endpoint}]"
    if len(msg) > 220:
        msg = msg[:217] + "..."
    return msg or "Unknown error"


def _default_api_host(country: str) -> str:
    """Resolve the default MySubaru API hostname for a country code."""
    key = str(country or "USA").strip().upper()
    raw = (
        (_SUBARU_API_SERVER.get(key) if isinstance(_SUBARU_API_SERVER, dict) else None)
        or DEFAULT_API_HOSTS.get(key)
        or DEFAULT_API_HOSTS["USA"]
    )
    host = str(raw).strip()
    if host.startswith("https://"):
        host = host[len("https://"):]
    elif host.startswith("http://"):
        host = host[len("http://"):]
    return host.rstrip("/") or DEFAULT_API_HOSTS["USA"]


def _usable_contact_methods(methods: Any) -> Dict[str, str]:
    """Filter contact_methods to usable non-empty string entries."""
    if not isinstance(methods, dict):
        return {}
    usable: Dict[str, str] = {}
    for k, v in methods.items():
        if v is None:
            continue
        val = str(v).strip()
        if val:
            usable[str(k)] = val
    return usable


def _normalize_phone_digits(digits: str) -> str:
    """Normalize North American 11-digit numbers starting with country code 1 to 10 digits."""
    if len(digits) == 11 and digits.startswith("1"):
        return digits[1:]
    return digits


def _masked_segment_matches(
    pattern: str,
    candidate: str,
    require_literal: bool = False,
) -> bool:
    """Match a candidate string against a wildcard '*' masked pattern segment."""
    parts = re.split(r"\*+", pattern)
    if require_literal and not any(parts):
        return False
    regex = ".*".join(re.escape(seg) for seg in parts)
    return re.fullmatch(regex, candidate) is not None


def _is_transient_auth_or_gateway_error(exc: BaseException) -> bool:
    raw = str(exc).upper()
    return any(
        token in raw
        for token in (
            "HTTP 401",
            "HTTP 403",
            "HTTP 500",
            "HTTP 502",
            "HTTP 503",
            "HTTP 504",
            "VALIDATESESSION",
            "SESSION",
        )
    )


class SubaruBridgeDaemon:
    def __init__(self) -> None:
        self.session: Optional[aiohttp.ClientSession] = None
        self.ctrl: Optional[Controller] = None
        self.config: Dict[str, Any] = {}
        self.connected: bool = False
        self._init_lock = asyncio.Lock()

    def _serialize_value(self, val: Any) -> Any:
        if isinstance(val, (datetime.datetime, datetime.date)):
            return val.isoformat()
        if isinstance(val, dict):
            return {str(k): self._serialize_value(v) for k, v in val.items()}
        if isinstance(val, (list, tuple, set, frozenset)):
            return [self._serialize_value(v) for v in val]
        if hasattr(val, "__dict__"):
            return {
                k: self._serialize_value(v)
                for k, v in vars(val).items()
                if not k.startswith("_")
            }
        return val

    def _resolve_contact_method(self, requested: str, methods: Dict[str, Any]) -> Optional[str]:
        """
        Deterministically resolve user-provided 2FA contact input to a canonical
        MySubaru contact method key (`userName`, `phone`, etc.).

        Priority order:
        1. Exact key match (among usable non-empty contact methods)
        2. Case-insensitive key match
        3. Exact / case-insensitive value match
        4. Normalized phone-digit match (unmasked, then masked trailing digits)
        5. Masked email match (requiring a literal domain anchor)
        6. Ordered common aliases (`email`/`e-mail`/`mail`, `sms`/`text`/`phone`/...)
        7. Unmatched or ambiguous -> None
        """
        req = str(requested or "").strip()
        usable = _usable_contact_methods(methods)
        if not req or not usable:
            return None

        req_lower = req.lower()
        non_empty_items = list(usable.items())

        # Step 1: Exact key match
        if req in usable:
            return req

        # Step 2: Case-insensitive key match
        for key in usable:
            if key.lower() == req_lower:
                return key

        # Step 3: Exact / case-insensitive value match
        val_matches = [k for k, v in non_empty_items if v.lower() == req_lower]
        if len(val_matches) == 1:
            return val_matches[0]
        if len(val_matches) > 1:
            return None

        # Step 4: Normalized phone-digit & masked phone match (only when '@' not in req)
        if "@" not in req:
            req_digits = re.sub(r"\D", "", req)
            req_norm = _normalize_phone_digits(req_digits)
            if len(req_norm) >= 7:
                # 4a: Unmasked phone digits
                unmasked_matches = [
                    k
                    for k, v in non_empty_items
                    if "@" not in v
                    and "*" not in v
                    and not re.search(r"[xX]{2,}", v)
                    and _normalize_phone_digits(re.sub(r"\D", "", v)) == req_norm
                ]
                if len(unmasked_matches) == 1:
                    return unmasked_matches[0]
                if len(unmasked_matches) > 1:
                    return None

                # 4b: Masked phone trailing digits (e.g. ***-***-1234, 1-***-***-1234, XXX-XXX-1234)
                masked_phone_matches = []
                for k, v in non_empty_items:
                    if "@" in v:
                        continue
                    if "*" not in v and not re.search(r"[xX]{2,}", v):
                        continue
                    m = re.search(r"(\d{4,})$", v)
                    if m and req_digits.endswith(m.group(1)):
                        masked_phone_matches.append(k)
                if len(masked_phone_matches) == 1:
                    return masked_phone_matches[0]
                if len(masked_phone_matches) > 1:
                    return None

        # Step 5: Masked email match (only when '@' in req)
        if "@" in req_lower:
            req_parts = req_lower.split("@")
            if len(req_parts) == 2 and all(req_parts):
                masked_email_matches = []
                for k, v in non_empty_items:
                    if "@" not in v or "*" not in v:
                        continue
                    val_parts = v.lower().split("@")
                    if len(val_parts) != 2 or not all(val_parts):
                        continue
                    if _masked_segment_matches(
                        val_parts[0], req_parts[0], require_literal=False
                    ) and _masked_segment_matches(
                        val_parts[1], req_parts[1], require_literal=True
                    ):
                        masked_email_matches.append(k)
                if len(masked_email_matches) == 1:
                    return masked_email_matches[0]
                if len(masked_email_matches) > 1:
                    return None

        # Step 6: Ordered common aliases (strictly against usable non-empty entries)
        if req_lower in {"email", "e-mail", "mail"}:
            passes = (
                [k for k, _ in non_empty_items if k.lower() == "username"],
                [k for k, _ in non_empty_items if "email" in k.lower() or "mail" in k.lower()],
                [k for k, v in non_empty_items if "@" in v],
            )
            for matches in passes:
                if len(matches) == 1:
                    return matches[0]
                if len(matches) > 1:
                    return None

        if req_lower in {"sms", "text", "phone", "mobile", "cell", "telephone", "tel"}:
            passes = (
                [k for k, _ in non_empty_items if k.lower() == "phone"],
                [
                    k
                    for k, _ in non_empty_items
                    if any(tok in k.lower() for tok in ("phone", "sms", "mobile"))
                ],
            )
            for matches in passes:
                if len(matches) == 1:
                    return matches[0]
                if len(matches) > 1:
                    return None

        # Step 7: Unmatched
        return None

    def _resolve_2fa_session_file(self, params: Dict[str, Any]) -> Optional[str]:
        explicit = str(params.get("two_factor_session_file") or "").strip()
        if explicit:
            return explicit
        state_file = str(params.get("state_file") or "").strip()
        if state_file:
            return os.path.join(os.path.dirname(state_file), PENDING_2FA_SESSION_FILENAME)
        return None

    def _clear_pending_2fa_session(self, session_file: Optional[str]) -> None:
        if not session_file:
            return
        try:
            os.unlink(session_file)
        except FileNotFoundError:
            pass
        except OSError as exc:
            sys.stderr.write(
                f"[subaru_bridge] Could not remove pending 2FA session file: {_sanitize_error_message(str(exc))}\n"
            )

    def _save_pending_2fa_session(
        self,
        session_file: Optional[str],
        username: str,
        country: str,
        device_id: int,
        contact_methods: Dict[str, Any],
    ) -> bool:
        if not session_file or not self.session:
            return False

        cookies: List[Dict[str, Any]] = []
        for cookie in self.session.cookie_jar:
            raw_domain = str(cookie["domain"] or "").strip()
            domain = raw_domain.lstrip(".") or _default_api_host(country)
            raw_path = str(cookie["path"] or "").strip()
            norm_path = raw_path if raw_path.startswith("/") else (f"/{raw_path}" if raw_path else "/")

            if not raw_domain:
                host_only = True
            elif raw_domain.startswith("."):
                host_only = False
            else:
                try:
                    sub_cookies = self.session.cookie_jar.filter_cookies(
                        URL(f"https://sub.{domain}{norm_path}")
                    )
                    host_only = not (
                        cookie.key in sub_cookies
                        and sub_cookies[cookie.key].value == cookie.value
                    )
                except ValueError:
                    host_only = True

            cookies.append(
                {
                    "name": str(cookie.key),
                    "value": str(cookie.value),
                    "coded_value": str(cookie.coded_value),
                    "domain": domain,
                    "host_only": bool(host_only),
                    "path": norm_path,
                    "expires": str(cookie["expires"] or ""),
                    "max_age": str(cookie["max-age"] or ""),
                    "secure": bool(cookie["secure"]),
                    "httponly": bool(cookie["httponly"]),
                    "samesite": str(cookie["samesite"] or ""),
                }
            )

        if not cookies:
            self._clear_pending_2fa_session(session_file)
            return False

        now = time.time()
        payload: Dict[str, Any] = {
            "version": PENDING_2FA_SESSION_VERSION,
            "username": username.strip(),
            "country": country.upper(),
            "device_id": int(device_id),
            "created_at": now,
            "expires_at": now + PENDING_2FA_SESSION_TTL_SECONDS,
            "contact_methods": _usable_contact_methods(contact_methods),
            "cookies": cookies,
        }

        tmp_path: Optional[str] = None
        try:
            parent = os.path.dirname(session_file)
            if parent:
                os.makedirs(parent, exist_ok=True)
            tmp_path = f"{session_file}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
            fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, session_file)
            return True
        except (OSError, TypeError, ValueError) as exc:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            self._clear_pending_2fa_session(session_file)
            sys.stderr.write(
                f"[subaru_bridge] Could not persist pending 2FA session: {type(exc).__name__}\n"
            )
            return False

    def _load_pending_2fa_session(
        self,
        session_file: Optional[str],
        username: str,
        country: str,
        device_id: int,
    ) -> Optional[Dict[str, Any]]:
        if not session_file or not self.session or not os.path.exists(session_file):
            return None

        try:
            with open(session_file, "r", encoding="utf-8") as f:
                payload = json.load(f)

            if not isinstance(payload, dict):
                raise ValueError("Pending 2FA session payload must be an object")
            if payload.get("version") != PENDING_2FA_SESSION_VERSION:
                raise ValueError("Unsupported pending 2FA session version")

            expires_at = float(payload["expires_at"])
            if expires_at <= time.time():
                raise ValueError("Pending 2FA session expired")

            if (
                str(payload.get("username") or "").strip().lower() != username.strip().lower()
                or str(payload.get("country") or "").strip().upper() != country.upper()
                or int(payload["device_id"]) != int(device_id)
            ):
                raise ValueError("Pending 2FA session identity mismatch")

            raw_cookies = payload.get("cookies")
            if not isinstance(raw_cookies, list) or not raw_cookies:
                raise ValueError("Pending 2FA session has no cookies")

            pending_updates: List[Tuple[SimpleCookie, URL]] = []
            for entry in raw_cookies:
                if not isinstance(entry, dict):
                    raise ValueError("Invalid cookie entry")
                name = entry.get("name")
                value = entry.get("value")
                if not isinstance(name, str) or not name or not isinstance(value, str):
                    raise ValueError("Cookie entry missing valid name/value")

                host = str(entry.get("domain") or "").strip().lstrip(".") or _default_api_host(country)
                if not host or any(ch.isspace() or ch in "/?#@\\" for ch in host):
                    raise ValueError("Invalid cookie host")

                raw_path = str(entry.get("path") or "").strip()
                path = raw_path if raw_path.startswith("/") else (f"/{raw_path}" if raw_path else "/")

                jar_cookie: SimpleCookie = SimpleCookie()
                jar_cookie[name] = value
                morsel = jar_cookie[name]

                coded_val = entry.get("coded_value")
                if (
                    isinstance(coded_val, str)
                    and coded_val
                    and not any(ch in coded_val for ch in ("\r", "\n", ";"))
                ):
                    morsel.set(name, value, coded_val)

                morsel["path"] = path
                if entry.get("host_only") is False:
                    morsel["domain"] = f".{host}"

                expires_val = entry.get("expires")
                if isinstance(expires_val, str) and expires_val:
                    morsel["expires"] = expires_val
                max_age_val = entry.get("max_age")
                if isinstance(max_age_val, str) and max_age_val:
                    morsel["max-age"] = max_age_val
                samesite_val = entry.get("samesite")
                if isinstance(samesite_val, str) and samesite_val:
                    morsel["samesite"] = samesite_val

                if bool(entry.get("secure")):
                    morsel["secure"] = True
                if bool(entry.get("httponly")):
                    morsel["httponly"] = True

                pending_updates.append((jar_cookie, URL(f"https://{host}{path}")))

            for jar_cookie, resp_url in pending_updates:
                self.session.cookie_jar.update_cookies(jar_cookie, response_url=resp_url)

            if len(pending_updates) == 0 or len(self.session.cookie_jar) == 0:
                raise ValueError("All persisted cookies expired")

            return {
                "contact_methods": _usable_contact_methods(payload.get("contact_methods")),
            }
        except (OSError, ValueError, TypeError, KeyError, CookieError):
            self.session.cookie_jar.clear()
            self._clear_pending_2fa_session(session_file)
            return None

    async def init_controller(self, params: Dict[str, Any]) -> Dict[str, Any]:
        async with self._init_lock:
            self.connected = False
            if self.session and not self.session.closed:
                await self.session.close()

            self.config = params
            username = str(params["username"])
            password = str(params["password"])
            pin = str(params.get("pin", ""))
            device_id = int(params.get("device_id", 1719482051))
            device_name = str(params.get("device_name", "homebridge-subarulink"))
            country = str(params.get("country", sc.COUNTRY_USA)).upper()
            fetch_interval = max(60, int(params.get("fetch_interval", 900)))
            update_interval = max(300, int(params.get("update_interval", 7200)))
            configured_vin = str(params.get("vin") or "").strip().upper()
            default_preset = str(params.get("default_preset") or "").strip()
            pkg_version = getattr(subarulink, "__version__", "0.7.21")

            # Persist CLI-compatible subarulink.cfg in Homebridge storage (matches subarulink/app/cli.py)
            state_file = params.get("state_file")
            if state_file:
                os.makedirs(os.path.dirname(state_file), exist_ok=True)
                cfg_payload: Dict[str, Any] = {
                    "country": country,
                    "username": username,
                    "password": password,
                    "pin": pin,
                    "device_id": device_id,
                    "device_name": device_name,
                    "save_creds": "Y",
                }
                if configured_vin:
                    cfg_payload["default_vin"] = configured_vin
                if default_preset:
                    cfg_payload["remote_start_preset"] = default_preset
                try:
                    with open(state_file, "w", encoding="utf-8") as f:
                        json.dump(cfg_payload, f, indent=2)
                    os.chmod(state_file, 0o600)
                except Exception as exc:
                    sys.stderr.write(f"[subaru_bridge] Could not write state file: {exc}\n")

            self.session = aiohttp.ClientSession()
            self.ctrl = Controller(
                self.session,
                username=username,
                password=password,
                device_id=device_id,
                pin=pin,
                device_name=device_name,
                country=country,
                update_interval=update_interval,
                fetch_interval=fetch_interval,
            )

            two_fa_code = str(params.get("two_factor_code") or "").strip()
            two_fa_method = str(params.get("two_factor_contact_method") or "").strip()
            session_file = self._resolve_2fa_session_file(params)
            defer_clear_session = False

            # Pre-connect 2FA verification using persisted session cookies (JSESSIONID)
            if two_fa_code:
                pending_meta = self._load_pending_2fa_session(
                    session_file, username, country, device_id
                )
                if pending_meta is not None:
                    saved_contacts = pending_meta.get("contact_methods") or {}
                    if not re.fullmatch(r"[0-9]{6}", two_fa_code):
                        self.session.cookie_jar.clear()
                        return {
                            "status": "2fa_failed",
                            "device_registered": False,
                            "contact_methods": saved_contacts,
                            "message": "2FA verification code must be 6 digits.",
                        }

                    pre_connect_ok: Optional[bool] = None
                    try:
                        pre_connect_ok = await self.ctrl.submit_auth_code(two_fa_code)
                    except Exception as exc:
                        sys.stderr.write(
                            f"[subaru_bridge] Pre-connect 2FA verify fell back to fresh login: "
                            f"{type(exc).__name__}: {_sanitize_error_message(str(exc))}\n"
                        )
                        self.session.cookie_jar.clear()
                        defer_clear_session = True

                    if pre_connect_ok is True:
                        self._clear_pending_2fa_session(session_file)
                        if not self.ctrl.get_vehicles():
                            connected = await self.ctrl.connect()
                        else:
                            connected = True
                        self.connected = bool(connected)
                        return {
                            "status": "connected" if self.connected else "failed",
                            "device_registered": True,
                            "version": pkg_version,
                            "message": "2FA code accepted and device registered!",
                        }
                    if pre_connect_ok is False:
                        return {
                            "status": "2fa_failed",
                            "device_registered": False,
                            "contact_methods": saved_contacts,
                            "message": "Submitted 2FA code was rejected by MySubaru.",
                        }

            connected = await self.ctrl.connect()
            if defer_clear_session:
                self._clear_pending_2fa_session(session_file)

            if not getattr(self.ctrl, "device_registered", True):
                contact_methods = _usable_contact_methods(
                    getattr(self.ctrl, "contact_methods", {}) or {}
                )

                if two_fa_code:
                    if not re.fullmatch(r"[0-9]{6}", two_fa_code):
                        return {
                            "status": "2fa_failed",
                            "device_registered": False,
                            "contact_methods": contact_methods,
                            "message": "2FA verification code must be 6 digits.",
                        }

                    fail_msg = "Submitted 2FA code was rejected by MySubaru."
                    try:
                        ok = await self.ctrl.submit_auth_code(two_fa_code)
                    except (SubaruException, aiohttp.ClientError) as exc:
                        ok = False
                        fail_msg = f"Failed to submit 2FA verification code: {_sanitize_error_message(str(exc))}"

                    if ok:
                        self._clear_pending_2fa_session(session_file)
                        if not self.ctrl.get_vehicles():
                            connected = await self.ctrl.connect()
                        else:
                            connected = True
                        self.connected = bool(connected)
                        return {
                            "status": "connected" if self.connected else "failed",
                            "device_registered": True,
                            "version": pkg_version,
                            "message": "2FA code accepted and device registered!",
                        }
                    return {
                        "status": "2fa_failed",
                        "device_registered": False,
                        "contact_methods": contact_methods,
                        "message": fail_msg,
                    }

                if two_fa_method:
                    resolved_method = self._resolve_contact_method(two_fa_method, contact_methods)
                    if not resolved_method:
                        self._clear_pending_2fa_session(session_file)
                        return {
                            "status": "2fa_request_failed",
                            "device_registered": False,
                            "contact_methods": contact_methods,
                            "requested_method": two_fa_method,
                            "request_success": False,
                            "message": f'Invalid or ambiguous 2FA contact method "{two_fa_method}".',
                        }

                    try:
                        req_ok = await self.ctrl.request_auth_code(resolved_method)
                    except (SubaruException, aiohttp.ClientError) as exc:
                        self._clear_pending_2fa_session(session_file)
                        clean_err = _sanitize_error_message(str(exc))
                        return {
                            "status": "2fa_request_failed",
                            "device_registered": False,
                            "contact_methods": contact_methods,
                            "requested_method": resolved_method,
                            "request_success": False,
                            "message": f'Failed to request 2FA verification code via "{resolved_method}": {clean_err}',
                        }

                    if req_ok:
                        session_saved = self._save_pending_2fa_session(
                            session_file, username, country, device_id, contact_methods
                        )
                        return {
                            "status": "2fa_code_sent",
                            "device_registered": False,
                            "contact_methods": contact_methods,
                            "requested_method": resolved_method,
                            "requested_destination": str(contact_methods.get(resolved_method) or ""),
                            "request_success": True,
                            "session_persisted": bool(session_saved),
                        }

                    self._clear_pending_2fa_session(session_file)
                    return {
                        "status": "2fa_request_failed",
                        "device_registered": False,
                        "contact_methods": contact_methods,
                        "requested_method": resolved_method,
                        "request_success": False,
                        "message": f'MySubaru rejected the 2FA verification code request for "{resolved_method}".',
                    }

                self._clear_pending_2fa_session(session_file)
                return {
                    "status": "2fa_required",
                    "device_registered": False,
                    "contact_methods": contact_methods,
                }

            self._clear_pending_2fa_session(session_file)
            self.connected = bool(connected)
            return {
                "status": "connected" if self.connected else "failed",
                "device_registered": True,
                "version": pkg_version,
            }

    async def request_2fa(self, params: Dict[str, Any]) -> Dict[str, Any]:
        if not self.ctrl:
            raise RuntimeError("Controller not initialized")
        contact_methods = _usable_contact_methods(getattr(self.ctrl, "contact_methods", {}) or {})
        raw_method = str(params.get("contact_method") or "").strip()
        session_file = self._resolve_2fa_session_file(self.config)
        method = self._resolve_contact_method(raw_method, contact_methods)
        if not method:
            self._clear_pending_2fa_session(session_file)
            return {
                "success": False,
                "contact_method": raw_method,
                "contact_methods": contact_methods,
                "message": f'Invalid or ambiguous 2FA contact method "{raw_method}".',
            }

        try:
            ok = await self.ctrl.request_auth_code(method)
        except (SubaruException, aiohttp.ClientError) as exc:
            self._clear_pending_2fa_session(session_file)
            return {
                "success": False,
                "contact_method": method,
                "contact_methods": contact_methods,
                "message": f'Failed to request 2FA verification code via "{method}": {_sanitize_error_message(str(exc))}',
            }

        if ok:
            return {
                "success": True,
                "contact_method": method,
                "destination": str(contact_methods.get(method) or ""),
                "contact_methods": contact_methods,
            }

        self._clear_pending_2fa_session(session_file)
        return {
            "success": False,
            "contact_method": method,
            "contact_methods": contact_methods,
            "message": f'MySubaru rejected the 2FA verification code request for "{method}".',
        }

    async def submit_2fa(self, params: Dict[str, Any]) -> Dict[str, Any]:
        if not self.ctrl:
            raise RuntimeError("Controller not initialized")
        code = str(params.get("code") or "").strip()
        if not re.fullmatch(r"[0-9]{6}", code):
            return {
                "success": False,
                "device_registered": False,
                "message": "2FA verification code must be 6 digits.",
            }

        try:
            ok = await self.ctrl.submit_auth_code(code)
        except (SubaruException, aiohttp.ClientError) as exc:
            return {
                "success": False,
                "device_registered": False,
                "message": f"Failed to submit 2FA verification code: {_sanitize_error_message(str(exc))}",
            }

        if ok:
            self._clear_pending_2fa_session(self._resolve_2fa_session_file(self.config))
            if not self.ctrl.get_vehicles():
                connected = await self.ctrl.connect()
            else:
                connected = True
            self.connected = bool(connected)
            return {
                "success": True,
                "device_registered": bool(getattr(self.ctrl, "device_registered", True)),
            }

        return {
            "success": False,
            "device_registered": False,
            "message": "Submitted 2FA code was rejected by MySubaru.",
        }

    async def discover_vehicles(self, _params: Dict[str, Any]) -> Dict[str, Any]:
        if not self.ctrl:
            raise RuntimeError("Controller not initialized")
        vins = self.ctrl.get_vehicles()
        vehicles = []
        for vin in vins:
            has_res = bool(self.ctrl.get_res_status(vin))
            is_ev = bool(self.ctrl.get_ev_status(vin))
            presets = []
            if has_res or is_ev:
                try:
                    presets = await self.ctrl.list_climate_preset_names(vin) or []
                except Exception:
                    presets = ["Full Heat", "Full Cool", "Auto"]

            vehicles.append(
                {
                    "vin": vin,
                    "name": self.ctrl.vin_to_name(vin) or f"Subaru {vin[-6:]}",
                    "model_year": str(self.ctrl.get_model_year(vin) or "2024"),
                    "model_name": str(self.ctrl.get_model_name(vin) or "Subaru"),
                    "api_gen": str(self.ctrl.get_api_gen(vin) or "g2"),
                    "is_ev": is_ev,
                    "has_remote": bool(self.ctrl.get_remote_status(vin)),
                    "has_res": has_res,
                    "has_safety": bool(self.ctrl.get_safety_status(vin)),
                    "has_subscription": bool(self.ctrl.get_subscription_status(vin)),
                    "has_tpms": bool(self.ctrl.has_tpms(vin)),
                    "has_sunroof": bool(self.ctrl.has_sunroof(vin)),
                    "climate_presets": presets,
                }
            )
        return {"vehicles": vehicles}

    def _extract_raw_fallbacks(self, vin: str) -> Dict[str, Optional[float]]:
        """
        Inspects Controller.get_raw_data(vin) for optional fields (exterior temperature in °C,
        12V battery voltage) in case a vehicle generation or API payload includes them.
        Note: subarulink 0.7.21 removed EXTERNAL_TEMP and BATTERY_VOLTAGE from parsed VehicleInfo.
        """
        result: Dict[str, Optional[float]] = {"external_temp_c": None, "battery_voltage": None}
        if not self.ctrl or not hasattr(self.ctrl, "get_raw_data"):
            return result
        try:
            raw_api = self.ctrl.get_raw_data(vin) or {}
        except Exception:
            return result

        cond_res = ((raw_api.get("condition") or {}).get("data") or {}).get("result") or {}
        vs_data = (raw_api.get("vehicleStatus") or {}).get("data") or {}

        temp_c = _to_float(_first_valid(cond_res.get("externalTemp"), vs_data.get("externalTemp")))
        if temp_c is None:
            temp_f = _to_float(
                _first_valid(
                    cond_res.get("externalTempFahrenheit"),
                    vs_data.get("externalTempFahrenheit"),
                )
            )
            if temp_f is not None and -80.0 <= temp_f <= 160.0:
                temp_c = round((temp_f - 32.0) * 5.0 / 9.0, 1)

        if temp_c is not None and temp_c != -64.0 and -60.0 <= temp_c <= 85.0:
            result["external_temp_c"] = round(temp_c, 1)

        batt_v = _to_float(
            _first_valid(cond_res.get("batteryVoltage"), vs_data.get("batteryVoltage"))
        )
        if batt_v is not None and 5.0 <= batt_v <= 20.0:
            result["battery_voltage"] = round(batt_v, 2)

        return result

    def _extract_binary_map(
        self,
        status: Dict[str, Any],
        raw: Dict[str, Any],
        key_specs: Iterable[tuple[tuple[str, ...], str]],
    ) -> Dict[str, str]:
        extracted: Dict[str, str] = {}
        for attr_candidates, friendly in key_specs:
            val = None
            for attr_name in attr_candidates:
                const_key = getattr(sc, attr_name, attr_name)
                candidate = status.get(const_key)
                if candidate is None:
                    candidate = status.get(attr_name.lower())
                if candidate is None:
                    candidate = raw.get(const_key)
                if candidate is not None:
                    val = candidate
                    break
            if val is not None:
                norm = str(val).strip().upper()
                if norm and norm not in BAD_BINARY_VALUES:
                    extracted[friendly] = norm
        return extracted

    def _extract_vehicle_telemetry(self, vin: str, data: Any) -> Dict[str, Any]:
        """
        Normalizes VehicleInfo (subarulink 0.7.21+) into a clean dictionary for Homebridge.
        """
        raw = self._serialize_value(data)
        if not isinstance(raw, dict):
            raw = {}

        vehicle_status_key = getattr(sc, "VEHICLE_STATUS", "vehicle_status")
        if isinstance(raw.get(vehicle_status_key), dict):
            status = raw[vehicle_status_key]
        elif isinstance(raw.get("status"), dict):
            status = raw["status"]
        else:
            status = raw

        # Door, Trunk/Boot, and Engine Hood positions (exact subarulink.const names + legacy fallbacks)
        door_specs = [
            (("DOOR_FRONT_LEFT_POSITION", "FRONT_LEFT_DOOR_POSITION"), "front_left_door"),
            (("DOOR_FRONT_RIGHT_POSITION", "FRONT_RIGHT_DOOR_POSITION"), "front_right_door"),
            (("DOOR_REAR_LEFT_POSITION", "REAR_LEFT_DOOR_POSITION"), "rear_left_door"),
            (("DOOR_REAR_RIGHT_POSITION", "REAR_RIGHT_DOOR_POSITION"), "rear_right_door"),
            (("DOOR_BOOT_POSITION", "BOOT_POSITION"), "boot"),
            (("DOOR_ENGINE_HOOD_POSITION", "ENGINE_HOOD_POSITION"), "hood"),
        ]
        doors = self._extract_binary_map(status, raw, door_specs)

        # Window and Sunroof/Moonroof statuses
        window_specs = [
            (("WINDOW_FRONT_LEFT_STATUS",), "front_left_window"),
            (("WINDOW_FRONT_RIGHT_STATUS",), "front_right_window"),
            (("WINDOW_REAR_LEFT_STATUS",), "rear_left_window"),
            (("WINDOW_REAR_RIGHT_STATUS",), "rear_right_window"),
            (("WINDOW_SUNROOF_STATUS",), "sunroof"),
        ]
        windows = self._extract_binary_map(status, raw, window_specs)

        # Individual Door/Boot Lock statuses
        lock_specs = [
            (("LOCK_FRONT_LEFT_STATUS",), "front_left_lock"),
            (("LOCK_FRONT_RIGHT_STATUS",), "front_right_lock"),
            (("LOCK_REAR_LEFT_STATUS",), "rear_left_lock"),
            (("LOCK_REAR_RIGHT_STATUS",), "rear_right_lock"),
            (("LOCK_BOOT_STATUS",), "boot_lock"),
        ]
        locks = self._extract_binary_map(status, raw, lock_specs)

        ev_charge_percent = _to_float(
            _first_valid(
                status.get(getattr(sc, "EV_STATE_OF_CHARGE_PERCENT", "EV_STATE_OF_CHARGE_PERCENT")),
                status.get("ev_state_of_charge_percent"),
            )
        )
        ev_plug_state = _first_valid(
            status.get(getattr(sc, "EV_IS_PLUGGED_IN", "EV_IS_PLUGGED_IN")),
            status.get("ev_is_plugged_in"),
        )
        ev_charger_state = _first_valid(
            status.get(getattr(sc, "EV_CHARGER_STATE_TYPE", "EV_CHARGER_STATE_TYPE")),
            status.get("ev_charger_state_type"),
        )
        odometer = _to_float(
            _first_valid(
                status.get(getattr(sc, "ODOMETER", "ODOMETER")),
                status.get("odometer"),
                raw.get("odometer"),
            )
        )
        if odometer is not None and odometer.is_integer():
            odometer_out: Optional[int | float] = int(odometer)
        else:
            odometer_out = odometer

        avg_fuel = _to_float(
            _first_valid(
                status.get(getattr(sc, "AVG_FUEL_CONSUMPTION", "AVG_FUEL_CONSUMPTION")),
                status.get("avg_fuel_consumption"),
                raw.get("avg_fuel_consumption"),
            )
        )
        dist_to_empty = _to_float(
            _first_valid(
                status.get(getattr(sc, "DIST_TO_EMPTY", "DISTANCE_TO_EMPTY_FUEL")),
                status.get("dist_to_empty_fuel"),
                raw.get("dist_to_empty_fuel"),
            )
        )
        remaining_fuel_percent = _to_float(
            _first_valid(
                status.get(getattr(sc, "REMAINING_FUEL_PERCENT", "REMAINING_FUEL_PERCENT")),
                status.get("remaining_fuel_percent"),
            )
        )
        vehicle_state = _first_valid(
            status.get(getattr(sc, "VEHICLE_STATE", "VEHICLE_STATE_TYPE")),
            status.get("vehicle_state_type"),
        )

        raw_fallbacks = self._extract_raw_fallbacks(vin)

        parsed_batt = _to_float(
            _first_valid(
                status.get(getattr(sc, "BATTERY_VOLTAGE", "BATTERY_VOLTAGE")),
                status.get("battery_voltage"),
                raw.get("battery_voltage"),
            )
        )
        battery_voltage = parsed_batt if parsed_batt is not None else raw_fallbacks["battery_voltage"]

        # HomeKit Characteristic.CurrentTemperature strictly expects Celsius (°C).
        # subarulink's EXTERNAL_TEMP (when present) is °C; clamp/validate to [-60, 85] °C.
        parsed_temp = _to_float(
            _first_valid(
                status.get(getattr(sc, "EXTERNAL_TEMP", "EXTERNAL_TEMP")),
                status.get("external_temp"),
                raw.get("external_temp"),
            )
        )
        if parsed_temp is not None and parsed_temp != -64.0 and -60.0 <= parsed_temp <= 85.0:
            external_temp: Optional[float] = round(parsed_temp, 1)
        else:
            external_temp = raw_fallbacks["external_temp_c"]

        return {
            "vin": vin,
            "odometer": odometer_out,
            "dist_to_empty": dist_to_empty,
            "avg_fuel": avg_fuel,
            "remaining_fuel_percent": remaining_fuel_percent,
            "battery_voltage": battery_voltage,
            "external_temp": external_temp,
            "vehicle_state": vehicle_state,
            "ev_charge_percent": ev_charge_percent,
            "ev_plug_state": ev_plug_state,
            "ev_charger_state": ev_charger_state,
            "doors": doors,
            "windows": windows,
            "locks": locks,
            "raw": raw,
        }

    async def _call_with_reconnect_retry(self, fn: Any, *args: Any, **kwargs: Any) -> Any:
        """
        Executes an async subarulink Controller operation, automatically re-authenticating
        the session once if MySubaru returns a transient HTTP 401/5xx or session expiry error.
        """
        try:
            return await fn(*args, **kwargs)
        except (SubaruException, aiohttp.ClientError) as exc:
            if self.ctrl and _is_transient_auth_or_gateway_error(exc):
                async with self._init_lock:
                    try:
                        await self.ctrl.connect()
                    except Exception:
                        pass
                return await fn(*args, **kwargs)
            raise

    async def get_telemetry(self, params: Dict[str, Any]) -> Dict[str, Any]:
        if not self.ctrl:
            raise RuntimeError("Controller not initialized")
        vin = str(params["vin"]).upper()
        wake_vehicle = bool(params.get("wake", False))
        force_fetch = bool(params.get("force", False))

        if wake_vehicle:
            await self._call_with_reconnect_retry(self.ctrl.update, vin, force=True)
            await self._call_with_reconnect_retry(self.ctrl.fetch, vin, force=True)
        elif force_fetch:
            await self._call_with_reconnect_retry(self.ctrl.fetch, vin, force=True)
        else:
            await self._call_with_reconnect_retry(self.ctrl.fetch, vin, force=False)

        data = await self.ctrl.get_data(vin)
        presets = []
        if self.ctrl.get_res_status(vin) or self.ctrl.get_ev_status(vin):
            try:
                presets = await self.ctrl.list_climate_preset_names(vin) or []
            except Exception:
                pass

        telemetry = self._extract_vehicle_telemetry(vin, data)
        telemetry["climate_presets"] = presets
        return telemetry

    async def execute_command(self, params: Dict[str, Any]) -> Dict[str, Any]:
        if not self.ctrl:
            raise RuntimeError("Controller not initialized")

        vin = str(params["vin"]).upper()
        command = str(params["command"])
        args = params.get("args") or {}

        if self.ctrl.invalid_pin_entered():
            new_pin = str(args.get("pin") or self.config.get("pin") or "")
            if new_pin:
                self.ctrl.update_saved_pin(new_pin)

        if command == "lock":
            ok = await self._call_with_reconnect_retry(self.ctrl.lock, vin)
        elif command == "unlock":
            door_mode = str(args.get("door", "ALL_DOORS")).upper()
            door_map = {
                "ALL_DOORS": getattr(sc, "ALL_DOORS", "ALL_DOORS_CMD"),
                "DRIVERS_DOOR": getattr(sc, "DRIVERS_DOOR", "FRONT_LEFT_DOOR_CMD"),
                "TAILGATE_DOOR": getattr(sc, "TAILGATE_DOOR", "TAILGATE_DOOR_CMD"),
            }
            target_door = door_map.get(door_mode, getattr(sc, "ALL_DOORS", "ALL_DOORS_CMD"))
            ok = await self._call_with_reconnect_retry(self.ctrl.unlock, vin, door=target_door)
        elif command == "remote_start":
            preset_req = str(args.get("preset", "Full Heat")).strip()
            available = await self.ctrl.list_climate_preset_names(vin) or []
            canonical_preset = preset_req
            for p in available:
                if p.lower() == preset_req.lower():
                    canonical_preset = p
                    break
            ok = await self._call_with_reconnect_retry(self.ctrl.remote_start, vin, canonical_preset)
        elif command == "remote_stop":
            ok = await self._call_with_reconnect_retry(self.ctrl.remote_stop, vin)
        elif command == "horn":
            ok = await self._call_with_reconnect_retry(self.ctrl.horn, vin)
        elif command == "horn_stop":
            ok = await self._call_with_reconnect_retry(self.ctrl.horn_stop, vin)
        elif command == "lights":
            ok = await self._call_with_reconnect_retry(self.ctrl.lights, vin)
        elif command == "lights_stop":
            ok = await self._call_with_reconnect_retry(self.ctrl.lights_stop, vin)
        elif command == "charge_start":
            ok = await self._call_with_reconnect_retry(self.ctrl.charge_start, vin)
        elif command == "update":
            ok = await self._call_with_reconnect_retry(self.ctrl.update, vin, force=True)
            if ok:
                await self._call_with_reconnect_retry(self.ctrl.fetch, vin, force=True)
        elif command == "fetch":
            ok = await self._call_with_reconnect_retry(self.ctrl.fetch, vin, force=True)
        else:
            raise ValueError(f"Unsupported command: {command}")

        return {"success": bool(ok), "command": command, "vin": vin}

    async def shutdown(self, _params: Dict[str, Any]) -> Dict[str, Any]:
        async with self._init_lock:
            if self.session and not self.session.closed:
                await self.session.close()
            self.ctrl = None
            self.connected = False
            return {"shutdown": True}


async def main() -> None:
    daemon = SubaruBridgeDaemon()
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)

    stdout_lock = asyncio.Lock()
    active_tasks: Set[asyncio.Task[None]] = set()
    shutdown_event = asyncio.Event()

    handlers = {
        "init": daemon.init_controller,
        "request_2fa": daemon.request_2fa,
        "submit_2fa": daemon.submit_2fa,
        "discover_vehicles": daemon.discover_vehicles,
        "get_telemetry": daemon.get_telemetry,
        "command": daemon.execute_command,
        "shutdown": daemon.shutdown,
    }

    async def write_response(response: Dict[str, Any]) -> None:
        async with stdout_lock:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()

    async def process_line(raw_line: str) -> None:
        req_id = None
        method = None
        try:
            payload = json.loads(raw_line)
            if not isinstance(payload, dict):
                raise ValueError("JSON-RPC payload must be an object")
            req_id = payload.get("id")
            method = payload.get("method")
            params = payload.get("params") or {}

            if method not in handlers:
                raise ValueError(f"Unknown RPC method: {method}")

            result = await handlers[method](params)
            response: Dict[str, Any] = {"id": req_id, "result": result}
        except Exception as exc:
            clean_err = _sanitize_error_message(str(exc))
            sys.stderr.write(f"[subaru_bridge] Error handling request ({method}): {type(exc).__name__}: {clean_err}\n")
            response = {
                "id": req_id,
                "error": f"{type(exc).__name__}: {clean_err}",
            }

        await write_response(response)
        if method == "shutdown":
            shutdown_event.set()

    while not shutdown_event.is_set():
        read_task = asyncio.create_task(reader.readline())
        stop_task = asyncio.create_task(shutdown_event.wait())
        done, pending = await asyncio.wait(
            {read_task, stop_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for p in pending:
            p.cancel()

        if stop_task in done and shutdown_event.is_set():
            break

        line_bytes = read_task.result()
        if not line_bytes:
            break
        line = line_bytes.decode("utf-8", errors="replace").strip()
        if not line:
            continue

        task = asyncio.create_task(process_line(line))
        active_tasks.add(task)
        task.add_done_callback(active_tasks.discard)

    if active_tasks:
        await asyncio.gather(*active_tasks, return_exceptions=True)

    await daemon.shutdown({})


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
