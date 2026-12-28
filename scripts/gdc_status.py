#!/usr/bin/env python3
"""
gdc_status.py - read-only status reader for the GDC SR-1000 servers.

It logs in to a projector's own web interface, reads a short fixed list of
status pages, and logs straight back out, so nothing is left signed in between
runs. It NEVER plays, stops, edits, schedules, ingests, deletes, or changes any
setting. The only writes it ever makes are the login and the logout.

Why this exists: the SR-1000 web UI is built on simple JSON endpoints that need
a logged-in session (every data call returns 401 without one). There is no
anonymous read and no public API, so the only way to read show status is to log
in, read, and log out. Multi-user mode is on at the theatre, so this never kicks
a person out of the booth.

Safety model:
  - A single allowlist of GET paths. Any other path is refused in code.
  - The only non-GET calls allowed are POST /login/Login and PUT /login/Logout.
  - Short timeout, no retries. A screen that does not answer is reported as down
    and skipped. One screen's trouble never blocks the other.
  - Off by default. Nothing runs until GDC_ENABLE is set and a screen URL given.

Run it by hand to see what it would collect, without posting anywhere:

    python gdc_status.py --dry

Settings (put them in the same .env the trailer script uses, or the environment):
    GDC_ENABLE=1                 master switch, off unless this is set
    GDC1_URL=http://10.0.0.187   Cinema 1 base URL (its local IP, no trailing slash)
    GDC2_URL=http://10.0.0.188   Cinema 2 base URL
    GDC_PASSWORD=123456          the User-level password (same on both screens)
    GDC_LEVEL=User               login level, leave as User (lowest)
    GDC_TIMEOUT=2                 seconds per request
    GDC_INSECURE=0               set 1 only if a screen serves https with a self-signed cert
    GDC_LOG_LINES=40             how many of the latest playback-log lines to keep

This module is import-safe: importing it does nothing on its own. The trailer
script calls collect_all() once per run and posts the result to the app.
"""
import argparse
import base64
import http.cookiejar
import json
import os
import ssl
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone


# --- settings (overridden by env / .env, see _load_env) ------------------------
GDC_ENABLE = False
GDC1_URL = ""
GDC2_URL = ""
GDC_PASSWORD = ""
GDC_LEVEL = "User"
GDC_TIMEOUT = 2.0
GDC_INSECURE = False
GDC_LOG_LINES = 40
GDC_HOURS = ""              # "" = full cadence any time. "14-23" = full cadence 2pm-11pm local, and about once an hour outside it (never fully off, so late-night remote work still gets picked up)


# The ONLY GET paths this reader is ever allowed to request. Nothing else, ever.
READ_PATHS = (
    "/login/CheckLogin",
    "/SMS/os/get_info",
    "/SMS/playback/get_status",
    "/SMS/playback/get_current_show",
    "/SMS/playback/get_log",
    "/SMS/schedule/enable",
    "/SMS/schedule/list_all",
    "/SMS/SPL/list_all",
    "/SMS/Alert/list_all",
    "/status/get_periodic_status_info",
    "/status/get_connection_status_info",
    "/status/get_storage_info",
)
LOGIN_PATH = "/login/Login"
LOGOUT_PATH = "/login/Logout"

# The lean set read on every run. Now-playing, the log, health, alerts, plus the serial so the
# record says which server it is. The rest of READ_PATHS (playlists, schedule, storage) changes
# rarely and is only pulled on a full poll, to keep steady-state traffic down.
LIGHT_PATHS = (
    "/SMS/os/get_info",
    "/SMS/playback/get_status",
    "/SMS/playback/get_current_show",
    "/SMS/playback/get_log",
    "/SMS/Alert/list_all",
    "/status/get_periodic_status_info",
)


def _load_env():
    """Fill the settings above from a .env file (same loader idea as the trailer script)."""
    path = os.environ.get("TRAILER_ENV_FILE") or os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
    g = globals()
    pairs = {}
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            for raw in f.read().splitlines():
                ln = raw.strip()
                if not ln or ln.startswith("#") or "=" not in ln:
                    continue
                if ln.lower().startswith("export "):
                    ln = ln[7:].strip()
                k, v = ln.split("=", 1)
                v = v.strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                pairs[k.strip()] = v
    except OSError:
        pass
    # the environment wins over the file
    for k in ("GDC_ENABLE", "GDC1_URL", "GDC2_URL", "GDC_PASSWORD", "GDC_LEVEL", "GDC_TIMEOUT", "GDC_INSECURE", "GDC_LOG_LINES", "GDC_HOURS"):
        if k in os.environ:
            pairs[k] = os.environ[k]
    for k, v in pairs.items():
        cur = g.get(k)
        if not isinstance(cur, (str, int, float, bool)) or not k.startswith("GDC"):
            continue
        try:
            if isinstance(cur, bool):
                g[k] = v.strip().lower() in ("1", "true", "yes", "on")
            elif isinstance(cur, int):
                g[k] = int(v)
            elif isinstance(cur, float):
                g[k] = float(v)
            else:
                g[k] = v
        except ValueError:
            pass


def enabled():
    return bool(GDC_ENABLE)


def screens_from_config():
    """The screens to read, from config. Serial is discovered after login, not set here."""
    out = []
    if GDC1_URL:
        out.append({"name": "Cinema 1", "screen": 1, "base_url": GDC1_URL.rstrip("/")})
    if GDC2_URL:
        out.append({"name": "Cinema 2", "screen": 2, "base_url": GDC2_URL.rstrip("/")})
    return out


def _now_iso():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _in_window(h):
    """Is hour h inside GDC_HOURS? Empty window means always."""
    win = (GDC_HOURS or "").strip()
    if not win or "-" not in win:
        return True
    try:
        start, end = (int(x) for x in win.split("-", 1))
    except ValueError:
        return True
    if start == end:
        return True
    if start < end:
        return start <= h < end
    return h >= start or h < end  # wraps past midnight


def should_run(now=None):
    """Whether THIS run should read. Inside GDC_HOURS it reads every time (full cadence). Outside it,
    it still reads but only about once an hour (the run landing in the first 15 minutes of the hour),
    so it never fully stops and late-night remote work is still picked up. Empty GDC_HOURS = always."""
    now = now or datetime.now()
    if _in_window(now.hour):
        return True
    return now.minute < 15  # roughly one run per hour off-hours (the launcher runs every 15 min)


class ReadOnlyGDC:
    """One short, read-only session against one SR-1000. Use it with `with`."""

    def __init__(self, base_url, password, level=None, timeout=None, insecure=None):
        self.base = base_url.rstrip("/")
        self.password = password
        self.level = level or GDC_LEVEL or "User"
        self.timeout = float(timeout if timeout is not None else GDC_TIMEOUT)
        insecure = GDC_INSECURE if insecure is None else insecure
        ctx = None
        if self.base.startswith("https"):
            ctx = ssl.create_default_context()
            if insecure:
                # a projector on the LAN usually serves its own self-signed cert
                ctx.check_hostname = False
                ctx.verify_mode = ssl.CERT_NONE
        jar = http.cookiejar.CookieJar()
        handlers = [urllib.request.HTTPCookieProcessor(jar)]
        if ctx is not None:
            handlers.append(urllib.request.HTTPSHandler(context=ctx))
        self._opener = urllib.request.build_opener(*handlers)
        self._logged_in = False

    # -- the one choke point every request goes through ------------------------
    def _open(self, method, path, body=None, headers=None):
        allowed = (method == "GET" and path in READ_PATHS) \
            or (method == "POST" and path == LOGIN_PATH) \
            or (method == "PUT" and path == LOGOUT_PATH)
        if not allowed:
            raise ValueError("gdc_status refuses %s %s (not on the read-only allowlist)" % (method, path))
        hdrs = {"User-Agent": "showkeeper-gdc-readonly/1.0", "Accept": "application/json"}
        if headers:
            hdrs.update(headers)
        req = urllib.request.Request(self.base + path, data=body, headers=hdrs, method=method)
        with self._opener.open(req, timeout=self.timeout) as r:
            raw = r.read()
        return raw

    def _get_json(self, path):
        raw = self._open("GET", path)
        return json.loads(raw.decode("utf-8")) if raw.strip() else {}

    def login(self):
        auth = base64.b64encode(("%s:%s" % (self.level, self.password)).encode("utf-8")).decode("ascii")
        # the web UI sends an empty JSON body with HTTP Basic auth, server replies with a session cookie
        self._open("POST", LOGIN_PATH, body=b"{}", headers={"Authorization": "Basic " + auth, "Content-Type": "application/json"})
        self._logged_in = True

    def logout(self):
        if not self._logged_in:
            return
        try:
            self._open("PUT", LOGOUT_PATH, body=b"")
        finally:
            self._logged_in = False

    def __enter__(self):
        self.login()
        return self

    def __exit__(self, *exc):
        # always try to log out so the session never lingers in Currently Active Users
        try:
            self.logout()
        except Exception:
            pass
        return False

    # -- reads -----------------------------------------------------------------
    def read_all(self, paths=None):
        """Grab the given pages (every allowlisted one by default). Each is wrapped so one failure
        does not lose the rest."""
        data = {}
        for path in (paths or READ_PATHS):
            try:
                data[path] = self._get_json(path)
            except Exception as e:
                data[path] = {"_error": str(e)[:200]}
        return data


def _parse_log(text, keep):
    """Turn the raw playback log into a list of {time, event, clip}."""
    out = []
    for line in (text or "").splitlines():
        line = line.strip()
        if not line.startswith("["):
            continue
        end = line.find("]")
        if end < 0:
            continue
        stamp = line[1:end]
        rest = line[end + 1:].strip()
        clip = ""
        if "[" in rest and rest.endswith("]"):
            clip = rest[rest.rfind("[") + 1:-1]
            event = rest[:rest.rfind("[")].strip().rstrip(":").strip()
        else:
            event = rest
        out.append({"time": stamp, "event": event, "clip": clip})
    return out[-keep:] if keep and keep > 0 else out


def normalize(raw, screen):
    """Shape the raw endpoint dump into one compact, stable status record."""
    def g(path, *keys, default=None):
        d = raw.get(path) or {}
        for k in keys:
            if not isinstance(d, dict):
                return default
            d = d.get(k)
            if d is None:
                return default
        return d

    info = raw.get("/SMS/os/get_info", {}).get("Info", {}) or {}
    per = raw.get("/status/get_periodic_status_info", {}).get("Result", {}) or {}
    store = raw.get("/status/get_storage_info", {}).get("Result", {}) or {}
    alerts = raw.get("/SMS/Alert/list_all", {}).get("AlertList", []) or []

    rec = {
        "name": screen.get("name"),
        "screen": screen.get("screen"),
        "serial": info.get("Serial") or "",
        "fetched_at": _now_iso(),
        "ok": True,
        "error": "",
        "server": {
            "model": info.get("SysModel") or "",
            "sms_version": info.get("SMSVersion") or "",
            "fw_version": info.get("FWVersion") or "",
        },
        "playback": {
            "state": g("/SMS/playback/get_status", "State", default=""),
            "substate": g("/SMS/playback/get_status", "SubState", default=""),
            "cpl_index": g("/SMS/playback/get_status", "CPLIndex"),
            "position_frames": g("/SMS/playback/get_status", "FramePos"),
            "sm_connected": g("/SMS/playback/get_status", "SMConnected", default=None),
            "show": g("/SMS/playback/get_current_show", "Show", "SPLName", default=""),
            "spl_uuid": g("/SMS/playback/get_current_show", "Show", "SPLUUID", default=""),
        },
        "log": _parse_log(raw.get("/SMS/playback/get_log", {}).get("Log", ""), GDC_LOG_LINES),
        "scheduler_enabled": bool(raw.get("/SMS/schedule/enable", {}).get("Enable")),
        "schedule": [
            {"start": s.get("StartTime"), "duration_sec": s.get("ScheduleDuration"), "spl_uuid": s.get("SPLUUID", "")}
            for s in (raw.get("/SMS/schedule/list_all", {}).get("ScheduleList", []) or [])
        ],
        "playlists": [
            {"name": p.get("SPLName"), "spl_uuid": p.get("SPLUUID")}
            for p in (raw.get("/SMS/SPL/list_all", {}).get("SPLList", []) or [])
        ],
        "alerts": alerts,
        "health": {
            "system_status": per.get("SystemStatus") or "",
            "playback_status": per.get("PlaybackStatus") or "",
            "ingest_status": per.get("IngestStatus") or "",
            "verify_status": per.get("VerifyStatus") or "",
            "sms_connected": per.get("SMSConnected") or "",
            "sm_connected": per.get("SMConnected"),
            "cpu_temp": per.get("CPUTemp") or "",
            "fpga_temp": per.get("FPGATemp") or "",
            "batt_voltage1": per.get("BattVoltage1") or "",
            "batt_voltage2": per.get("BattVoltage2") or "",
            "uptime_sec": per.get("ServerUpTime"),
            "storage_used_bytes": store.get("UsedBytes"),
            "storage_total_bytes": store.get("TotalBytes"),
            "raid_status": store.get("RaidStatus") or "",
        },
    }
    # surface any endpoint that came back with an error, without failing the whole record
    errs = [p for p, d in raw.items() if isinstance(d, dict) and d.get("_error")]
    if errs:
        rec["partial"] = errs
    return rec


def collect_one(screen, password=None, light=True):
    """Read one screen. Returns a normalized record, with ok False and an error if it could not be read.
    light=True reads only LIGHT_PATHS (the lean every-run set), light=False reads everything."""
    pw = password if password is not None else GDC_PASSWORD
    paths = LIGHT_PATHS if light else READ_PATHS
    try:
        with ReadOnlyGDC(screen["base_url"], pw) as gdc:
            raw = gdc.read_all(paths)
        return normalize(raw, screen)
    except urllib.error.HTTPError as e:
        return {"name": screen.get("name"), "screen": screen.get("screen"), "ok": False,
                "fetched_at": _now_iso(), "error": "HTTP %s from %s" % (e.code, screen.get("base_url"))}
    except Exception as e:
        return {"name": screen.get("name"), "screen": screen.get("screen"), "ok": False,
                "fetched_at": _now_iso(), "error": str(e)[:200]}


def collect_all(screens=None, password=None, light=True):
    """Read every configured screen. Never raises. Returns {collected_at, screens:[...]}.
    Outside GDC_HOURS it reads nothing (not even a login) and returns a skipped marker."""
    if not should_run():
        return {"collected_at": _now_iso(), "skipped": "off-hours throttle (window %s, polls ~hourly outside it)" % GDC_HOURS, "screens": []}
    screens = screens_from_config() if screens is None else screens
    out = [collect_one(s, password, light) for s in screens]
    return {"collected_at": _now_iso(), "light": bool(light), "screens": out}


def main(argv=None):
    ap = argparse.ArgumentParser(description="Read-only GDC SR-1000 status reader")
    ap.add_argument("--dry", action="store_true", help="read and print, post nothing (the default here)")
    ap.add_argument("--screen", type=int, choices=(1, 2), help="only this screen")
    ap.add_argument("--full", action="store_true", help="read every page, not just the lean every-run set")
    args = ap.parse_args(argv)
    _load_env()
    if not enabled():
        print("GDC reading is off. Set GDC_ENABLE=1 (and GDC1_URL / GDC_PASSWORD) to turn it on.")
        return 0
    screens = screens_from_config()
    if args.screen:
        screens = [s for s in screens if s["screen"] == args.screen]
    if not screens:
        print("No screens configured. Set GDC1_URL and/or GDC2_URL.")
        return 1
    # by hand we ignore the hours window so a test run always does something
    result = {"collected_at": _now_iso(), "light": not args.full,
              "screens": [collect_one(s, light=not args.full) for s in screens]}
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    _load_env()
    sys.exit(main())
