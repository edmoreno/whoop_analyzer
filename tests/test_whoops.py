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
    def _parse(self, source):
        with open(os.path.join(FIX, "apple_health.xml"), encoding="utf-8") as f:
            return whoops._samples_apple(f, source)

    def test_exact_type_match_excludes_hrv(self):
        samples, _, _, notes = self._parse("whoop")
        # 3 WHOOP HR records only — HRV (85ms) and HR-recovery (33) must not leak in
        self.assertEqual(sorted(v for _, v in samples), [62.0, 64.0, 66.0])
        self.assertEqual(notes, [])

    def test_source_any_includes_watch_hr_only(self):
        samples, _, _, _ = self._parse("any")
        self.assertEqual(sorted(v for _, v in samples), [62.0, 64.0, 66.0, 95.0])

    def test_fallback_note_when_source_missing(self):
        samples, _, _, notes = self._parse("garmin")
        self.assertEqual(len(samples), 4)  # falls back to all HR sources
        self.assertTrue(any("garmin" in n for n in notes))

    def test_steps_and_workouts_harvested(self):
        _, steps, workouts, _ = self._parse("whoop")
        self.assertEqual(len(steps), 1)
        self.assertEqual(steps[0][2], 180.0)          # 180 steps over 2 min
        self.assertEqual(whoops.bin_steps(steps)[
            int(steps[0][0] // 60)], 90.0)            # -> 90/min
        self.assertEqual(len(workouts), 1)
        self.assertEqual(workouts[0][2], "running")

    def test_excluded_mask(self):
        steps = {100: 95.0, 101: 10.0}
        workouts = [(200 * 60, 202 * 60, "gym")]
        ex = whoops.build_excluded(steps, workouts)
        self.assertEqual(ex, {100, 200, 201})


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
        paths = make_demo.generate("/tmp/whoops_test_demo")
        tz = timezone.utc
        minutes = whoops.load_hr(paths["hr"], tz)
        steps = whoops.load_steps_csv(paths["steps"], tz)
        workouts = whoops.load_workouts_csv(paths["workouts"], tz)
        excluded = whoops.build_excluded(steps, workouts)
        lo, hi = min(minutes) * 60, max(minutes) * 60 + 60
        meetings = whoops.load_calendar(paths["cal"], tz, None, {},
                                        rng=(lo, hi))
        s1, _ = whoops.score_meetings(minutes, meetings, 90, 0.5, excluded)
        s2, _ = whoops.score_meetings(minutes, meetings, 90, 0.5, excluded)
        self.assertEqual([x.dbpm for x in s1], [x.dbpm for x in s2])
        p1, _, _ = whoops.person_table(s1, 1.0)
        p2, _, _ = whoops.person_table(s2, 1.0)
        self.assertEqual([r["ridge"] for r in p1], [r["ridge"] for r in p2])
        self.assertEqual([r["ci"] for r in p1], [r["ci"] for r in p2])

    def test_walking_meeting_flagged_not_modeled(self):
        import make_demo
        paths = make_demo.generate("/tmp/whoops_test_demo")
        tz = timezone.utc
        minutes = whoops.load_hr(paths["hr"], tz)
        steps = whoops.load_steps_csv(paths["steps"], tz)
        workouts = whoops.load_workouts_csv(paths["workouts"], tz)
        excluded = whoops.build_excluded(steps, workouts)
        lo, hi = min(minutes) * 60, max(minutes) * 60 + 60
        meetings = whoops.load_calendar(paths["cal"], tz, None, {},
                                        rng=(lo, hi))
        scored, _ = whoops.score_meetings(minutes, meetings, 90, 0.5, excluded)
        walk = next(s for s in scored if s.m.title == "walk & talk 1:1")
        self.assertGreater(walk.active, 0.9)
        self.assertFalse(walk.modeled)
        self.assertGreater(walk.dbpm, 15)  # raw walking HR, huge and bogus
        rows, _, _ = whoops.person_table(scored, 1.0)
        ios = next(r for r in rows if r["attendee"] == "ios_engg")
        # the walking meeting must not poison ios_engg's count or effect
        self.assertEqual(ios["n"], 9)
        self.assertLess(abs(ios["ridge"]), 4.0)

    def test_dread_ramp_visible(self):
        import make_demo
        paths = make_demo.generate("/tmp/whoops_test_demo")
        tz = timezone.utc
        minutes = whoops.load_hr(paths["hr"], tz)
        lo, hi = min(minutes) * 60, max(minutes) * 60 + 60
        meetings = whoops.load_calendar(paths["cal"], tz, None, {},
                                        rng=(lo, hi))
        scored, _ = whoops.score_meetings(minutes, meetings, 90, 0.5)
        review = next(s for s in scored if s.m.title == "growth review")
        self.assertIsNotNone(review.pre)
        self.assertGreater(review.pre, 2.0)


if __name__ == "__main__":
    unittest.main()
