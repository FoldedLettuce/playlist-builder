"""Tests for the Playlist Data tab. The fixture is a trimmed copy of a real --dump-installed file (no emails, no secrets).
Run:  python -m unittest discover -s scripts -p "test_*.py" """
import csv
import importlib.util
import os
import unittest
import urllib.error
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("ta", os.path.join(HERE, "trailer_automation.py"))
ta = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ta)
ta.PLAYLIST_APP_DEFAULT = ""      # tests never talk to the real app

MONDAY = date(2026, 11, 23)
PRINTOUT = [
    ["2026 Coke Flight 11", "10/30 - 12/3", "", ""],
    ["GPG = G & PG ANIMATED TITLES ONLY", "", "", ""],
    ["GEN = ALL OTHER PG-R TITLES", "", "", ""],
    ["", "", "", ""],
    ["Special Advertisements", "Dates", "Position", "Ratings"],
    ["Chevy ( .146 & .147 )", "11/20 - 11/25", "Trailer", "All"],
    ["Chevy ( .477 & .478 )", "11/26 - 12/31", "Trailer", "All"],
    ["Google ( .339 & .347)", "11/17 - 11/22", "Late Marquee", "G,PG,PG-13"],
]
FILMS = {"HEXED": {"ok": True, "title": "Hexed", "release": "2026-11-25", "rating": "PG"},
         "SUNRISEREAPING": {"ok": True, "title": "Sunrise Reaping", "release": "2026-10-30", "rating": "PG-13"},
         "CATINTHEHAT": {"ok": True, "title": "The Cat in the Hat", "release": "2026-10-23", "rating": ""}}


def lookup(slug, hint):
    return FILMS.get(slug.upper(), {"ok": False, "title": "", "release": None, "rating": ""})


def load_inst(mutate=None):
    """The dump as plan['inst'], the same shape build_plan makes (names unique, one entry per projector)."""
    inst = {}
    with open(os.path.join(HERE, "fixtures", "installed_dump_sample.csv"), newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            d = inst.setdefault(r["name"], {"hosts": set(), "kind": r["kind"], "cpls": set(), "dur": {}, "ffec": {}})
            d["hosts"].add(r["projector"])
            d["cpls"].add(r["cpl_id"])
            if r["dur_sec"]:
                d["dur"][r["projector"]] = float(r["dur_sec"])
            if r["ffec_sec"]:
                d["ffec"][r["projector"]] = float(r["ffec_sec"])
    if mutate:
        mutate(inst)
    return inst


def trailer_plan(inst, deletes=None, kept=None):
    managed, films = {}, {"Hexed": FILMS["HEXED"], "Drag": {"ok": True, "title": "Drag", "release": "2027-01-29", "rating": "R"},
                          "DunePart3": {"ok": True, "title": "Dune: Part Three", "release": "2026-12-18", "rating": "PG-13"}}
    for name in inst:
        p = ta.parse_dcp(name)
        if p["kind"] == "TLR" and p["slug"] in films:
            managed[name] = p
    return {"inst": inst, "managed": managed, "deletes": deletes or {}, "kept": kept or {},
            "film_of": lambda p: films[p["slug"]]}


def build(mutate=None, printout=PRINTOUT, state=None, when=MONDAY, deletes=None, kept=None):
    S = state or ta.new_state()
    ta.TODAY_OVERRIDE = when
    try:
        plan = trailer_plan(load_inst(mutate), deletes, kept)
        rows, alerts = ta.playlist_data(S, plan, ta.parse_printout(printout, when), lookup, t=when)
    finally:
        ta.TODAY_OVERRIDE = None
    return [dict(zip(ta.PD_HEADER, r)) for r in rows], alerts


def only(rows, **kw):
    return [r for r in rows if all(r[k] == v for k, v in kw.items())]


class Header(unittest.TestCase):
    def test_header_order_and_text_cells(self):
        self.assertEqual(ta.PD_HEADER[:13], ["role", "format", "title", "version", "rating", "release_date", "start_date",
                                             "end_date", "cpl_name", "runtime_sec", "ffec_sec", "only_for_title", "notes"])
        self.assertEqual(ta.PD_HEADER[13], "except_titles")
        rows, _ = build()
        self.assertTrue(all(isinstance(v, str) for r in rows for v in r.values()))

    def test_running_twice_gives_the_same_tab(self):
        a, _ = build()
        b, _ = build()
        self.assertEqual(a, b)

    def test_payload_tab_is_plain_text_replace(self):
        S = ta.new_state()
        plan = {"inst": {}, "managed": {}, "downloads": [], "waiting": [], "deletes": {}, "review": {}, "auto_ignored": {},
                "status": {}, "film_of": None, "kept": {}}
        ta.TODAY_OVERRIDE = MONDAY
        try:
            pl = ta.build_payload(S, plan, [], {}, [], [["FEATURE"] + [""] * 13])
        finally:
            ta.TODAY_OVERRIDE = None
        tab = [t for t in pl["tabs"] if t["name"] == "Playlist Data"][0]
        self.assertEqual((tab["mode"], tab["plain"], tab["headers"]), ("replace", True, ta.PD_HEADER))

    def test_rows_say_which_screens_have_the_clip(self):
        rows, _ = build()
        self.assertTrue(all(r["on_screens"] in ("1", "2", "1,2") for r in rows), {r["cpl_name"]: r["on_screens"] for r in rows})

    def test_a_projector_without_a_scan_reports_nothing(self):
        def one_only(inst):
            for d in inst.values():
                d["hosts"] = {"Projector 1"}
        self.assertEqual({r["on_screens"] for r in build(one_only)[0]}, {""})

    def test_ingest_rows(self):
        both, one = {"Projector 1", "Projector 2"}, {"Projector 2"}
        plan = {"inst": {"A_TLR-1_S": {"hosts": both}, "B_TLR-1_S": {"hosts": one}, "Old_TLR-1_S": {"hosts": one}},
                "managed": {n: {"slug": n} for n in ("A_TLR-1_S", "B_TLR-1_S", "Old_TLR-1_S")}, "deletes": {"Old_TLR-1_S": "old"},
                "downloads": [{"name": "New_TLR-2_F", "film": "New", "ver": "TLR-2", "note": ""}], "film_of": lambda p: {"title": "B"}}
        rows = [dict(zip(ta.PD_HEADER, r)) for r in ta.ingest_rows(plan)]
        self.assertEqual([(r["role"], r["cpl_name"], r["on_screens"]) for r in rows], [("INGEST", "New_TLR-2_F", ""), ("INGEST", "B_TLR-1_S", "2")])

    def test_trailer_in_a_playlist_is_not_on_the_delete_tab(self):
        plan = {"inst": {}, "managed": {}, "downloads": [], "waiting": [], "deletes": {"Old_TLR-1": "28 days"}, "review": {},
                "auto_ignored": {}, "status": {}, "film_of": None, "kept": {"Ice_TLR-1": ("Superseded", "in a playlist until 12/31")}}
        tabs = {t["name"]: str(t["rows"]) for t in ta.build_payload(ta.new_state(), plan, [], {}, [])["tabs"]}
        self.assertIn("Old_TLR-1", tabs["Delete"])
        self.assertNotIn("Ice_TLR-1", tabs["Delete"])
        self.assertIn("in a playlist until 12/31", tabs["Status"])


class Features(unittest.TestCase):
    def test_three_features_with_format_rating_runtime_and_ffec(self):
        rows, alerts = build()
        f = {r["title"]: r for r in only(rows, role="FEATURE")}
        self.assertEqual(len(f), 3)
        self.assertEqual((f["Hexed"]["format"], f["Hexed"]["rating"], f["Hexed"]["runtime_sec"], f["Hexed"]["ffec_sec"]),
                         ("FLAT", "PG", "6568.208", "5925.000"))
        self.assertEqual(f["Hexed"]["release_date"], "2026-11-25")
        self.assertEqual((f["Sunrise Reaping"]["format"], f["Sunrise Reaping"]["rating"]), ("SCOPE", "PG-13"))
        self.assertEqual(f["The Cat in the Hat"]["format"], "F-200")
        self.assertEqual(f["The Cat in the Hat"]["runtime_sec"], "6809.917")

    def test_feature_with_no_rating_anywhere_alerts(self):
        _, alerts = build()
        self.assertTrue(any("CatInTheHat" in a and "no rating" in a for a in alerts), alerts)

    def test_rating_comes_from_tmdb_when_the_name_has_none(self):
        FILMS["CATINTHEHAT"]["rating"] = "PG"
        try:
            rows, alerts = build()
        finally:
            FILMS["CATINTHEHAT"]["rating"] = ""
        self.assertEqual(only(rows, role="FEATURE", format="F-200")[0]["rating"], "PG")
        self.assertFalse(any("no rating" in a for a in alerts))

    def test_feature_without_ffec_alerts(self):
        def m(inst):
            for n, d in inst.items():
                if n.startswith("Hexed-wshr"):
                    d["ffec"] = {}
        _, alerts = build(m)
        self.assertTrue(any("no FFEC" in a and "Hexed" in a for a in alerts), alerts)

    def test_unknown_film_keeps_a_guessed_title_and_alerts(self):
        FILMS.pop("SUNRISEREAPING")
        try:
            rows, alerts = build()
        finally:
            FILMS["SUNRISEREAPING"] = {"ok": True, "title": "Sunrise Reaping", "release": "2026-10-30", "rating": "PG-13"}
        self.assertEqual(only(rows, role="FEATURE", cpl_name=next(r["cpl_name"] for r in only(rows, role="FEATURE") if "Sunrise" in r["cpl_name"]))[0]["release_date"], "")
        self.assertTrue(any("no TMDB match" in a for a in alerts))


class Trailers(unittest.TestCase):
    def test_two_rows_each_with_clean_title_and_version(self):
        rows, _ = build()
        hexed = only(rows, role="TRAILER", title="Hexed")
        self.assertEqual(sorted(r["format"] for r in hexed), ["FLAT", "SCOPE"])
        self.assertTrue(all(r["version"] == "TLR-2" and r["rating"] == "PG" and r["release_date"] == "2026-11-25" for r in hexed))
        self.assertTrue(all("TLR" not in r["title"] for r in only(rows, role="TRAILER")))

    def test_deleted_trailers_are_left_out_and_held_ones_marked(self):
        flat = next(r["cpl_name"] for r in build()[0] if r["role"] == "TRAILER" and r["title"] == "Drag" and r["format"] == "FLAT")
        scope = flat.replace("_F_", "_S_")
        rows, _ = build(deletes={scope: "Newer"}, kept={flat: ("x", "12/3")})
        drag = only(rows, role="TRAILER", title="Drag")
        self.assertEqual([r["format"] for r in drag], ["FLAT"])
        self.assertIn("running or scheduled", drag[0]["notes"])


class StreamAds(unittest.TestCase):
    def test_sv_week_rows(self):
        rows, _ = build()
        e = only(rows, role="SV_EARLY", cpl_name="Fb-SV early-PG13 20261123")[0]
        self.assertEqual((e["format"], e["rating"], e["start_date"], e["end_date"], e["only_for_title"]),
                         ("SCOPE", "PG-13", "2026-11-23", "2026-11-29", ""))
        self.assertEqual(e["runtime_sec"], "656.417")
        self.assertEqual(len(only(rows, role="SV_EARLY")) + len(only(rows, role="SV_LATE")), 18)

    def test_feature_specific_sv_ad_uses_the_title_and_says_when_the_feature_is_missing(self):
        rows, _ = build()
        g = only(rows, role="SV_LATE", only_for_title="Godzilla Zero")
        self.assertEqual({r["start_date"] for r in g}, {"2026-11-16", "2026-11-23"})
        self.assertTrue(all(r["rating"] == "R" and "not on the servers" in r["notes"] for r in g))

    def test_special_sv_ad_takes_the_exact_feature_title_when_the_feature_is_installed(self):
        FILMS["GODZILLAZERO"] = {"ok": True, "title": "Godzilla Zero", "release": "2026-11-20", "rating": "PG-13"}

        def m(inst):
            inst["GodzillaZero_FTR_S_EN-EN-CCAP_US-PG13_51-HI_4K_WB_20261120_DLX_SMPTE_OV"] = {
                "hosts": {"Projector 1"}, "kind": "feature", "cpls": {"x"}, "dur": {"Projector 1": 6000.0}, "ffec": {"Projector 1": 5600.0}}
        try:
            rows, _ = build(m)
        finally:
            del FILMS["GODZILLAZERO"]
        self.assertTrue(all(r["notes"] == "" for r in only(rows, role="SV_LATE", only_for_title="Godzilla Zero")))

    def test_next_week_sv_alert_waits_until_three_days_before(self):
        self.assertFalse(any("SV ads" in a for a in build()[1]))
        self.assertFalse(any("SV ads" in a for a in build(when=date(2026, 11, 26))[1]))      # Thursday, the pairs usually land overnight
        _, alerts = build(when=date(2026, 11, 27))
        msg = next(a for a in alerts if "SV ads" in a)
        self.assertIn("11/30", msg)
        self.assertIn("early PG-13", msg)
        self.assertIn("late R", msg)

    def test_next_week_alert_clears_when_the_pairs_arrive(self):
        def m(inst):
            for rating in ("G", "PG", "PG13", "R"):
                for pos in ("early", "late"):
                    inst["Fb-SV %s-%s 20261130" % (pos, rating)] = {"hosts": {"Projector 1"}, "kind": "Advertisement", "cpls": {pos + rating},
                                                                   "dur": {"Projector 1": 300.0}, "ffec": {}}
        _, alerts = build(m, when=date(2026, 11, 27))
        self.assertFalse(any("SV ads" in a for a in alerts), alerts)


class CokeChevyMarquee(unittest.TestCase):
    def test_coke_gen_dates_from_the_printout_flight_line(self):
        rows, _ = build()
        coke = only(rows, role="COKE")
        self.assertEqual(sorted(r["format"] for r in coke), ["FLAT", "SCOPE"])
        self.assertTrue(all((r["rating"], r["start_date"], r["end_date"], r["only_for_title"]) == ("ALL", "2026-10-30", "2026-12-03", "")
                            for r in coke))

    def test_coke_without_dates_is_left_out_with_an_alert(self):
        rows, alerts = build(printout=PRINTOUT[1:])
        self.assertEqual(only(rows, role="COKE"), [])
        self.assertTrue(any("Coke flight 11" in a for a in alerts))

    def test_a_replaced_coke_flight_runs_until_the_next_one_starts_then_goes_quiet(self):
        from datetime import date
        listed = {12: ("2026-12-04", "2026-12-31")}
        wed, fri = date(2026, 12, 2), date(2026, 12, 4)
        # never seen on the Printout: the flight just before runs through the day before, older ones are ignored
        self.assertEqual(ta.coke_window({}, 11, listed, {10, 11, 12}, wed), ("", "2026-12-03"))
        self.assertEqual(ta.coke_window({}, 10, listed, {10, 11, 12}, wed), "")
        self.assertEqual(ta.coke_window({}, 11, listed, {11, 12}, fri), "")
        # remembered dates are used when it was seen before
        S = {"coke_flights": {"11": ["2026-10-30", "2026-12-03"]}}
        self.assertEqual(ta.coke_window(S, 11, listed, {11, 12}, wed), ("2026-10-30", "2026-12-03"))
        self.assertEqual(ta.coke_window(S, 11, listed, {11, 12}, fri), "")
        # a newer flight that has not been typed in yet is still reported
        self.assertIsNone(ta.coke_window({}, 13, listed, {12, 13}, wed))
        self.assertIsNone(ta.coke_window({}, 12, {}, {12}, wed))

    def test_gpg_rows_only_with_a_titles_line_and_no_nagging_without(self):
        def m(inst):
            for fmt in "SF":
                inst["KO60-FLT12-GPG_ADV_%s_EN-XX_US_51_2K_KO_20261201_CC_IOP_OV" % fmt] = {
                    "hosts": {"Projector 1"}, "kind": "advertisement", "cpls": {"g" + fmt}, "dur": {"Projector 1": 60.917}, "ffec": {}}
        p = PRINTOUT + [["", "", "", ""]]
        p[0] = ["2026 Coke Flight 11", "10/30 - 12/3", "", ""]
        p = [["Coke Flight 12", "12/4 - 1/7", "", ""]] + p
        rows, alerts = build(m, printout=p)
        self.assertFalse(any("GPG" in a for a in alerts))
        self.assertEqual(only(rows, role="COKE", notes="GPG flight 12"), [])
        rows, alerts = build(m, printout=p + [["GPG TITLES: Hexed, The Cat in the Hat", "", "", ""]])
        gpg = only(rows, role="COKE", notes="GPG flight 12")
        self.assertEqual(sorted({r["only_for_title"] for r in gpg}), ["Hexed", "The Cat in the Hat"])
        self.assertTrue(all(r["rating"] == "G,PG" and r["end_date"] == "2027-01-07" for r in gpg))
        self.assertFalse(any("active at the same time" in a for a in alerts), alerts)

    def test_chevy_pairs_and_exact_dates_split_on_11_25_and_11_26(self):
        rows, alerts = build()
        ch = {r["cpl_name"]: r for r in only(rows, role="CHEVY")}
        self.assertEqual(len(ch), 4)
        old = [r for n, r in ch.items() if ".0726." in n]
        new = [r for n, r in ch.items() if ".1126." in n]
        self.assertEqual({(r["start_date"], r["end_date"]) for r in old}, {("2026-11-20", "2026-11-25")})
        self.assertEqual({(r["start_date"], r["end_date"]) for r in new}, {("2026-11-26", "2026-12-31")})
        self.assertEqual(sorted(r["format"] for r in new), ["FLAT", "SCOPE"])
        self.assertFalse(any("active at the same time" in a for a in alerts), alerts)

    def test_chevy_without_dates_is_left_out(self):
        rows, alerts = build(printout=[r for r in PRINTOUT if "Chevy" not in r[0]])
        self.assertEqual(only(rows, role="CHEVY"), [])
        self.assertEqual(len([a for a in alerts if "Chevy" in a]), 4)

    def test_chevy_dates_from_a_campaign_email_beat_the_printout_and_a_disagreement_alerts(self):
        S = ta.new_state()
        S["specials"]["k"] = {"ids": ["TRL.GMC.1126.477", "TRL.GMC.1126.478"], "brand": "GMC", "placement": "Trailer",
                              "start": "2026-11-27", "end": "2026-12-31", "received": "2026-11-20", "alerts": [], "exclude": [], "length": 60}
        rows, alerts = build(state=S)
        new = [r for r in only(rows, role="CHEVY") if ".1126." in r["cpl_name"]]
        self.assertEqual({r["start_date"] for r in new}, {"2026-11-27"})
        self.assertTrue(any("Printout says" in a for a in alerts))

    def test_preshow_and_rating_cards(self):
        rows, _ = build()
        self.assertEqual(sorted((r["format"], r["runtime_sec"]) for r in only(rows, role="PRESHOW")),
                         [("FLAT", "31.958"), ("SCOPE", "31.958")])
        cards = only(rows, role="RATING_CARD")
        self.assertEqual(len(cards), 8)
        self.assertEqual({r["rating"] for r in cards}, {"G", "PG", "PG-13", "R"})
        self.assertTrue(all(r["runtime_sec"] == "5.042" for r in cards))

    def test_marquee_found_by_brand_name_from_the_printout_row(self):
        rows, _ = build()
        mq = only(rows, role="MARQUEE")
        self.assertEqual(sorted(r["format"] for r in mq), ["FLAT", "SCOPE"])
        self.assertTrue(all((r["rating"], r["start_date"], r["end_date"]) == ("G,PG,PG-13", "2026-11-17", "2026-11-22") for r in mq))
        self.assertTrue(all("brand name" in r["notes"] for r in mq))

    def test_geico_from_the_email_skips_josephine_and_counts_120_seconds(self):
        S = ta.new_state()
        ta.TODAY_OVERRIDE = MONDAY
        try:
            c = ta.parse_campaign("Geico MARQUEE Campaign", "Starting THURSDAY, November 26th, GEICO will be taking over the MARQUEE "
                                  "position and will run up to and including Sunday, December 27th\nThe spot is :120 seconds & is to run "
                                  "on ALL FEATURES EXCEPT JOSEPHINE\nMAR.GEI.1126.532\nMAR.GEI.1126.533\n", MONDAY, "")
            ta.apply_campaign(S, c, "Geico MARQUEE Campaign", MONDAY, [])
        finally:
            ta.TODAY_OVERRIDE = None
        for a in S["ads"].values():
            a.update(status="done", cpls=[{"id": "ggg", "title": "MAR.GEI.1126.532_geico26hol_flat"}])

        def m(inst):
            inst["MAR.GEI.1126.532_geico26hol_flat"] = {"hosts": {"Projector 1", "Projector 2"}, "kind": "Advertisement",
                                                        "cpls": {"ggg"}, "dur": {"Projector 1": 120.083, "Projector 2": 120.083}, "ffec": {}}
        rows, alerts = build(m, state=S)
        g = only(rows, role="MARQUEE", cpl_name="MAR.GEI.1126.532_geico26hol_flat")[0]
        self.assertEqual((g["format"], g["rating"], g["start_date"], g["end_date"], g["runtime_sec"], g["except_titles"]),
                         ("FLAT", "ALL", "2026-11-26", "2026-12-27", "120.083", "Josephine"))
        self.assertFalse(any("active at the same time" in a for a in alerts), alerts)

    def test_late_marquee_named_by_asset_id_is_found_from_the_printout(self):
        printout = PRINTOUT + [["Geico ( .532 & .533)", "11/26 - 12/27", "Late Marquee", "All Ratings (not Josephine)"]]
        names = {"MAR.GEI.1126.532_geicohol120_flat": "advertisement", "TRL.GEI.1126.533_geicohol120_scope": "trailer"}

        def add(inst):
            for i, (n, kind) in enumerate(names.items()):
                inst[n] = {"hosts": {"Projector 1"}, "kind": kind, "cpls": {"geico%d" % i},
                           "dur": {"Projector 1": 120.0}, "ffec": {}}

        rows, _ = build(add, printout=printout, when=date(2026, 12, 3))
        got = {r["cpl_name"]: r for r in rows if r["cpl_name"] in names}
        self.assertEqual({(r["role"], r["format"]) for r in got.values()}, {("MARQUEE", "FLAT"), ("MARQUEE", "SCOPE")})
        for r in got.values():
            self.assertEqual((r["start_date"], r["end_date"], r["rating"], r["except_titles"]),
                             ("2026-11-26", "2026-12-27", "ALL", "Josephine"))
        self.assertTrue(only(rows, role="CHEVY"))

    def test_two_marquee_ads_on_the_same_days_alert(self):
        def m(inst):
            inst["google-mb-marquee-flat2"] = {"hosts": {"Projector 1"}, "kind": "Advertisement", "cpls": {"q"}, "dur": {"Projector 1": 60.0}, "ffec": {}}
        S = ta.new_state()
        S["specials"]["k"] = {"ids": ["MAR.GOO.1126.555"], "brand": "GOO", "placement": "Late Marquee", "start": "2026-11-20",
                              "end": "2026-11-27", "received": "2026-11-12", "alerts": [], "exclude": [], "length": 60}
        _, alerts = build(m, state=S)
        self.assertTrue(any("two MARQUEE FLAT ads are active" in a for a in alerts), alerts)


class RunLengths(unittest.TestCase):
    def test_a_projector_mismatch_alerts_and_uses_projector_1(self):
        def m(inst):
            inst["Hexed-wshr_FTR-2D_F_EN-EN-CCAP_US-PG_51-HI-VI_2K_WDAS_20261029_WDS_SMPTE_OV"]["dur"]["Projector 2"] = 6570.0
        rows, alerts = build(m)
        self.assertEqual(only(rows, role="FEATURE", title="Hexed")[0]["runtime_sec"], "6568.208")
        self.assertTrue(any("differs between the projectors" in a for a in alerts))

    def test_missing_run_length_is_blank_and_alerts(self):
        def m(inst):
            inst["PG_RTG_F_EN-XX_2K_20251001"]["dur"] = {}
        rows, alerts = build(m)
        self.assertEqual(only(rows, role="RATING_CARD", cpl_name="PG_RTG_F_EN-XX_2K_20251001")[0]["runtime_sec"], "")
        self.assertTrue(any("no run length for PG_RTG_F" in a for a in alerts))

    def test_nothing_unrelated_is_written(self):
        rows, _ = build()
        names = {r["cpl_name"] for r in rows}
        self.assertFalse(any(n.startswith(("FeaturePresentation", "Black MOS", "RealD", "GDC_LOGO")) for n in names))

    def test_build_plan_carries_run_lengths_from_the_scan(self):
        by_host = {}
        with open(os.path.join(HERE, "fixtures", "installed_dump_sample.csv"), newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                by_host.setdefault(r["projector"], []).append({"name": r["name"], "kind": r["kind"], "issue": r["issue"],
                                                                "cpl": r["cpl_id"], "folder": r["folder"],
                                                                "dur": float(r["dur_sec"]) if r["dur_sec"] else None,
                                                                "ffec": float(r["ffec_sec"]) if r["ffec_sec"] else None})
        ta.TODAY_OVERRIDE = MONDAY
        try:
            plan = ta.build_plan(ta.new_state(), ta.Rules([]), by_host)
        finally:
            ta.TODAY_OVERRIDE = None
        d = plan["inst"]["Hexed-wshr_FTR-2D_F_EN-EN-CCAP_US-PG_51-HI-VI_2K_WDAS_20261029_WDS_SMPTE_OV"]
        self.assertEqual((d["dur"]["Projector 1"], d["dur"]["Projector 2"], d["ffec"]["Projector 1"]), (6568.208, 6568.208, 5925.0))


class WholeRun(unittest.TestCase):
    """run_cycle end to end with the projectors, the sheet and TMDB faked out."""

    def test_a_run_pushes_the_playlist_data_tab_and_a_second_run_is_unchanged(self):
        import tempfile
        pushes = []
        by_host = {}
        with open(os.path.join(HERE, "fixtures", "installed_dump_sample.csv"), newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                by_host.setdefault(r["projector"], []).append({"name": r["name"], "kind": r["kind"], "issue": r["issue"], "cpl": r["cpl_id"],
                                                                "folder": r["folder"], "dur": float(r["dur_sec"]) if r["dur_sec"] else None,
                                                                "ffec": float(r["ffec_sec"]) if r["ffec_sec"] else None})

        def fake_sheet(action, extra=None):
            if action == "printout":
                return {"ok": True, "lines": PRINTOUT}
            if action == "rules":
                return {"ok": True, "rules": []}
            if action == "push":
                pushes.append(extra)
                return {"ok": True, "summary": "ok"}
            return {"ok": True}

        tmp = tempfile.mkdtemp()
        saved = {k: getattr(ta, k) for k in ("DATA", "STATE_FILE", "LOG_FILE", "ADS_ENABLED", "SHEET_URL", "SHEET_TOKEN", "sheet_call",
                                              "ftp_scan_host", "resolve_film", "TODAY_OVERRIDE", "BULL_DIR")}
        try:
            ta.DATA, ta.STATE_FILE, ta.LOG_FILE = tmp, os.path.join(tmp, "s.json"), os.path.join(tmp, "l.log")
            ta.BULL_DIR = os.path.join(tmp, "bulletins")
            ta.ADS_ENABLED, ta.SHEET_URL, ta.SHEET_TOKEN = False, "http://x", "t"
            ta.sheet_call = fake_sheet
            ta.ftp_scan_host = lambda label, host, hs: by_host[label]
            ta.resolve_film = lambda S, rules, slug, hint: dict(lookup(slug, hint), id=slug.upper(), src="fake")
            ta.TODAY_OVERRIDE = MONDAY
            ta.run_cycle(dry=False)
            ta.run_cycle(dry=False)
        finally:
            for k, v in saved.items():
                setattr(ta, k, v)
        self.assertEqual(len(pushes), 1, "the second run changes nothing so it does not push again")
        tab = [t for t in pushes[0]["tabs"] if t["name"] == "Playlist Data"][0]
        self.assertEqual(tab["headers"], ta.PD_HEADER)
        self.assertTrue(tab["plain"])
        self.assertGreater(len(tab["rows"]), 40)
        self.assertEqual({r[0] for r in tab["rows"]}, {"FEATURE", "TRAILER", "SV_EARLY", "SV_LATE", "COKE", "CHEVY", "MARQUEE", "PRESHOW", "RATING_CARD", "KDM"})


class Upload(unittest.TestCase):
    """The same whole run, with a playlist app that takes uploads."""

    def run_twice(self, app, runs=2, sheet_rules=None):
        import tempfile
        pushes, posts, asked = [], [], []
        by_host = {}
        with open(os.path.join(HERE, "fixtures", "installed_dump_sample.csv"), newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                by_host.setdefault(r["projector"], []).append({"name": r["name"], "kind": r["kind"], "issue": r["issue"], "cpl": r["cpl_id"],
                                                                "folder": r["folder"], "dur": float(r["dur_sec"]) if r["dur_sec"] else None,
                                                                "ffec": float(r["ffec_sec"]) if r["ffec_sec"] else None})

        def fake_sheet(action, extra=None):
            asked.append(action)
            if action == "push":
                pushes.append(extra)
            return {"ok": True, "lines": PRINTOUT, "rules": sheet_rules or []}

        def fake_http(url, data=None, headers=None, timeout=60):
            if app.get("pairing"):
                import hashlib
                if url.endswith("/api/pair"):
                    app.setdefault("asked", []).append(data)
                    return {"status": "pending"}
                key = headers["Authorization"][7:]
                if not app.get("approved") or hashlib.sha256(key.encode()).hexdigest() != app["asked"][0]["id"]:
                    raise urllib.error.HTTPError(url, 401, "no", {}, None)
            if app.get("old_rule") and "/api/script" in url:
                raise ValueError("a login page, not JSON")
            if not url.startswith("http://app/api/in-use" if app.get("old_rule") else "http://app/api/script"):
                raise AssertionError(url)
            if app.get("down"):
                raise OSError("down")
            if data is None:
                return {"trailers": [], "problems": [], "upload": True, "mark": app.get("mark", ""), "rules": app.get("rules")}
            posts.append(data)
            app["mark"] = data["mark"]
            if "rules" in data and app.get("rules") is None:
                app["rules"] = data["rules"]
            return {"ok": True}

        tmp = tempfile.mkdtemp()
        new = {"DATA": tmp, "STATE_FILE": os.path.join(tmp, "s.json"), "LOG_FILE": os.path.join(tmp, "l.log"), "BULL_DIR": os.path.join(tmp, "b"),
               "ADS_ENABLED": False, "SHEET_URL": "http://x", "SHEET_TOKEN": "t", "PLAYLIST_APP_URL": "http://app/", "PLAYLIST_APP_TOKEN": "" if app.get("pairing") else "k", "main_post": lambda S, t: app.setdefault("told", []).append(t) or True,
               "sheet_call": fake_sheet, "http_json": fake_http, "ftp_scan_host": lambda label, host, hs: by_host[label],
               "resolve_film": lambda S, rules, slug, hint: dict(lookup(slug, hint), id=slug.upper(), src="fake"), "TODAY_OVERRIDE": MONDAY}
        saved = {k: getattr(ta, k) for k in new}
        try:
            for k, v in new.items():
                setattr(ta, k, v)
            for i in range(runs):
                if app.get("down_after") == i:
                    app["down"] = True
                if app.get("pairing") and i == 2:
                    app["approved"] = True
                ta.run_cycle(dry=False)
        finally:
            for k, v in saved.items():
                setattr(ta, k, v)
        return pushes, posts, asked

    def test_uploads_once_and_the_sheet_only_keeps_the_printout_data(self):
        rules = [{"slug": "Hexed", "action": "KEEP", "tmdb": "", "release": "", "note": ""}]
        app = {}
        pushes, posts, asked = self.run_twice(app, 3, rules)
        self.assertEqual(len(posts), 1, "nothing changed, so nothing is sent again")
        self.assertEqual(posts[0]["rules"], rules, "the rules move over")
        self.assertEqual(asked.count("rules"), 1, "after that the sheet is not asked for them")
        pd = [t for t in posts[0]["tabs"] if t["name"] == "Playlist Data"][0]
        self.assertEqual(pd["headers"], ta.PD_HEADER)
        self.assertGreater(len(pd["rows"]), 30)
        self.assertEqual(len(pushes), 1)
        rows = {t["name"]: t["rows"] for t in pushes[0]["tabs"]}
        self.assertGreater(len(rows["Currently Downloaded"]), 10)
        self.assertIn("specials", pushes[0])
        for name in rows:
            if name != "Currently Downloaded":
                self.assertEqual(len(rows[name]), 1, name)
                self.assertIn("moved", rows[name][0][0])

    def test_a_pc_without_a_token_asks_once_a_day_and_uploads_after_approval(self):
        app = {"pairing": True}
        pushes, posts, _ = self.run_twice(app, 4)
        self.assertEqual(len({a["id"] for a in app["asked"]}), 1, "same key every run")
        code = ("%s-%s" % (app["asked"][0]["id"][:4], app["asked"][0]["id"][4:8])).upper()
        self.assertEqual(len([t for t in app["told"] if code in t]), 1)
        self.assertEqual(len(posts), 1)
        self.assertGreater(len([t for t in pushes[0]["tabs"] if t["name"] == "Playlist Data"][0]["rows"]), 30, "the sheet stays complete while waiting")

    def test_a_proxy_that_only_lets_the_old_path_through_still_works(self):
        _, posts, _ = self.run_twice({"old_rule": True})
        self.assertEqual(len(posts), 1)

    def test_app_down_from_the_start_keeps_the_sheet_complete(self):
        pushes, posts, _ = self.run_twice({"down": True})
        self.assertEqual(posts, [])
        self.assertGreater(len([t for t in pushes[0]["tabs"] if t["name"] == "Playlist Data"][0]["rows"]), 30)

    def test_a_short_outage_does_not_bring_the_tabs_back_or_use_the_old_rules(self):
        pushes, posts, asked = self.run_twice({"down_after": 1}, 3)
        self.assertEqual((len(pushes), len(posts), asked.count("rules")), (1, 1, 1))


class BuilderCrash(unittest.TestCase):
    def test_a_bug_in_the_builder_never_stops_the_run(self):
        import tempfile
        by_host = {"Projector 1": [], "Projector 2": []}
        tmp = tempfile.mkdtemp()
        saved = {k: getattr(ta, k) for k in ("DATA", "STATE_FILE", "LOG_FILE", "ADS_ENABLED", "SHEET_URL", "SHEET_TOKEN", "sheet_call",
                                              "ftp_scan_host", "playlist_data", "TODAY_OVERRIDE", "BULL_DIR")}
        pushed = []

        def fake_sheet(action, extra=None):
            if action == "push":
                pushed.append(extra)
            return {"ok": True, "lines": [], "rules": []}

        def boom(*a, **k):
            raise ValueError("boom")
        try:
            ta.DATA, ta.STATE_FILE, ta.LOG_FILE = tmp, os.path.join(tmp, "s.json"), os.path.join(tmp, "l.log")
            ta.BULL_DIR = os.path.join(tmp, "b")
            ta.ADS_ENABLED, ta.SHEET_URL, ta.SHEET_TOKEN = False, "http://x", "t"
            ta.sheet_call, ta.ftp_scan_host, ta.playlist_data = fake_sheet, (lambda l, h, hs: by_host[l]), boom
            ta.TODAY_OVERRIDE = MONDAY
            _, plan, _ = ta.run_cycle(dry=False)
        finally:
            for k, v in saved.items():
                setattr(ta, k, v)
        self.assertEqual(len(pushed), 1)
        self.assertNotIn("Playlist Data", [t["name"] for t in pushed[0]["tabs"]])
        self.assertTrue(any("could not be built" in a for a in plan["pd_alerts"]))


class PrintoutParsing(unittest.TestCase):
    def test_block_from_the_real_printout(self):
        p = ta.parse_printout(PRINTOUT, MONDAY)
        self.assertEqual(p["coke"], {11: ("2026-10-30", "2026-12-03")})
        self.assertEqual(p["gpg_titles"], [])
        self.assertEqual([(s["brand"], sorted(s["nums"]), s["start"], s["end"]) for s in p["specials"]],
                         [("Chevy", ["146", "147"], "2026-11-20", "2026-11-25"), ("Chevy", ["477", "478"], "2026-11-26", "2026-12-31"),
                          ("Google", ["339", "347"], "2026-11-17", "2026-11-22")])

    def test_year_follows_the_calendar_around_new_year(self):
        self.assertEqual(ta.parse_month_day_range("12/28 - 1/3", date(2026, 12, 30)), ("2026-12-28", "2027-01-03"))
        self.assertEqual(ta.parse_month_day_range("1/2 - 1/10", date(2026, 12, 30)), ("2027-01-02", "2027-01-10"))
        self.assertIsNone(ta.parse_month_day_range("no dates here", MONDAY))


if __name__ == "__main__":
    unittest.main()
