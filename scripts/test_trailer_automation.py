"""Tests for the pure parts of trailer_automation.py. Run:  python -m unittest discover -s scripts -p "test_*.py" """
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("ta", os.path.join(HERE, "trailer_automation.py"))
ta = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ta)
ta.PLAYLIST_APP_DEFAULT = ""      # tests never talk to the real app

NS = "http://www.smpte-ra.org/schemas/429-7/2006/CPL"


def cpl(reels, title="Hexed_FTR-1_F_EN-XX_US-13_51_4K_XX_20261101_SMPTE_OV"):
    body = ""
    for r in reels:
        marks = ""
        if r.get("markers"):
            marks = "<MainMarkers><EditRate>24 1</EditRate><EntryPoint>0</EntryPoint><MarkerList>%s</MarkerList></MainMarkers>" % "".join(
                "<Marker><Label>%s</Label><Offset>%d</Offset></Marker>" % (l, o) for l, o in r["markers"])
        body += ("<Reel><AssetList><MainPicture><EditRate>24 1</EditRate><IntrinsicDuration>%d</IntrinsicDuration>"
                 "<EntryPoint>0</EntryPoint><Duration>%d</Duration></MainPicture>%s</AssetList></Reel>") % (r["frames"], r["frames"], marks)
    return ('<CompositionPlaylist xmlns="%s"><Id>urn:uuid:abc</Id><IssueDate>2026-11-01T00:00:00Z</IssueDate>'
            "<ContentTitleText>%s</ContentTitleText><ContentKind>feature</ContentKind><ReelList>%s</ReelList>"
            "</CompositionPlaylist>") % (NS, title, body)


class CplTiming(unittest.TestCase):
    def test_single_reel_with_ffec(self):
        r = ta.parse_cpl(cpl([{"frames": 24 * 6000, "markers": [("FFOC", 24), ("FFEC", 24 * 5800)]}]).encode())
        self.assertEqual(r["dur"], 6000.0)
        self.assertEqual(r["ffec"], 5800.0)
        self.assertEqual(r["title"], "Hexed_FTR-1_F_EN-XX_US-13_51_4K_XX_20261101_SMPTE_OV")

    def test_ffec_in_second_reel_counts_the_first(self):
        r = ta.parse_cpl(cpl([{"frames": 24 * 3000}, {"frames": 24 * 3000, "markers": [("FFEC", 24 * 2800)]}]).encode())
        self.assertEqual(r["dur"], 6000.0)
        self.assertEqual(r["ffec"], 5800.0)

    def test_no_markers_gives_no_ffec_and_odd_edit_rate(self):
        x = cpl([{"frames": 2398}]).replace("24 1", "24000 1001")
        r = ta.parse_cpl(x.encode())
        self.assertAlmostEqual(r["dur"], 2398 / (24000 / 1001), places=3)
        self.assertIsNone(r["ffec"])

    def test_not_a_cpl(self):
        self.assertIsNone(ta.parse_cpl(b"<PackingList/>"))


class KeepRule(unittest.TestCase):
    def plan(self):
        return {"deletes": {"Ice_TLR-1": "Superseded by TLR-2", "Old_TLR-1": "28 days past release", "Ad 20261116": "Older weekly ad"},
                "managed": {"Ice_TLR-1": {}, "Old_TLR-1": {}}}

    def test_in_use_trailer_is_held_back(self):
        p = self.plan()
        kept = ta.protect_deletes(p, {"Ice_TLR-1": "2026-12-03"}, "")
        self.assertEqual(sorted(kept), ["Ice_TLR-1"])
        self.assertEqual(kept["Ice_TLR-1"][0], "Superseded by TLR-2")
        self.assertIn("12/3", kept["Ice_TLR-1"][1])
        self.assertEqual(sorted(p["deletes"]), ["Ad 20261116", "Old_TLR-1"])

    def test_ads_are_never_held(self):
        p = self.plan()
        ta.protect_deletes(p, {"Ad 20261116": "2026-12-03"}, "")
        self.assertIn("Ad 20261116", p["deletes"])

    def test_app_unreachable_holds_every_trailer_delete(self):
        p = self.plan()
        kept = ta.protect_deletes(p, {}, "could not reach the playlist app")
        self.assertEqual(sorted(kept), ["Ice_TLR-1", "Old_TLR-1"])
        self.assertEqual(list(p["deletes"]), ["Ad 20261116"])

    def test_not_set_up_changes_nothing(self):
        p = self.plan()
        self.assertEqual(ta.protect_deletes(p, None, ""), {})
        self.assertEqual(len(p["deletes"]), 3)


class ContentChangeCampaign(unittest.TestCase):
    TEXT = ("Hello, Starting FRIDAY, November 20th, CHEVY will be taking over the TRAILER PACK position and will run up to and "
            "including THURSDAY, December 31st. They have requested a content change on THURSDAY, NOVEMBER 26th. Both are :60 seconds "
            "& will run on All Ratings\nASSET DETAILS:\nContent #1: (11/20 - 11/25)\nChevy A 60 Flat TRL.GMC.0726.146\nChevy A 60 Scope TRL.GMC.0726.147\n"
            "Content #2: (11/26-12/31)\nChevy B 60 Flat TRL.GMC.1126.477\nChevy B 60 Scope TRL.GMC.1126.478\n"
            "CONTENT DELIVERY:\nContent #1: (11/20 - 11/25)\nFTP: now\nContent #2: (11/26-12/31)\nFTP: now\n"
            "DOWNLOAD LINKS:\nContent #1: (11/20 - 11/25)\nContent #2: (11/26-12/31)\n")
    HTML = "".join('<a href="https://www.dropbox.com/scl/fo/%s/X?rlkey=k&amp;dl=0"><span>%s</span></a>' % (n, lab) for n, lab in (
        ("a1", "TRL.GMC.0726.146_chvyA_flat"), ("a2", "TRL.GMC.0726.147_chvyA_scope"),
        ("b1", "TRL.GMC.1126.477_chvyB_flat"), ("b2", "TRL.GMC.1126.478_chvyB_scope")))

    def test_two_content_blocks_become_two_campaigns(self):
        from datetime import date
        cs = ta.parse_campaigns("CHEVY Trailer Pack Campaign - Starting FRIDAY, November 20th", self.TEXT, date(2026, 11, 19), self.HTML)
        self.assertEqual([(c["start"], c["end"]) for c in cs], [("2026-11-20", "2026-11-25"), ("2026-11-26", "2026-12-31")])
        self.assertEqual(cs[1]["ids"], ["TRL.GMC.1126.477", "TRL.GMC.1126.478"])
        self.assertIn("/b1/", cs[1]["flat_url"])
        self.assertIn("/b2/", cs[1]["scope_url"])
        self.assertIn("/a1/", cs[0]["flat_url"])
        self.assertEqual(cs[1]["length"], 60)

    def test_old_merged_entry_is_replaced(self):
        from datetime import date
        from email.message import EmailMessage
        ta.TODAY_OVERRIDE = date(2026, 11, 30)
        try:
            S = ta.new_state()
            ids = ["TRL.GMC.0726.146", "TRL.GMC.0726.147", "TRL.GMC.1126.477", "TRL.GMC.1126.478"]
            S["specials"]["|".join(ids) + "|2026-11-20|2026-12-31"] = {"ids": ids, "brand": "GMC", "placement": "Trailer", "start": "2026-11-20",
                                                                       "end": "2026-12-31", "received": "2026-11-19", "alerts": [], "exclude": [], "length": 0}
            m = EmailMessage()
            m["From"], m["Subject"], m["Date"] = "x@cinemaproductionsinc.com", "CHEVY Trailer Pack Campaign - Starting FRIDAY, November 20th", "Thu, 19 Nov 2026 09:10:04 -0600"
            m.set_content("<p>" + self.TEXT.replace("\n", "<br>") + "</p>" + self.HTML, subtype="html")
            ta.apply_message(S, m, "campaign", [])
            self.assertEqual(len(S["specials"]), 2)
            self.assertTrue(all(v["end"] != "2026-12-31" or v["start"] == "2026-11-26" for v in S["specials"].values()))
        finally:
            ta.TODAY_OVERRIDE = None


class SpecialAdEmail(unittest.TestCase):
    TEXT = ("Hello,\n\nStarting THURSDAY, November 26th, GEICO will be taking over the MARQUEE\n"
            "position and will run up to and including Sunday, December 27th\n\n"
            "The spot is :120 seconds & is to run on ALL FEATURES EXCEPT JOSEPHINE\n\n"
            "Geico Holiday Special Rev 120 Flat\nMAR.GEI.1126.532\nGeico Holiday Special Rev 120 Scope\nMAR.GEI.1126.533\n")
    HTML = ('<p>Flat:</p><a href="https://www.dropbox.com/scl/fo/aaa/BBB?rlkey=k1&amp;st=s1&amp;dl=0" title="x">'
            '<span>MAR.GEI.1126.532_geico26hol_flat</span></a><p>Scope:</p>'
            '<a href="https://www.dropbox.com/scl/fo/ccc/DDD?rlkey=k2&amp;st=s2&amp;dl=0"><span>MAR.GEI.1126.533_geico26hol_scope</span></a>')
    SUBJ = "Geico MARQUEE Campaign - Starting THURSDAY, 11/26"

    def parse(self):
        from datetime import date
        return ta.parse_campaign(self.SUBJ, self.TEXT, date(2026, 11, 23), self.HTML)

    def test_dates_brand_length_and_exclusion(self):
        c = self.parse()
        self.assertEqual((c["start"], c["end"]), ("2026-11-26", "2026-12-27"))
        self.assertEqual(c["name"], "Geico")
        self.assertEqual(c["code"], "GEI")
        self.assertEqual(c["length"], 120)
        self.assertEqual(c["exclude"], ["Josephine"])
        self.assertEqual(c["ratings"], "All Ratings")
        self.assertEqual(c["placement"], "Late Marquee")
        self.assertEqual(c["ids"], ["MAR.GEI.1126.532", "MAR.GEI.1126.533"])

    def test_dropbox_links_unescaped_and_forced_to_download(self):
        c = self.parse()
        self.assertIn("&st=s1&", c["flat_url"])
        self.assertTrue(c["scope_url"].endswith("dl=0"))
        d = ta.dropbox_direct(c["flat_url"])
        self.assertTrue(d.endswith("dl=1"))
        self.assertEqual(d.count("dl="), 1)
        self.assertIn("rlkey=k1", d)

    def test_year_rolls_over(self):
        from datetime import date
        c = ta.parse_campaign("X MARQUEE Campaign", "Starting Monday, December 28th, X will be taking over the MARQUEE "
                              "and will run up to and including Sunday, January 10th MAR.XXX.1228.1", date(2026, 12, 20), "")
        self.assertEqual((c["start"], c["end"]), ("2026-12-28", "2027-01-10"))

    def test_apply_queues_two_downloads_and_one_special(self):
        from datetime import date
        S = ta.new_state()
        ta.TODAY_OVERRIDE = date(2026, 11, 23)
        try:
            rep = []
            ta.apply_campaign(S, self.parse(), self.SUBJ, date(2026, 11, 23), rep)
            ta.apply_campaign(S, self.parse(), self.SUBJ, date(2026, 11, 23), rep)       # the same email twice
            self.assertEqual(len(S["specials"]), 1)
            self.assertEqual(len(S["ads"]), 2)
            self.assertTrue(all(u.endswith("dl=1") and a["status"] == "pending" for u, a in S["ads"].items()))
            row = ta.special_rows(S)[0]
            self.assertEqual(row["dates"], "11/26 - 12/27")
            self.assertIn("not Josephine", row["ratings"])
        finally:
            ta.TODAY_OVERRIDE = None

    def test_cielo_hbr_emails_are_ignored_but_weekly_ones_are_not(self):
        self.assertIsNone(ta.classify_message("a@cielocinema.com", "HBR Campaign Ready for Download"))
        self.assertEqual(ta.classify_message("a@cielocinema.com", "Ready for Download: sv weekly"), "cielo_ad")
        self.assertEqual(ta.classify_message("a@cinemaproductionsinc.com", "Geico MARQUEE Campaign"), "campaign")



class AdDownloadAndCleanup(unittest.TestCase):
    """Downloads are faked with a local file, nothing touches the network."""

    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.saved = (ta.ADS_TARGET_ROOT, ta.ADS_ARCHIVE_ROOT, ta._open_url)
        ta.ADS_TARGET_ROOT = os.path.join(self.tmp, "ads")
        ta.ADS_ARCHIVE_ROOT = os.path.join(self.tmp, "archive")

    def tearDown(self):
        import shutil
        ta.ADS_TARGET_ROOT, ta.ADS_ARCHIVE_ROOT, ta._open_url = self.saved
        ta.TODAY_OVERRIDE = None
        shutil.rmtree(self.tmp, ignore_errors=True)

    def fake(self, data, ctype="application/zip", name="Geico_flat.zip"):
        import io

        class Resp(io.BytesIO):
            headers = {"Content-Type": ctype, "Content-Disposition": 'attachment; filename="%s"' % name}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False
        ta._open_url = lambda req, timeout=60: Resp(data)

    def zip_bytes(self):
        import io
        import zipfile
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            z.writestr("Geico_flat/CPL_a.xml", "<x/>")
        return b.getvalue()

    def test_a_zip_is_unpacked_into_the_ads_folder(self):
        self.fake(self.zip_bytes())
        folder, _ = ta.download_ad("https://www.dropbox.com/scl/fo/aaa/BBB?rlkey=k&dl=1")
        self.assertTrue(os.path.isdir(folder))
        self.assertEqual(os.path.basename(folder), "Geico_flat")

    def test_a_web_page_instead_of_a_zip_says_so(self):
        self.fake(b"<html>sign in</html>", "text/html")
        with self.assertRaises(RuntimeError) as cm:
            ta.download_ad("https://www.dropbox.com/scl/fo/aaa/BBB?rlkey=k&dl=1")
        self.assertIn("instead of a ZIP", str(cm.exception))
        self.assertFalse(os.path.isdir(os.path.join(ta.ADS_TARGET_ROOT, "Geico_flat")))

    def test_weekly_folder_is_archived_exactly_seven_days_after_its_date(self):
        from datetime import date
        old = os.path.join(ta.ADS_TARGET_ROOT, "sv_20261123_pg_early_chicago")
        new = os.path.join(ta.ADS_TARGET_ROOT, "sv_20261130_pg_early_chicago")
        os.makedirs(old)
        os.makedirs(new)
        ta.TODAY_OVERRIDE = date(2026, 11, 30)
        S = ta.new_state()
        lines = ta.ads_housekeeping(S)
        self.assertTrue(any("sv_20261123" in l for l in lines), lines)
        self.assertFalse(os.path.isdir(old))
        self.assertTrue(os.path.isdir(new))

    def test_ingest_list_skips_ads_that_are_over(self):
        from datetime import date
        ta.TODAY_OVERRIDE = date(2026, 11, 30)
        for name in ("sv_20261123_pg_early_chicago", "sv_20261130_pg_early_chicago", "geico_special"):
            os.makedirs(os.path.join(ta.ADS_TARGET_ROOT, name))
        S = ta.new_state()
        for i, (name, end) in enumerate((("sv_20261123_pg_early_chicago", ""), ("sv_20261130_pg_early_chicago", ""), ("geico_special", "2026-11-28"))):
            S["ads"]["u%d" % i] = {"status": "done", "folder": os.path.join(ta.ADS_TARGET_ROOT, name), "subj": name, "end": end,
                                   "cpls": [{"id": "id%d" % i, "title": "t"}]}
        out = ta.ads_to_ingest(S, {"inst": {"Projector 1": {"cpls": []}}})
        self.assertEqual(len(out), 1)
        self.assertIn("sv_20261130", out[0])


class KdmsAndLogs(unittest.TestCase):
    KDM = (b'<?xml version="1.0"?><DCinemaSecurityMessage xmlns="http://www.smpte-ra.org/schemas/430-3/2006/ETM">'
           b'<AuthenticatedPublic><ContentTitleText>Hexed_FTR</ContentTitleText><KDMRequiredExtensions><Recipient>'
           b'<X509SubjectName>CN=SR1000-12345,O=GDC</X509SubjectName></Recipient>'
           b'<ContentKeysNotValidBefore>2026-12-04T00:00:00-06:00</ContentKeysNotValidBefore>'
           b'<ContentKeysNotValidAfter>2026-12-10T23:59:00-06:00</ContentKeysNotValidAfter></KDMRequiredExtensions>'
           b'</AuthenticatedPublic></DCinemaSecurityMessage>')

    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.saved = (ta.KDM_DIR, ta.ADS_TARGET_ROOT, ta.ADS_ARCHIVE_ROOT)
        ta.KDM_DIR = os.path.join(self.tmp, "Content", "Keys")
        ta.ADS_TARGET_ROOT = os.path.join(self.tmp, "Content")
        ta.ADS_ARCHIVE_ROOT = os.path.join(self.tmp, "archive")

    def tearDown(self):
        import shutil
        ta.KDM_DIR, ta.ADS_TARGET_ROOT, ta.ADS_ARCHIVE_ROOT = self.saved
        ta.TODAY_OVERRIDE = None
        shutil.rmtree(self.tmp, ignore_errors=True)

    def mail(self, files):
        from email.message import EmailMessage
        m = EmailMessage()
        m["From"], m["Subject"], m["Date"] = "keys@example.com", "KDMs for Hexed", "Mon, 30 Nov 2026 12:00:00 -0600"
        m.set_content("keys attached")
        for name, data in files:
            m.add_attachment(data, maintype="application", subtype="octet-stream", filename=name)
        return m

    def test_loose_and_zipped_kdms_are_saved_and_other_xml_is_not(self):
        import io
        import zipfile
        from datetime import date
        ta.TODAY_OVERRIDE = date(2026, 11, 30)
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            z.writestr("inner/KDM_Hexed_P2.xml", self.KDM)
        S, rep = ta.new_state(), []
        ta.apply_message(S, self.mail([("KDM_Hexed_P1.xml", self.KDM), ("cert.xml", b"<x/>"), ("more.zip", b.getvalue())]), "kdm", rep)
        self.assertEqual(sorted(os.listdir(ta.KDM_DIR)), ["KDM_Hexed_P1.xml", "KDM_Hexed_P2.xml"])
        self.assertIn("Hexed_FTR", rep[0])
        self.assertIn("2026-12-10", rep[0])
        self.assertIn("SR1000-12345", rep[0])
        ta.apply_message(S, self.mail([("KDM_Hexed_P1.xml", self.KDM)]), "kdm", rep)      # the same email again
        self.assertEqual(len(os.listdir(ta.KDM_DIR)), 2)

    def test_an_old_kdm_email_is_ignored(self):
        from datetime import date
        ta.TODAY_OVERRIDE = date(2026, 12, 30)
        S, rep = ta.new_state(), []
        ta.apply_message(S, self.mail([("KDM_Hexed_P1.xml", self.KDM)]), "kdm", rep)
        self.assertFalse(os.path.isdir(ta.KDM_DIR))

    def key(self, title, server="S1", end="2026-12-10T23:59:00-06:00"):
        return (self.KDM.replace(b"Hexed_FTR<", title.encode() + b"<").replace(b"SR1000-12345", server.encode())
                .replace(b"2026-12-10T23:59:00-06:00", end.encode()))

    def listing(self, *sub):
        d = os.path.join(ta.KDM_DIR, *sub)
        return sorted(n for n in os.listdir(d) if n.endswith(".xml")) if os.path.isdir(d) else []

    def test_3d_and_open_caption_keys_go_to_extra_and_are_announced(self):
        from datetime import date
        ta.TODAY_OVERRIDE = date(2026, 12, 2)
        base = "Hexed_%s_S_EN-%s_US-PG13_51-HI-VI_%s_LION_20261028_DLX_%s"
        files = []
        for srv in ("S1", "S2"):
            for n, t in (("ok", base % ("FTR", "EN-CCAP", "4K", "SMPTE_OV")),
                         ("3d", base % ("FTR-3D", "EN-CCAP", "2K", "SMPTE-3D_OV")),
                         ("oc", base % ("FTR", "EN-OCAP", "4K", "SMPTE_VF"))):
                files.append(("%s_%s.xml" % (n, srv), self.key(t, srv)))
        S, rep = ta.new_state(), []
        ta.apply_message(S, self.mail(files), "kdm", rep)
        self.assertEqual(self.listing(), ["ok_S1.xml", "ok_S2.xml"])
        self.assertEqual(self.listing("Extra"), ["3d_S1.xml", "3d_S2.xml", "oc_S1.xml", "oc_S2.xml"])
        sent = []
        old, ta.main_post = ta.main_post, lambda S, t: sent.append(t) or True
        try:
            ta.kdm_cycle(S, [])
            ta.apply_message(S, self.mail(files), "kdm", rep)       # the same email again: nothing new
            ta.kdm_cycle(S, [])
        finally:
            ta.main_post = old
        self.assertEqual(len(sent), 1)
        self.assertIn("2 key(s)", sent[0])
        self.assertIn("4 in Extra", sent[0])

    def test_atmos_key_moves_to_extra_only_when_a_plain_one_exists(self):
        from datetime import date
        ta.TODAY_OVERRIDE = date(2026, 12, 2)
        atmos = self.key("Hexed_FTR_S_EN-XX_US-PG_51-Atmos_2K_X_20261028_DLX_SMPTE_OV")
        plain = self.key("Hexed_FTR_S_EN-XX_US-PG_51_2K_X_20261028_DLX_SMPTE_OV")
        S, rep = ta.new_state(), []
        ta.apply_message(S, self.mail([("atmos.xml", atmos)]), "kdm", rep)
        self.assertEqual(self.listing(), ["atmos.xml"])
        ta.apply_message(S, self.mail([("plain.xml", plain)]), "kdm", rep)
        self.assertEqual(self.listing(), ["plain.xml"])
        self.assertEqual(self.listing("Extra"), ["atmos.xml"])

    def test_expired_keys_are_deleted_from_both_folders_and_old_saves_get_sorted(self):
        from datetime import date
        ta.TODAY_OVERRIDE = date(2026, 12, 2)
        os.makedirs(os.path.join(ta.KDM_DIR, "Extra"))
        three_d = "Hexed_FTR-3D_S_EN-XX_US-PG_51_2K_X_20261028_DLX_SMPTE-3D_OV"
        for path, data in (("gone.xml", self.key("Old_FTR", end="2026-12-01T08:00:00+00:00")),
                           ("Extra/gone2.xml", self.key("Old_FTR", end="2026-11-20T08:00:00+00:00")),
                           ("three.xml", self.key(three_d)), ("keep.xml", self.KDM), ("other.xml", b"<x/>")):
            with open(os.path.join(ta.KDM_DIR, path), "wb") as f:
                f.write(data)
        S = ta.new_state()
        ta.kdm_housekeeping(S)
        self.assertEqual(self.listing(), ["keep.xml", "other.xml"])
        self.assertEqual(self.listing("Extra"), ["three.xml"])
        ta.TODAY_OVERRIDE = date(2026, 12, 11)
        ta.kdm_housekeeping(S)
        self.assertEqual(self.listing(), ["other.xml"])
        self.assertEqual(self.listing("Extra"), [])
        rep = []
        ta.apply_message(S, self.mail([("keep.xml", self.KDM)]), "kdm", rep)      # expired keys are never saved again
        self.assertEqual(self.listing(), ["other.xml"])

    def test_key_list_rows_for_the_playlist_app(self):
        os.makedirs(os.path.join(ta.KDM_DIR, "Extra"))
        data = self.KDM.replace(b"SR1000-12345", b"MD.B15074.SR1000.GDC")
        for path in ("a.xml", "Extra/copy.xml"):
            with open(os.path.join(ta.KDM_DIR, path), "wb") as f:
                f.write(data)
        rows = [dict(zip(ta.PD_HEADER, r)) for r in ta.kdm_rows()]
        self.assertEqual([r["role"] for r in rows], ["KDM", "KDM"])
        self.assertEqual(rows[0]["cpl_name"], "(key list)")
        self.assertEqual((rows[1]["cpl_name"], rows[1]["notes"]), ("Hexed_FTR", "B15074"))
        self.assertRegex(rows[1]["end_date"], r"^\d{4}-\d\d-\d\d \d\d:\d\d$")

    def test_subject_with_kdm_is_classified(self):
        self.assertEqual(ta.classify_message("anyone@example.com", "KDM for Hexed"), "kdm")

    def test_deluxe_key_email_is_classified_by_sender_and_saved_from_its_zip(self):
        import io
        import zipfile
        from datetime import date
        from email.message import EmailMessage
        self.assertEqual(ta.classify_message("Deluxe Keys <digital.keys@bydeluxe.com>",
                                             "1000000 | SOME THEATRE 2 - 1 Title: Hexed"), "kdm")
        ta.TODAY_OVERRIDE = date(2026, 11, 30)
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            for srv in ("GDCS-B00001", "GDCS-B00002"):
                z.writestr("1000_%s_Hexed_FTR_OV_2611260001_2612040200.kdm.xml" % srv, self.KDM.replace(b"SR1000-12345", srv.encode()))
            z.writestr("notes.txt", b"hi")
        m = EmailMessage()
        m["From"], m["Subject"], m["Date"] = "Deluxe Keys <digital.keys@bydeluxe.com>", "1000000 | SOME THEATRE 2 - 1 Title: Hexed", "Mon, 30 Nov 2026 12:00:00 -0600"
        m.set_content("keys")
        m.add_attachment(b.getvalue(), maintype="application", subtype="zip")           # no filename in the disposition, like the real ones
        m.get_payload()[1].set_param("name", "Keys_1000000_SOME_THEATRE_2.zip")
        S, rep = ta.new_state(), []
        ta.apply_message(S, m, "kdm", rep)
        self.assertEqual(len(os.listdir(ta.KDM_DIR)), 2, rep)

    def test_pasted_dropbox_link_is_forced_to_download(self):
        u = ta.dropbox_direct("https://www.dropbox.com/scl/fo/abc/xyz?rlkey=k&st=s&dl=0")
        self.assertIn("dl=1", u)
        self.assertNotIn("dl=0", u)
        self.assertIn("rlkey=k", u)

    def test_version_is_announced_once_per_change(self):
        sent = []
        keep = ta.discord_log
        ta.discord_log = lambda t: sent.append(t) or True
        try:
            S = ta.new_state()
            ta.announce_version(S)
            ta.announce_version(S)
            self.assertEqual(len(sent), 1)
            S["script_ver"] = "oldoldol"
            ta.announce_version(S)
            self.assertEqual(len(sent), 2)
            self.assertIn("oldoldol", sent[1])
        finally:
            ta.discord_log = keep

    def test_run_detail_only_when_something_notable(self):
        self.assertEqual(ta.run_detail(["12:00:00 Gmail: 0 new messages looked at", "12:00:01 Sheet already up to date"]), "")
        out = ta.run_detail(["2026-11-30 12:00:00 Ad download failed (try 1/3): Geico - HTTP 403 from www.dropbox.com (Forbidden)"])
        self.assertIn("HTTP 403", out)
        self.assertTrue(out.startswith("**Run details**"))

    def test_cleanup_reruns_once_after_this_update_even_if_it_ran_today(self):
        from datetime import date
        ta.TODAY_OVERRIDE = date(2026, 11, 30)
        old = os.path.join(ta.ADS_TARGET_ROOT, "sv_20261123_g_Chicago_stuff")        # does not end in _chicago
        os.makedirs(old)
        S = ta.new_state()
        S["ads_cleanup_day"] = "2026-11-30"                                          # what the old script wrote this morning
        lines = ta.ads_housekeeping(S)
        self.assertTrue(any("archived weekly ad sv_20261123" in l for l in lines), lines)
        self.assertEqual(ta.ads_housekeeping(S), [])                                  # and only once


if __name__ == "__main__":
    unittest.main()
