"""Unit tests for the Python engine (stdlib unittest, no deps).

    python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest
import zipfile
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import whoops  # noqa: E402

FIX = os.path.join(os.path.dirname(__file__), "fixtures")
NY = whoops.get_tz("America/New_York")


class AppleHealthTests(unittest.TestCase):
    def _samples(self, source):
        with open(os.path.join(FIX, "apple_health.xml"), encoding="utf-8") as f:
            return whoops._samples_apple(f, source)

    def test_exact_type_match_excludes_hrv(self):
        samples, notes = self._samples("whoop")
        # 3 WHOOP HR records only — HRV (85ms) and HR-recovery (33) must not leak in
        self.assertEqual(sorted(v for _, v in samples), [62.0, 64.0, 66.0])
        self.assertEqual(notes, [])

    def test_source_any_includes_watch_hr_only(self):
        samples, _ = self._samples("any")
        self.assertEqual(sorted(v for _, v in samples), [62.0, 64.0, 66.0, 95.0])

    def test_fallback_note_when_source_missing(self):
        samples, notes = self._samples("garmin")
        self.assertEqual(len(samples), 4)  # falls back to all HR sources
        self.assertTrue(any("garmin" in n for n in notes))


class JsonTests(unittest.TestCase):
    def test_bad_rows_skipped(self):
        with open(os.path.join(FIX, "hr_messy.json")) as f:
            samples = whoops._samples_json(f, timezone.utc)
        self.assertEqual([v for _, v in samples], [62.0, 68.0])


class IcsTests(unittest.TestCase):
    def _load(self, **kw):
        lo = datetime(2026, 6, 1, tzinfo=timezone.utc).timestamp()
        hi = datetime(2026, 6, 15, tzinfo=timezone.utc).timestamp()
        return whoops.load_calendar(os.path.join(FIX, "cal.ics"), NY,
                                    kw.get("me", "ed@corp.com"), {},
                                    rng=(lo, hi))

    def test_recurrence_override_and_cancel(self):
        meetings = self._load()
        standups = [m for m in meetings if m.title == "standup"]
        # daily Mon-Fri = 5, minus Wed (moved to 14:00 override) and Thu (cancelled)
        self.assertEqual(len(standups), 4)
        starts = sorted(datetime.fromtimestamp(m.start, NY).strftime("%a %H:%M")
                        for m in standups)
        self.assertIn("Wed 14:00", starts)
        self.assertNotIn("Thu 10:00", starts)

    def test_filters(self):
        meetings = self._load()
        titles = {m.title for m in meetings}
        self.assertNotIn("All day offsite", titles)
        self.assertNotIn("cancelled thing", titles)
        for m in meetings:
            for a in m.attendees:
                self.assertNotIn("ed", a.split("_"))      # self excluded
                self.assertNotIn("room", a)                # rooms excluded
                self.assertNotIn("declined", a)            # declines excluded

    def test_zip_dedupe(self):
        path = "/tmp/whoops_test_cal.zip"
        ics = open(os.path.join(FIX, "cal.ics")).read()
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("a.ics", ics)
            z.writestr("b.ics", ics)
        lo = datetime(2026, 6, 1, tzinfo=timezone.utc).timestamp()
        hi = datetime(2026, 6, 15, tzinfo=timezone.utc).timestamp()
        dup = whoops.load_calendar(path, NY, "ed@corp.com", {}, rng=(lo, hi))
        single = self._load()
        self.assertEqual(len(dup), len(single))


class ScoringTests(unittest.TestCase):
    def test_demo_pipeline_deterministic(self):
        import make_demo
        hr, cal = make_demo.generate("/tmp/whoops_test_demo")
        tz = timezone.utc
        minutes = whoops.load_hr(hr, tz)
        lo, hi = min(minutes) * 60, max(minutes) * 60 + 60
        meetings = whoops.load_calendar(cal, tz, None, {}, rng=(lo, hi))
        s1, _ = whoops.score_meetings(minutes, meetings, 90, 0.5)
        s2, _ = whoops.score_meetings(minutes, meetings, 90, 0.5)
        self.assertEqual([x.dbpm for x in s1], [x.dbpm for x in s2])
        p1, _ = whoops.person_table(s1, 1.0)
        p2, _ = whoops.person_table(s2, 1.0)
        self.assertEqual([r["ridge"] for r in p1], [r["ridge"] for r in p2])


if __name__ == "__main__":
    unittest.main()
