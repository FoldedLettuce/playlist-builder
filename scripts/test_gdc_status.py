#!/usr/bin/env python3
"""Tests for gdc_status.py. No network: the raw endpoint dump is a fixture.

Run from the repo root:
    python3 -m unittest discover -s scripts -p "test_*.py"
"""
import json
import os
import unittest

import gdc_status


HERE = os.path.dirname(os.path.abspath(__file__))
FIX = os.path.join(HERE, "fixtures", "gdc_cinema1_raw.json")


def load_raw():
    with open(FIX, "r", encoding="utf-8") as f:
        return json.load(f)


SCREEN1 = {"name": "Cinema 1", "screen": 1, "base_url": "http://10.0.0.187"}


class TestNormalize(unittest.TestCase):
    def setUp(self):
        self.rec = gdc_status.normalize(load_raw(), SCREEN1)

    def test_identity(self):
        self.assertEqual(self.rec["name"], "Cinema 1")
        self.assertEqual(self.rec["screen"], 1)
        self.assertEqual(self.rec["serial"], "B15262")
        self.assertTrue(self.rec["ok"])

    def test_server_info(self):
        self.assertEqual(self.rec["server"]["model"], "SR-1000")
        self.assertEqual(self.rec["server"]["sms_version"], "17.30-build39")
        self.assertEqual(self.rec["server"]["fw_version"], "7.0")

    def test_playback(self):
        pb = self.rec["playback"]
        self.assertEqual(pb["state"], "PLAYING")
        self.assertEqual(pb["show"], "SVW52 Doomsday")
        self.assertEqual(pb["cpl_index"], 7)
        self.assertEqual(pb["position_frames"], 33857)
        self.assertEqual(pb["spl_uuid"], "277b4095-95bb-471f-9adb-11c347aac21a")

    def test_health(self):
        h = self.rec["health"]
        self.assertEqual(h["system_status"], "OK")
        self.assertEqual(h["playback_status"], "PLAYING")
        self.assertEqual(h["cpu_temp"], "36.697")
        self.assertEqual(h["batt_voltage1"], "3.648")
        self.assertEqual(h["uptime_sec"], 411180)
        self.assertEqual(h["storage_total_bytes"], 1999860924416)
        self.assertEqual(h["storage_used_bytes"], 803329277952)

    def test_scheduler_and_schedule(self):
        self.assertTrue(self.rec["scheduler_enabled"])
        self.assertEqual(len(self.rec["schedule"]), 2)
        self.assertEqual(self.rec["schedule"][0]["start"], "2026-12-28T15:20:00")
        self.assertEqual(self.rec["schedule"][0]["duration_sec"], 11421)

    def test_playlists(self):
        names = [p["name"] for p in self.rec["playlists"]]
        self.assertIn("SVW52 Doomsday", names)
        self.assertIn("PARTY Doomsday", names)

    def test_alerts_empty(self):
        self.assertEqual(self.rec["alerts"], [])

    def test_no_partial_on_clean_dump(self):
        self.assertNotIn("partial", self.rec)


class TestLogParse(unittest.TestCase):
    def test_parses_clip_and_cue_lines(self):
        raw = load_raw()
        log = gdc_status.normalize(raw, SCREEN1)["log"]
        self.assertTrue(log)
        first = log[0]
        self.assertEqual(first["time"], "15:20:39")
        self.assertEqual(first["event"], "Clip started")
        self.assertEqual(first["clip"], "Black MOS 1min")
        # the feature should be the last clip-started line in the fixture
        features = [e for e in log if e["clip"].startswith("AvengersDooms_FTR")]
        self.assertEqual(len(features), 1)
        self.assertEqual(features[0]["time"], "15:40:12")

    def test_cue_line_has_label_as_event(self):
        log = gdc_status._parse_log("[15:20:39] Automation label triggered :  [Show Start - Scope]\n", 10)
        self.assertEqual(log[0]["event"], "Automation label triggered")
        self.assertEqual(log[0]["clip"], "Show Start - Scope")

    def test_keep_limit(self):
        text = "\n".join("[00:00:%02d] Clip started [c%d]" % (i, i) for i in range(10))
        self.assertEqual(len(gdc_status._parse_log(text, 3)), 3)

    def test_ignores_junk_lines(self):
        self.assertEqual(gdc_status._parse_log("not a log line\n\n", 10), [])


class TestPartial(unittest.TestCase):
    def test_endpoint_error_is_surfaced_not_fatal(self):
        raw = load_raw()
        raw["/SMS/playback/get_log"] = {"_error": "timed out"}
        rec = gdc_status.normalize(raw, SCREEN1)
        self.assertTrue(rec["ok"])  # one bad endpoint does not sink the record
        self.assertIn("partial", rec)
        self.assertIn("/SMS/playback/get_log", rec["partial"])
        self.assertEqual(rec["log"], [])  # missing log degrades to empty, not a crash


class TestSafetyAllowlist(unittest.TestCase):
    def setUp(self):
        self.gdc = gdc_status.ReadOnlyGDC("http://10.0.0.187", "x")

    def test_rejects_write_paths(self):
        for method, path in [
            ("GET", "/SMS/playback/play"),
            ("POST", "/SMS/SPL/save"),
            ("POST", "/SMS/SPL/delete"),
            ("POST", "/SMS/schedule/add"),
            ("GET", "/contentManager/packages/add"),
            ("PUT", "/SMS/playback/get_status"),
            ("POST", "/login/ChangePassword"),
        ]:
            with self.assertRaises(ValueError):
                self.gdc._open(method, path)

    def test_allows_only_known_methods_on_login_paths(self):
        # login is POST only, logout is PUT only
        with self.assertRaises(ValueError):
            self.gdc._open("GET", gdc_status.LOGIN_PATH)
        with self.assertRaises(ValueError):
            self.gdc._open("POST", gdc_status.LOGOUT_PATH)

    def test_read_paths_are_all_sms_or_status_or_checklogin(self):
        write_verbs = {"save", "delete", "add", "play", "stop", "pause", "upload", "execute", "remove", "update", "set", "clear"}
        for p in gdc_status.READ_PATHS:
            self.assertTrue(p.startswith(("/SMS/", "/status/", "/login/CheckLogin")))
            # the last path segment must not be a write action (get_* and list_* are fine)
            last = p.rstrip("/").rsplit("/", 1)[-1].lower()
            self.assertNotIn(last, write_verbs)
            self.assertTrue(last.startswith(("get_", "list_", "checklogin", "enable")) or last in ("get_info",),
                            "unexpected read path segment: %s" % last)


class TestLightSet(unittest.TestCase):
    def test_light_is_subset_of_read_paths(self):
        for p in gdc_status.LIGHT_PATHS:
            self.assertIn(p, gdc_status.READ_PATHS)

    def test_light_covers_the_essentials(self):
        for p in ("/SMS/playback/get_status", "/SMS/playback/get_current_show",
                  "/SMS/playback/get_log", "/status/get_periodic_status_info", "/SMS/Alert/list_all"):
            self.assertIn(p, gdc_status.LIGHT_PATHS)

    def test_light_is_smaller(self):
        self.assertLess(len(gdc_status.LIGHT_PATHS), len(gdc_status.READ_PATHS))


class TestHoursGuard(unittest.TestCase):
    from datetime import datetime as _dt

    def tearDown(self):
        gdc_status.GDC_HOURS = ""

    def test_empty_means_always(self):
        gdc_status.GDC_HOURS = ""
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 3, 30)))  # even 3:30am

    def test_inside_window_every_run(self):
        gdc_status.GDC_HOURS = "14-23"
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 15, 7)))
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 15, 52)))  # any minute, full cadence
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 22, 30)))  # 22 is inside the window (end 23 exclusive)

    def test_offhours_throttled_not_stopped(self):
        gdc_status.GDC_HOURS = "14-23"
        # off-hours: the run near the top of the hour still fires (about once an hour)
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 3, 0)))
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 3, 14)))
        # the other off-hours runs are skipped
        self.assertFalse(gdc_status.should_run(self._dt(2026, 12, 28, 3, 15)))
        self.assertFalse(gdc_status.should_run(self._dt(2026, 12, 28, 3, 45)))

    def test_window_wrapping_midnight(self):
        gdc_status.GDC_HOURS = "22-2"
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 23, 40)))  # inside, full cadence
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 1, 40)))   # inside (wrapped)
        self.assertFalse(gdc_status.should_run(self._dt(2026, 12, 28, 12, 30)))  # outside, throttled
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 12, 5)))    # outside, hourly poll

    def test_garbage_window_is_ignored(self):
        gdc_status.GDC_HOURS = "banana"
        self.assertTrue(gdc_status.should_run(self._dt(2026, 12, 28, 3, 30)))

    def test_collect_all_skips_outside_hours(self):
        orig = gdc_status.should_run
        gdc_status.should_run = lambda *a, **k: False
        try:
            out = gdc_status.collect_all(screens=[SCREEN1])
            self.assertIn("skipped", out)
            self.assertEqual(out["screens"], [])  # no login even attempted when skipped
        finally:
            gdc_status.should_run = orig


class TestConfig(unittest.TestCase):
    def test_disabled_by_default(self):
        # the module-level default must be off, so a deploy does nothing until turned on
        self.assertIn(gdc_status.GDC_ENABLE, (False,))

    def test_screens_from_config(self):
        gdc_status.GDC1_URL = "http://10.0.0.187/"
        gdc_status.GDC2_URL = ""
        screens = gdc_status.screens_from_config()
        self.assertEqual(len(screens), 1)
        self.assertEqual(screens[0]["base_url"], "http://10.0.0.187")  # trailing slash trimmed
        self.assertEqual(screens[0]["screen"], 1)


if __name__ == "__main__":
    unittest.main()
