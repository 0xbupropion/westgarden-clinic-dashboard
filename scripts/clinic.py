"""西園醫院看診進度抓取與彙總（僅 Python 標準庫）。

資料來源：https://www.westgarden.com.tw/query-schedule/
頁面 JS (query-schedule.js) 以 POST /process-reg 查詢，
參數 data[type]=progress, data[schAp]=1|2|3, data[deptId]=科別代碼，
回應為 XML DataSet（OpdProgress 列 + Notice 資料時間）。
不需登入、無 nonce/session。絕不繞過 CAPTCHA：疑似挑戰即整體停止。
"""
from __future__ import annotations

import http.client
import json
import re
import statistics
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import date, datetime, time as dtime, timedelta, timezone
from pathlib import Path

TAIPEI = timezone(timedelta(hours=8), "Asia/Taipei")
SOURCE_URL = "https://www.westgarden.com.tw/query-schedule/"
ENDPOINT = "https://www.westgarden.com.tw/process-reg"
USER_AGENT = "WestGardenClinicDashboard/1.0"

# 科別代碼取自查詢頁 <select id="selectDept">（2026-12-17 實測）
DEPARTMENTS = [
    ("一般外科", "50"), ("神經外科", "53"), ("泌尿科", "54"), ("骨科", "52"),
    ("大腸直腸外科", "56"), ("心血管外科", "67"),
    ("胸腔內科", "15"), ("心臟內科", "14"), ("家醫科", "75"), ("神經內科", "20"),
    ("腎臟內科", "16"), ("腸胃肝膽內科", "13"), ("過敏免疫風濕科", "19"),
    ("新陳代謝科", "12"), ("小兒科", "30"), ("婦產科", "40"),
    ("皮膚科", "24"), ("耳鼻喉科", "71"), ("眼科", "70"), ("復健科", "73"),
    ("身心科", "21"),
]
DEPT_CODE = dict(DEPARTMENTS)

SESSIONS = {
    # fetch_until：抓取窗口結束（布布經驗：夜診除皮膚科外通常看到 22 點多，
    # 皮膚科可能更晚；窗口延長到真正結束，latest 才不會停在半途被誤認還在看）
    "morning":   {"schAp": "1", "label": "上午", "start": dtime(9, 0),  "end": dtime(12, 0),
                  "fetch_until": dtime(13, 30)},
    "afternoon": {"schAp": "2", "label": "下午", "start": dtime(14, 0), "end": dtime(17, 0),
                  "fetch_until": dtime(18, 30)},
    "evening":   {"schAp": "3", "label": "夜診", "start": dtime(18, 0), "end": dtime(20, 30),
                  "fetch_until": dtime(23, 0)},
}
SESSION_ORDER = ["morning", "afternoon", "evening"]


def detect_session(now: datetime) -> str | None:
    """依台北時間判斷時段：開始前15分鐘至 fetch_until（延長窗口）內算該時段。

    窗口：上午 08:45–13:30、下午 13:45–18:30、夜診 17:45–23:00。
    下午與夜診窗口在 17:45–18:30 重疊，該段夜診優先（下午診多已結束，
    且夜診即時進度對藥局較重要）。
    """
    t = now.timetz().replace(tzinfo=None)
    order = ["evening", "afternoon", "morning"] if t >= dtime(17, 45) else SESSION_ORDER
    for name in order:
        s = SESSIONS[name]
        start = (datetime.combine(date.today(), s["start"]) - timedelta(minutes=15)).time()
        if start <= t <= s["fetch_until"]:
            return name
    return None


class CaptchaSuspected(Exception):
    """疑似 CAPTCHA / 存取挑戰：整體停止，不重試、不繞過。"""


def _looks_like_challenge(status: int, body: str) -> bool:
    if status in (403, 429):
        return True
    low = body.lower()
    markers = ["cf-chl", "challenge-platform", "g-recaptcha", "h-captcha",
               "are you a robot", "verify you are human", "captcha"]
    # 正常回應是 XML DataSet；非 XML 且含挑戰標記才視為挑戰
    return "<dataset" not in low and any(m in low for m in markers)


def _read_body(resp) -> str:
    """讀回應；伺服器常在 chunked 結尾前關閉連線（IncompleteRead），
    若已收到的 partial 是完整 XML（以 </DataSet> 結尾）則採用，否則拋出重試。"""
    try:
        return resp.read().decode("utf-8", "ignore")
    except http.client.IncompleteRead as e:
        partial = (e.partial or b"").decode("utf-8", "ignore")
        if "</DataSet>" in partial:
            return partial
        raise


def fetch_department_xml(dept_name: str, session: str, timeout: float = 30.0) -> str:
    """POST /process-reg 取得單一科別 XML。挑戰時 raise CaptchaSuspected。"""
    payload = urllib.parse.urlencode({
        "data[type]": "progress",
        "data[schAp]": SESSIONS[session]["schAp"],
        "data[deptId]": DEPT_CODE[dept_name],
    }).encode()
    req = urllib.request.Request(ENDPOINT, data=payload, headers={
        "User-Agent": USER_AGENT,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": SOURCE_URL,
        "Accept-Encoding": "identity",
        "Connection": "close",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = _read_body(resp)
            if _looks_like_challenge(resp.status, body):
                raise CaptchaSuspected(f"HTTP {resp.status} 疑似挑戰頁")
            return body
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "ignore") if e.fp else ""
        if _looks_like_challenge(e.code, body):
            raise CaptchaSuspected(f"HTTP {e.code} 疑似挑戰/限流") from e
        raise


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _child_text(elem, name: str) -> str:
    for child in elem:
        if _local(child.tag) == name:
            return (child.text or "").strip()
    return ""


_SOURCE_TIME_RE = re.compile(r"資料時間[:：]\s*(\d{4})/(\d{1,2})/(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})")


def parse_source_time(notices: list[str]) -> str | None:
    for n in notices:
        m = _SOURCE_TIME_RE.search(n)
        if m:
            y, mo, d, h, mi, s = (int(x) for x in m.groups())
            return datetime(y, mo, d, h, mi, s, tzinfo=TAIPEI).isoformat()
    return None


def parse_progress_xml(xml_text: str, department: str, session: str,
                       captured_at: datetime) -> tuple[list[dict], list[str]]:
    """解析 XML → (records, notices)。容錯：無資料列回空清單。"""
    root = ET.fromstring(xml_text)
    notices: list[str] = []
    rows = []
    for elem in root.iter():
        name = _local(elem.tag)
        if name == "OpdProgress":
            rows.append(elem)
        elif name == "Notice":
            text = _child_text(elem, "Notice")
            if text:
                notices.append(text)
    source_time = parse_source_time(notices)
    records = []
    for row in rows:
        doctor_raw = _child_text(row, "Dr")
        doctor = re.sub(r"^\d+", "", doctor_raw).strip()  # 與頁面 JS 相同：移除醫師代碼前綴
        if not doctor:
            continue
        dig_no = _child_text(row, "DigNo")
        m = re.search(r"\d+", dig_no)
        if m and "停診" not in dig_no:
            current_number, status = int(m.group()), "看診中"
        elif dig_no:
            current_number, status = None, dig_no  # 已停診或其他原文
        else:
            current_number, status = None, "未知"
        wait_raw = _child_text(row, "WaitCnt")
        waiting = int(wait_raw) if re.fullmatch(r"\d+", wait_raw) else None
        records.append({
            "captured_at": captured_at.isoformat(),
            "date": captured_at.date().isoformat(),
            "weekday": captured_at.date().isoweekday(),
            "session": session,
            "department": department,
            "doctor": doctor,
            "current_number": current_number,
            "status": status,
            "waiting": waiting,
            "source_time": source_time,
        })
    return records, notices


def fetch_session(session: str, departments: list[str], delay: float = 1.2,
                  timeout: float = 30.0, now_fn=None, sleep_fn=time.sleep,
                  max_attempts: int = 10, workers: int = 3, fetch_fn=None) -> dict:
    """抓取全部科別。醫院伺服器會隨機斷線（2026-12-18 實測單次成功率僅約四成，
    IncompleteRead/RemoteDisconnected，失敗科別隨機、與科別無關），故：
    以少量並行（預設3）抓取，失敗科別自動進入下一輪重試（輪間短暫停頓），
    每科最多 max_attempts 次，直到全科成功或次數用完；仍失敗者如實記錄。
    疑似 CAPTCHA/403 挑戰：整體停止，不再重試、不繞過。"""
    from concurrent.futures import ThreadPoolExecutor
    now_fn = now_fn or (lambda: datetime.now(TAIPEI))
    fetch_fn = fetch_fn or fetch_department_xml
    done: dict[str, dict] = {}       # dept -> status
    records_by_dept: dict[str, list] = {}
    attempts = {d: 0 for d in departments}
    pending = list(departments)
    captcha = False

    def attempt(dept):
        try:
            xml_text = fetch_fn(dept, session, timeout=timeout)
            dept_records, _ = parse_progress_xml(xml_text, dept, session, now_fn())
            return dept, dept_records, None
        except CaptchaSuspected as e:
            return dept, None, ("captcha", f"captcha_suspected: {e}")
        except Exception as e:  # 斷線 / timeout / HTTP / parse 等，可重試
            return dept, None, ("error", f"{type(e).__name__}: {e}")

    for round_no in range(max_attempts):
        if not pending or captcha:
            break
        if round_no > 0:
            sleep_fn(max(delay, 1.0) + round_no * 0.5)  # 輪間停頓，逐輪略增
        with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
            results = list(ex.map(attempt, pending))
        still = []
        for dept, dept_records, err in results:
            attempts[dept] += 1
            if err is None:
                records_by_dept[dept] = dept_records
                done[dept] = {"department": dept, "ok": True,
                              "record_count": len(dept_records), "error": None,
                              "attempts": attempts[dept]}
            elif err[0] == "captcha":
                done[dept] = {"department": dept, "ok": False, "record_count": 0,
                              "error": err[1], "attempts": attempts[dept]}
                captcha = True
            elif round_no == max_attempts - 1:
                done[dept] = {"department": dept, "ok": False, "record_count": 0,
                              "error": err[1], "attempts": attempts[dept]}
            else:
                still.append(dept)
        pending = still
    records = [r for d in departments for r in records_by_dept.get(d, [])]
    department_status = [done[d] for d in departments if d in done]
    return {"records": records, "department_status": department_status,
            "captcha_suspected": captcha}


def build_latest(session: str, result: dict, generated_at: datetime) -> dict:
    records = result["records"]
    source_times = [r["source_time"] for r in records if r.get("source_time")]
    return {
        "generated_at": generated_at.isoformat(),
        "date": generated_at.date().isoformat(),
        "weekday": generated_at.date().isoweekday(),
        "session": session,
        "session_label": SESSIONS[session]["label"],
        "source_url": SOURCE_URL,
        "source_data_time": max(source_times) if source_times else None,
        "records": records,
        "department_status": result["department_status"],
        "captcha_suspected": result.get("captcha_suspected", False),
    }


# ---------- snapshots / retention ----------

def append_snapshots(data_dir: Path, records: list[dict]) -> None:
    snap_dir = data_dir / "snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)
    by_month: dict[str, list[dict]] = defaultdict(list)
    for r in records:
        by_month[r["date"][:7]].append(r)
    for month, recs in by_month.items():
        with open(snap_dir / f"{month}.jsonl", "a", encoding="utf-8") as f:
            for r in recs:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")


def load_snapshots(data_dir: Path) -> list[dict]:
    snap_dir = data_dir / "snapshots"
    records = []
    if not snap_dir.is_dir():
        return records
    for path in sorted(snap_dir.glob("*.jsonl")):
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line:
                try:
                    records.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    records.sort(key=lambda r: r.get("captured_at", ""))
    return records


def prune_snapshots(data_dir: Path, today: date, retention_days: int = 365) -> dict:
    """刪除超過 retention_days 天的 snapshot 行；月檔全空則刪檔。回傳統計。"""
    cutoff = today - timedelta(days=retention_days)
    snap_dir = data_dir / "snapshots"
    removed_lines = removed_files = 0
    if not snap_dir.is_dir():
        return {"cutoff": cutoff.isoformat(), "removed_lines": 0, "removed_files": 0}
    for path in sorted(snap_dir.glob("*.jsonl")):
        kept = []
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                rec_date = date.fromisoformat(json.loads(line)["date"])
            except Exception:
                kept.append(line)  # 無法判斷日期者保留，避免誤刪
                continue
            if rec_date < cutoff:
                removed_lines += 1
            else:
                kept.append(line)
        if kept:
            path.write_text("\n".join(kept) + "\n", encoding="utf-8")
        else:
            path.unlink()
            removed_files += 1
    return {"cutoff": cutoff.isoformat(), "removed_lines": removed_lines,
            "removed_files": removed_files}


# ---------- analytics ----------

SPEED_METHOD = ("取 current_number 非空且單調不遞減的最長連續區間（時間跨度最大者），"
                "跨度>=10分鐘且號碼有增加才計算：(末號-首號)/跨度小時；否則 null")
END_METHOD = ("last_seen + last_waiting/speed_per_hour；waiting=0 時為 last_seen；"
              "無速度或已停診或 waiting 為 null 時為 null。僅估計，未看診人數會變動")
PEAK_NOTE = "估計指標：max(current_number+waiting)，非總掛號數（來源無總掛號/最後一號）"


def _parse_dt(s: str | None) -> datetime | None:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None


def _speed_per_hour(records: list[dict]) -> float | None:
    pts = [(_parse_dt(r["captured_at"]), r["current_number"]) for r in records
           if r.get("current_number") is not None and _parse_dt(r.get("captured_at"))]
    pts.sort()
    if len(pts) < 2:
        return None
    # 切成單調不遞減區間
    segments, cur = [], [pts[0]]
    for p in pts[1:]:
        if p[1] >= cur[-1][1]:
            cur.append(p)
        else:
            segments.append(cur)
            cur = [p]
    segments.append(cur)
    best = None
    for seg in segments:
        span_h = (seg[-1][0] - seg[0][0]).total_seconds() / 3600
        gain = seg[-1][1] - seg[0][1]
        if span_h >= 10 / 60 and gain > 0:
            if best is None or span_h > best[0]:
                best = (span_h, gain / span_h)
    return round(best[1], 2) if best else None


def _avg(vals):
    vals = [v for v in vals if v is not None]
    return round(statistics.fmean(vals), 2) if vals else None


def _median(vals):
    vals = [v for v in vals if v is not None]
    return round(statistics.median(vals), 2) if vals else None


def build_analytics(records: list[dict], generated_at: datetime) -> dict:
    records = sorted(records, key=lambda r: r.get("captured_at", ""))
    # daily_sessions
    groups: dict[tuple, list[dict]] = defaultdict(list)
    for r in records:
        groups[(r["date"], r["session"], r["department"], r["doctor"])].append(r)
    daily_sessions = []
    for (d, session, dept, doctor), recs in sorted(groups.items()):
        recs.sort(key=lambda r: r["captured_at"])
        currents = [r["current_number"] for r in recs if r.get("current_number") is not None]
        waitings = [r["waiting"] for r in recs if r.get("waiting") is not None]
        peaks = [r["current_number"] + r["waiting"] for r in recs
                 if r.get("current_number") is not None and r.get("waiting") is not None]
        last = recs[-1]
        speed = _speed_per_hour(recs)
        est_end = None
        last_seen_dt = _parse_dt(last["captured_at"])
        if last.get("waiting") == 0 and last.get("status") != "已停診":
            est_end = last["captured_at"]
        elif (speed and last.get("waiting") is not None
              and last.get("status") != "已停診" and last_seen_dt):
            est_end = (last_seen_dt + timedelta(hours=last["waiting"] / speed)).isoformat()
        daily_sessions.append({
            "date": d,
            "weekday": date.fromisoformat(d).isoweekday(),
            "session": session,
            "session_label": SESSIONS.get(session, {}).get("label", session),
            "department": dept,
            "doctor": doctor,
            "sample_count": len(recs),
            "first_seen": recs[0]["captured_at"],
            "last_seen": last["captured_at"],
            "max_current": max(currents) if currents else None,
            "max_waiting": max(waitings) if waitings else None,
            "peak_estimated_total": max(peaks) if peaks else None,
            "last_current": last.get("current_number"),
            "last_waiting": last.get("waiting"),
            "last_status": last.get("status"),
            "speed_per_hour": speed,
            "estimated_end_time": est_end,
        })

    # doctor_stats
    by_doctor: dict[tuple, list[dict]] = defaultdict(list)
    for ds in daily_sessions:
        by_doctor[(ds["doctor"], ds["department"])].append(ds)
    doctor_stats = []
    for (doctor, dept), items in sorted(by_doctor.items()):
        peaks = [i["peak_estimated_total"] for i in items]
        doctor_stats.append({
            "doctor": doctor, "department": dept,
            "session_count": len({(i["date"], i["session"]) for i in items}),
            "avg_peak_estimated_total": _avg(peaks),
            "median_peak_estimated_total": _median(peaks),
            "max_peak_estimated_total": max([p for p in peaks if p is not None], default=None),
            "avg_max_waiting": _avg([i["max_waiting"] for i in items]),
            "avg_speed_per_hour": _avg([i["speed_per_hour"] for i in items]),
        })
    doctor_stats.sort(key=lambda x: -(x["avg_peak_estimated_total"] or 0))

    # 每日每時段 peak 總和（heatmap / forecast 共用）
    daily_totals: dict[tuple, float] = defaultdict(float)   # (date, session) -> sum
    daily_total_seen: set[tuple] = set()
    for ds in daily_sessions:
        if ds["peak_estimated_total"] is not None:
            daily_totals[(ds["date"], ds["session"])] += ds["peak_estimated_total"]
            daily_total_seen.add((ds["date"], ds["session"]))

    heatmap = []
    for weekday in range(1, 8):
        for session in SESSION_ORDER:
            vals = [v for (d, s), v in daily_totals.items()
                    if s == session and date.fromisoformat(d).isoweekday() == weekday]
            heatmap.append({
                "weekday": weekday, "session": session,
                "session_label": SESSIONS[session]["label"],
                "avg_daily_peak_total_sum": _avg(vals),
                "median_daily_peak_total_sum": _median(vals),
                "avg_peak_total": _avg(vals),
                "median_peak_total": _median(vals),
                "sample_days": len(vals),
            })

    # quarter_hourly：每15分鐘平均未看診總和與推進速度（布布要求，與抓取節奏一致）
    # 未看診：以15分鐘桶為一次全院快照（同桶同醫師取最後一筆）加總後取平均。
    # 速度：逐醫師逐日相鄰觀測區間（5–45分鐘）的正增量歸入區間起點的15分鐘桶，
    #       avg_speed_per_15min = 總增量 / 觀測醫師小時數 / 4（號/15分鐘/醫師）。
    q_buckets: dict[tuple, list[dict]] = defaultdict(list)  # (date, hour, quarter_minute)
    for r in records:
        dt = _parse_dt(r.get("captured_at"))
        if dt and r.get("waiting") is not None:
            q_buckets[(r["date"], dt.hour, dt.minute // 15 * 15)].append(r)
    q_waiting: dict[tuple, list[float]] = defaultdict(list)
    q_days: dict[tuple, set] = defaultdict(set)
    for (d, hour, qm), recs in q_buckets.items():
        latest = {}
        for r in recs:
            latest[(r["department"], r["doctor"])] = r
        q_waiting[(hour, qm)].append(sum(r["waiting"] for r in latest.values()))
        q_days[(hour, qm)].add(d)
    by_doctor_day: dict[tuple, list[dict]] = defaultdict(list)
    for r in records:
        if _parse_dt(r.get("captured_at")) and r.get("current_number") is not None:
            by_doctor_day[(r["date"], r["session"], r["department"], r["doctor"])].append(r)
    # (hour, quarter_minute) -> [gain, doctor_hours, intervals]
    q_progress: dict[tuple, list] = defaultdict(lambda: [0.0, 0.0, 0])
    for recs in by_doctor_day.values():
        recs.sort(key=lambda r: r["captured_at"])
        for a, b in zip(recs, recs[1:]):
            ta, tb = _parse_dt(a["captured_at"]), _parse_dt(b["captured_at"])
            span_min = (tb - ta).total_seconds() / 60
            if span_min < 5 or span_min > 45:
                continue
            key = (ta.hour, ta.minute // 15 * 15)
            q_progress[key][0] += max(0, b["current_number"] - a["current_number"])
            q_progress[key][1] += span_min / 60
            q_progress[key][2] += 1
    quarter_hourly = []
    for hour, qm in sorted(set(q_waiting) | set(q_progress)):
        gain, doc_hours, intervals = q_progress.get((hour, qm), [0.0, 0.0, 0])
        speed15 = round(gain / doc_hours / 4, 2) if doc_hours else None
        quarter_hourly.append({
            "hour": hour,
            "minute": qm,
            "label": f"{hour:02d}:{qm:02d}",
            "avg_waiting_total": _avg(q_waiting.get((hour, qm), [])),
            "sample_buckets": len(q_waiting.get((hour, qm), [])),
            "sample_days": len(q_days.get((hour, qm), set())),
            "avg_progress_per_doctor_15min": speed15,
            "avg_speed_per_15min": speed15,
            "sample_intervals": intervals,
            "sample_count": len(q_waiting.get((hour, qm), [])),
        })

    # hourly：舊格式保留相容（空間版尚未同步前仍讀此欄）；新呈現改用 quarter_hourly
    buckets: dict[tuple, list[dict]] = defaultdict(list)  # (date, hour, bucket_minute)
    for r in records:
        dt = _parse_dt(r.get("captured_at"))
        if dt and r.get("waiting") is not None:
            buckets[(r["date"], dt.hour, dt.minute // 10 * 10)].append(r)
    hour_waiting: dict[int, list[float]] = defaultdict(list)
    hour_days: dict[int, set] = defaultdict(set)
    for (d, hour, _b), recs in buckets.items():
        # 同桶同醫師取最後一筆，避免重複計
        latest = {}
        for r in recs:
            latest[(r["department"], r["doctor"])] = r
        hour_waiting[hour].append(sum(r["waiting"] for r in latest.values()))
        hour_days[hour].add(d)
    # 推進速度：每醫師每日每小時正增量總和 / 觀測醫師小時數（跨度>=10分鐘）
    by_dh: dict[tuple, list[dict]] = defaultdict(list)
    for r in records:
        dt = _parse_dt(r.get("captured_at"))
        if dt and r.get("current_number") is not None:
            by_dh[(r["date"], dt.hour, r["department"], r["doctor"])].append(r)
    hour_progress: dict[int, list] = defaultdict(lambda: [0.0, 0.0])  # gain, doctor_hours
    for (_d, hour, _dept, _doc), recs in by_dh.items():
        recs.sort(key=lambda r: r["captured_at"])
        span_h = ((_parse_dt(recs[-1]["captured_at"]) - _parse_dt(recs[0]["captured_at"]))
                  .total_seconds() / 3600)
        if span_h < 10 / 60:
            continue
        gain = sum(max(0, b["current_number"] - a["current_number"])
                   for a, b in zip(recs, recs[1:]))
        hour_progress[hour][0] += gain
        hour_progress[hour][1] += span_h
    hourly = []
    for hour in sorted(set(hour_waiting) | set(hour_progress)):
        gain, doc_hours = hour_progress.get(hour, [0.0, 0.0])
        hourly.append({
            "hour": hour,
            "avg_waiting_total": _avg(hour_waiting.get(hour, [])),
            "sample_buckets": len(hour_waiting.get(hour, [])),
            "sample_days": len(hour_days.get(hour, set())),
            "avg_progress_per_doctor_hour": round(gain / doc_hours, 2) if doc_hours else None,
            "avg_speed_per_hour": round(gain / doc_hours, 2) if doc_hours else None,
            "sample_count": len(hour_waiting.get(hour, [])),
        })

    # forecast_next_7_days（明天起7天 x 3時段，同星期同時段歷史；扁平清單供前端）
    forecast = []
    for offset in range(1, 8):
        fdate = generated_at.date() + timedelta(days=offset)
        weekday = fdate.isoweekday()
        for session in SESSION_ORDER:
            vals = [v for (d, ss), v in daily_totals.items()
                    if ss == session and date.fromisoformat(d).isoweekday() == weekday]
            insufficient = len(vals) < 2
            forecast.append({
                "date": fdate.isoformat(), "weekday": weekday,
                "session": session, "session_label": SESSIONS[session]["label"],
                "estimated_peak_total": None if insufficient else _median(vals),
                "avg_peak_total": _avg(vals),
                "sample_days": len(vals),
                "insufficient": insufficient,
                "status": "insufficient" if insufficient else "ok",
            })

    # today_series：產生日當天的逐筆點（醫師詳情曲線；即時版另存於 latest.json）
    today = generated_at.date().isoformat()
    today_series = [{
        "captured_at": r["captured_at"], "session": r["session"],
        "department": r["department"], "doctor": r["doctor"],
        "current_number": r.get("current_number"), "waiting": r.get("waiting"),
        "status": r.get("status"),
    } for r in records if r["date"] == today]

    # daily_sessions 只輸出最近120天控制 analytics.json 體積；
    # doctor_stats/heatmap/forecast 仍以完整保留期（約一年）計算，完整歷史在 snapshots。
    all_dates = sorted({r["date"] for r in records})
    if all_dates:
        cutoff = (date.fromisoformat(all_dates[-1]) - timedelta(days=119)).isoformat()
        daily_sessions_out = [d for d in daily_sessions if d["date"] >= cutoff]
    else:
        daily_sessions_out = daily_sessions

    dates = sorted({r["date"] for r in records})
    return {
        "generated_at": generated_at.isoformat(),
        "data_range": {
            "start_date": dates[0] if dates else None,
            "end_date": dates[-1] if dates else None,
            "record_count": len(records),
            "day_count": len(dates),
            "from": dates[0] if dates else None,
            "to": dates[-1] if dates else None,
            "days": len(dates),
        },
        "definitions": {
            "peak_estimated_total": PEAK_NOTE,
            "speed_per_hour": SPEED_METHOD,
            "estimated_end_time": END_METHOD,
            "weekday_session_heatmap": ("每格 = 該星期該時段、每個歷史日期先把當日該時段所有醫師的 "
                                        "peak_estimated_total 加總，再對日期取平均/中位數；sample_days=歷史天數"),
            "quarter_hourly": ("每15分鐘一格（09:00、09:15…）。avg_waiting_total：以15分鐘桶"
                               "為一次全院快照（同桶同醫師取最後一筆）加總 waiting 後取平均；"
                               "avg_speed_per_15min：逐醫師相鄰觀測區間（5–45分鐘）正增量歸入"
                               "區間起點桶，總增量 / 觀測醫師小時數 / 4，單位號/15分鐘/醫師"),
            "hourly": ("舊格式保留相容：avg_waiting_total 以10分鐘桶快照加總取平均；"
                       "avg_progress_per_doctor_hour 為號/小時/醫師。新呈現請用 quarter_hourly"),
            "forecast_next_7_days": ("同星期同時段歷史每日 peak 總和的中位數；"
                                     "sample_days<2 標 insufficient"),
        },
        "daily_sessions": daily_sessions_out,
        "daily_sessions_note": "僅最近120天（控制檔案體積）；完整歷史在 data/snapshots/，doctor_stats/熱力圖/預估以完整保留期計算",
        "today_series": today_series,
        "doctor_stats": doctor_stats,
        "weekday_session_heatmap": heatmap,
        "quarter_hourly": quarter_hourly,
        "hourly": hourly,
        "forecast_next_7_days": forecast,
        "limitations": [
            "來源僅提供目前看診號與未看診人數，無總掛號/最後一號/已看完人數；peak_estimated_total 為估計指標",
            "目前號+未看診會隨掛號/退掛/過號變動，非固定總量",
            "醫師結束看診逾一小時後不再顯示，未開始看診也不顯示；first_seen/last_seen 受抓取頻率影響",
            "已停診可能為暫時離開診間或已結束看診，來源無法區分",
            "無診間、醫師代碼（已依頁面作法移除代碼前綴）、獨立狀態欄；同名醫師跨科以科別區分",
            "速度與預估結束時間為估計，受過號、插號、檢查等待影響",
            "歷史僅自開始抓取日起累積，無來源歷史資料可回填",
        ],
    }
