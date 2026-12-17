"""應開診對照表測試（合成 fixture，結構比照官網實測）。
執行：python3 -m unittest discover -s tests -v
"""
import sys
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from clinic import TAIPEI  # noqa: E402
from schedule import (  # noqa: E402
    expected_clinics, parse_closures_html, parse_regweb_html,
    parse_timetable_html, refresh_schedule,
)

FIXTURES = Path(__file__).parent / "fixtures"
NOW = datetime(2026, 12, 17, 21, 40, tzinfo=TAIPEI)  # 週四


class TestParseSchedule(unittest.TestCase):
    def test_timetable_and_self_booked_merge(self):
        html = (FIXTURES / "timetable_dept.html").read_text(encoding="utf-8")
        entries = parse_timetable_html(html, "家醫科")
        self.assertEqual(len(entries), 4)  # 週四3診（甲合併）+ 週五夜診
        thu_morning = [e for e in entries if e["weekday"] == 4 and e["session"] == "morning"]
        self.assertEqual(len(thu_morning), 1)
        self.assertEqual(thu_morning[0]["doctor"], "測試甲")
        self.assertTrue(thu_morning[0]["self_booked"])  # 一般列+自約診續列合併
        thu_evening = [e for e in entries if e["weekday"] == 4 and e["session"] == "evening"]
        self.assertEqual(thu_evening[0]["doctor"], "測試丙")
        self.assertFalse(thu_evening[0]["self_booked"])

    def test_regweb(self):
        html = (FIXTURES / "regweb_dept.html").read_text(encoding="utf-8")
        entries = parse_regweb_html(html, "家醫科")
        self.assertEqual(len(entries), 3)
        thu = {(e["session"]): e for e in entries if e["weekday"] == 4}
        self.assertEqual(thu["evening"]["doctor"], "測試丙")
        self.assertEqual(thu["evening"]["room"], "12")
        self.assertEqual(thu["evening"]["doctor_code"], "3113")
        self.assertTrue(thu["afternoon"]["self_booked"])  # 連結+純文字重複=自約診
        self.assertFalse(thu["morning"]["self_booked"])

    def test_closures(self):
        html = (FIXTURES / "closures.html").read_text(encoding="utf-8")
        closures = parse_closures_html(html)
        self.assertEqual(len(closures), 2)
        self.assertEqual(closures[0], {"date": "2026-12-17", "session": "evening",
                                       "department": "家醫科", "doctor": "測試丙",
                                       "room": "12診"})

    def test_expected_deducts_closure(self):
        sched = {
            "entries": parse_timetable_html(
                (FIXTURES / "timetable_dept.html").read_text(encoding="utf-8"), "家醫科"),
            "closures": parse_closures_html(
                (FIXTURES / "closures.html").read_text(encoding="utf-8")),
        }
        result = expected_clinics(sched, date(2026, 12, 17), "evening")
        self.assertEqual(result["expected"], [])
        self.assertEqual([e["doctor"] for e in result["closed"]], ["測試丙"])


class TestRefreshSchedule(unittest.TestCase):
    def _fake_fetch(self, counter):
        tt = (FIXTURES / "regweb_dept.html").read_text(encoding="utf-8")
        cl = (FIXTURES / "closures.html").read_text(encoding="utf-8")

        def fetch(url, encoding="utf-8", partial_marker=None):
            counter.append(url)
            return cl if "%E5%81%9C" in url or "停診" in url else tt
        return fetch

    def test_first_fetch_then_fresh_no_refetch(self):
        calls = []
        sched = refresh_schedule(None, NOW, delay=0, sleep_fn=lambda s: None,
                                 fetch_fn=self._fake_fetch(calls))
        self.assertEqual(len(calls), 22)  # 21科班表 + 停診公告
        self.assertTrue(sched["entries"])
        self.assertEqual(len(sched["closures"]), 2)
        self.assertEqual(sched["errors"], [])
        calls.clear()
        again = refresh_schedule(sched, NOW + timedelta(hours=2), delay=0,
                                 sleep_fn=lambda s: None,
                                 fetch_fn=self._fake_fetch(calls))
        self.assertEqual(calls, [])  # 未過期不重抓
        self.assertEqual(again["entries"], sched["entries"])

    def test_closures_refetch_next_day_timetable_weekly(self):
        calls = []
        sched = refresh_schedule(None, NOW, delay=0, sleep_fn=lambda s: None,
                                 fetch_fn=self._fake_fetch(calls))
        calls.clear()
        refresh_schedule(sched, NOW + timedelta(days=1), delay=0,
                         sleep_fn=lambda s: None, fetch_fn=self._fake_fetch(calls))
        self.assertEqual(len(calls), 1)  # 只重抓停診公告
        calls.clear()
        refresh_schedule(sched, NOW + timedelta(days=8), delay=0,
                         sleep_fn=lambda s: None, fetch_fn=self._fake_fetch(calls))
        self.assertEqual(len(calls), 22)  # 班表過期全重抓

    def test_failure_keeps_old_and_does_not_raise(self):
        calls = []
        sched = refresh_schedule(None, NOW, delay=0, sleep_fn=lambda s: None,
                                 fetch_fn=self._fake_fetch(calls))

        def boom(url, encoding="utf-8", partial_marker=None):
            raise ConnectionError("斷線")
        failed = refresh_schedule(sched, NOW + timedelta(days=8), delay=0,
                                  sleep_fn=lambda s: None, fetch_fn=boom)
        self.assertEqual(failed["entries"], sched["entries"])     # 舊班表保留
        self.assertEqual(failed["closures"], sched["closures"])   # 舊停診保留
        self.assertTrue(failed["errors"])


if __name__ == "__main__":
    unittest.main()
