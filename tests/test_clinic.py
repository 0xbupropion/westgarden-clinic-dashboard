"""合成資料測試（fixtures 明標示，不混入 data/ 正式檔）。
執行：python3 -m unittest discover -s tests -v
"""
import json
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from clinic import (  # noqa: E402
    TAIPEI, append_snapshots, build_analytics, detect_session,
    load_snapshots, parse_progress_xml, prune_snapshots,
)

FIXTURES = Path(__file__).parent / "fixtures"
CAPTURED = datetime(2026, 12, 17, 19, 31, 10, tzinfo=TAIPEI)


def rec(date_s, session, dept, doctor, hh, mm, current, waiting, status="看診中"):
    dt = datetime.fromisoformat(f"{date_s}T{hh:02d}:{mm:02d}:00+08:00")
    return {"captured_at": dt.isoformat(), "date": date_s,
            "weekday": date.fromisoformat(date_s).isoweekday(), "session": session,
            "department": dept, "doctor": doctor, "current_number": current,
            "status": status, "waiting": waiting, "source_time": dt.isoformat()}


class TestParse(unittest.TestCase):
    def test_normal_and_stopped(self):
        xml = (FIXTURES / "progress_normal.xml").read_text(encoding="utf-8")
        records, notices = parse_progress_xml(xml, "家醫科", "evening", CAPTURED)
        self.assertEqual(len(records), 2)
        self.assertEqual(records[0]["doctor"], "測試醫師甲")  # 代碼前綴已移除
        self.assertEqual(records[0]["current_number"], 46)
        self.assertEqual(records[0]["status"], "看診中")
        self.assertEqual(records[0]["waiting"], 27)
        self.assertEqual(records[0]["source_time"], "2026-12-17T19:31:05+08:00")
        self.assertEqual(records[0]["weekday"], 4)  # 2026-12-17 週四
        self.assertIsNone(records[1]["current_number"])
        self.assertEqual(records[1]["status"], "已停診")

    def test_empty(self):
        xml = (FIXTURES / "progress_empty.xml").read_text(encoding="utf-8")
        records, notices = parse_progress_xml(xml, "身心科", "evening", CAPTURED)
        self.assertEqual(records, [])
        self.assertTrue(notices)


class TestSessionDetect(unittest.TestCase):
    def at(self, h, m):
        return datetime(2026, 12, 17, h, m, tzinfo=TAIPEI)

    def test_windows(self):
        self.assertEqual(detect_session(self.at(9, 30)), "morning")
        self.assertEqual(detect_session(self.at(12, 40)), "morning")   # 結束後45分補抓
        self.assertIsNone(detect_session(self.at(13, 0)))
        self.assertEqual(detect_session(self.at(16, 0)), "afternoon")
        self.assertEqual(detect_session(self.at(17, 50)), "evening")
        self.assertEqual(detect_session(self.at(21, 10)), "evening")   # 補抓
        self.assertIsNone(detect_session(self.at(21, 30)))
        self.assertIsNone(detect_session(self.at(3, 0)))


class TestAnalytics(unittest.TestCase):
    def setUp(self):
        # 合成：兩週四夜診同一醫師，號碼單調推進
        self.records = [
            rec("2026-12-10", "evening", "家醫科", "甲", 19, 0, 40, 30),
            rec("2026-12-10", "evening", "家醫科", "甲", 19, 30, 46, 26),  # 12號/時
            rec("2026-12-17", "evening", "家醫科", "甲", 19, 0, 44, 28),
            rec("2026-12-17", "evening", "家醫科", "甲", 19, 30, 50, 24),
            rec("2026-12-17", "evening", "骨科", "乙", 19, 0, 46, 13),
            rec("2026-12-17", "evening", "骨科", "乙", 19, 5, 47, 12),  # 區間<10分不算速度? 總跨度5分
        ]
        self.a = build_analytics(self.records, CAPTURED)

    def test_daily_sessions_speed_peak(self):
        ds = [d for d in self.a["daily_sessions"]
              if d["doctor"] == "甲" and d["date"] == "2026-12-17"][0]
        self.assertEqual(ds["peak_estimated_total"], 74)  # max(44+28, 50+24)
        self.assertEqual(ds["speed_per_hour"], 12.0)
        self.assertEqual(ds["last_waiting"], 24)
        # 19:30 + 24/12 小時 = 21:30
        self.assertTrue(ds["estimated_end_time"].startswith("2026-12-17T21:30"))
        yi = [d for d in self.a["daily_sessions"] if d["doctor"] == "乙"][0]
        self.assertIsNone(yi["speed_per_hour"])  # 跨度不足10分鐘

    def test_doctor_stats_heatmap_forecast(self):
        jia = [d for d in self.a["doctor_stats"] if d["doctor"] == "甲"][0]
        self.assertEqual(jia["session_count"], 2)
        self.assertEqual(jia["avg_speed_per_hour"], 12.0)
        cell = [h for h in self.a["weekday_session_heatmap"]
                if h["weekday"] == 4 and h["session"] == "evening"][0]
        self.assertEqual(cell["sample_days"], 2)
        # 12/10 總和72；12/17 總和74+59=133；平均102.5
        self.assertEqual(cell["avg_daily_peak_total_sum"], 102.5)
        fc = self.a["forecast_next_7_days"]
        self.assertEqual(len(fc), 21)  # 7天 x 3時段扁平清單
        thu_eve = [f for f in fc if f["weekday"] == 4 and f["session"] == "evening"][0]
        self.assertEqual(thu_eve["status"], "ok")
        self.assertFalse(thu_eve["insufficient"])
        self.assertEqual(thu_eve["sample_days"], 2)
        self.assertIsNotNone(thu_eve["estimated_peak_total"])
        thu_mor = [f for f in fc if f["weekday"] == 4 and f["session"] == "morning"][0]
        self.assertEqual(thu_mor["status"], "insufficient")
        self.assertTrue(thu_mor["insufficient"])
        self.assertIsNone(thu_mor["estimated_peak_total"])
        # 前端別名欄位
        self.assertEqual(cell["avg_peak_total"], cell["avg_daily_peak_total_sum"])
        self.assertEqual(self.a["data_range"]["from"], self.a["data_range"]["start_date"])
        self.assertTrue(self.a["today_series"])

    def test_hourly(self):
        h19 = [h for h in self.a["hourly"] if h["hour"] == 19][0]
        self.assertIsNotNone(h19["avg_waiting_total"])
        self.assertIsNotNone(h19["avg_progress_per_doctor_hour"])

    def test_speed_ignores_non_monotonic(self):
        records = [
            rec("2026-12-17", "evening", "家醫科", "甲", 19, 0, 50, 10),
            rec("2026-12-17", "evening", "家醫科", "甲", 19, 20, 40, 20),  # 號碼倒退
            rec("2026-12-17", "evening", "家醫科", "甲", 19, 50, 46, 14),  # 12號/時區間
        ]
        a = build_analytics(records, CAPTURED)
        self.assertEqual(a["daily_sessions"][0]["speed_per_hour"], 12.0)


class TestRetention(unittest.TestCase):
    def test_prune_old_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            old = rec("2025-12-01", "evening", "家醫科", "甲", 19, 0, 10, 5)
            edge = rec("2025-12-17", "evening", "家醫科", "甲", 19, 0, 10, 5)
            new = rec("2026-12-17", "evening", "家醫科", "甲", 19, 0, 46, 27)
            append_snapshots(data_dir, [old, edge, new])
            result = prune_snapshots(data_dir, date(2026, 12, 17), 365)
            # cutoff=2025-12-17：早於 cutoff 的 2025-12-01 刪除，其餘保留
            self.assertEqual(result["removed_lines"], 1)
            kept = load_snapshots(data_dir)
            self.assertEqual([r["date"] for r in kept], ["2025-12-17", "2026-12-17"])
            # 今晚真實日期資料不被刪
            self.assertTrue((data_dir / "snapshots" / "2026-12.jsonl").exists())

    def test_snapshot_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            append_snapshots(data_dir, [rec("2026-12-17", "evening", "骨科", "乙", 19, 0, 46, 13)])
            lines = (data_dir / "snapshots" / "2026-12.jsonl").read_text(encoding="utf-8").splitlines()
            self.assertEqual(json.loads(lines[0])["doctor"], "乙")


if __name__ == "__main__":
    unittest.main()
