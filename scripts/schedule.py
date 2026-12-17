"""應開診對照表：抓門診班表（timetable-dept）+ 停診公告，僅標準庫。

班表每週更新、停診公告每天（換日）更新，用 schedule dict 內的時間戳判斷
是否過期，避免每15分鐘重抓21頁。結果由 fetch.py 併入 latest.json 的
"schedule" 欄位持久化（workflow 只 commit latest.json/snapshots/icons，
data/schedule.json 不在 commit 清單內，僅作初始種子與前端 fallback）。

容錯：班表/停診抓取失敗絕不拖垮看診進度抓取；失敗科別保留舊資料，
並以 attempted_at 節流重試。遇疑似 CAPTCHA/挑戰停止該部分，不繞過。
"""
from __future__ import annotations

import http.client
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from html.parser import HTMLParser

from clinic import DEPARTMENTS, TAIPEI, CaptchaSuspected, USER_AGENT

TIMETABLE_URL = "https://www.westgarden.com.tw/timetable-dept/?code={code}"
# 舊版掛號站門診表：頁面小（約4KB、Big5）、完整不截斷，含診間與醫師代碼，
# 作為班表主要來源；WP 版 timetable-dept 約90KB 且伺服器常中途斷線，作 fallback。
REGWEB_URL = "https://regweb.westgarden.com.tw/Dept.aspx?Lang=C&dept={code}"
CLOSURES_URL = "https://www.westgarden.com.tw/" + urllib.parse.quote("停診公告") + "/"
WEEKDAY_LABELS = {"星期一": 1, "星期二": 2, "星期三": 3, "星期四": 4,
                  "星期五": 5, "星期六": 6, "星期日": 7}
SESSION_BY_COLUMN = ["morning", "afternoon", "evening"]  # 班表欄位順序
CLOSURE_SESSION = {"上午": "morning", "下午": "afternoon",
                   "夜間": "evening", "夜診": "evening", "晚上": "evening"}
TIMETABLE_MAX_AGE = timedelta(days=7)
RETRY_THROTTLE = timedelta(hours=6)


def _looks_like_challenge(status: int, body: str) -> bool:
    if status in (403, 429):
        return True
    low = body.lower()
    markers = ["cf-chl", "challenge-platform", "h-captcha",
               "are you a robot", "verify you are human"]
    return "<table" not in low and any(m in low for m in markers)


def fetch_html(url: str, timeout: float = 30.0, encoding: str = "utf-8",
               partial_marker: str | None = None) -> str:
    """GET 頁面 HTML。伺服器常中途斷線（IncompleteRead）：partial 含完整
    </table> 才採用，否則拋出讓呼叫端重試。疑似挑戰 raise CaptchaSuspected。"""
    req = urllib.request.Request(url, headers={
        "User-Agent": USER_AGENT,
        "Accept-Encoding": "identity",
        "Connection": "close",
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode(encoding, "ignore")
            status = resp.status
    except http.client.IncompleteRead as e:
        body = (e.partial or b"").decode(encoding, "ignore")
        status = 200
        if "</table>" not in body and not (partial_marker and partial_marker in body):
            raise ConnectionError(f"回應中途斷線且無完整表格（{len(body)} bytes）") from e
        # partial_marker 命中：表格前段已到（停診公告依日期排序，近日期列在前），
        # 採用已收到的完整列，後段遺失由下次更新補齊。
    except urllib.error.HTTPError as e:
        body = e.read().decode(encoding, "ignore") if e.fp else ""
        if _looks_like_challenge(e.code, body):
            raise CaptchaSuspected(f"HTTP {e.code} 疑似挑戰/限流") from e
        raise
    if _looks_like_challenge(status, body):
        raise CaptchaSuspected(f"HTTP {status} 疑似挑戰頁")
    return body


class _TableParser(HTMLParser):
    """擷取所有 table 的列/格；每格保留文字與 event-container 內的 div 文字列。"""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables: list[dict] = []   # {class, rows:[[cell,...]]}
        self._table = None
        self._row = None
        self._cell = None
        self._div_stack: list[list[str] | None] = []  # event-container 內的 div 文字

    def handle_starttag(self, tag, attrs):
        attr = dict(attrs)
        if tag == "table":
            self._table = {"class": attr.get("class", ""), "rows": []}
        elif tag == "tr" and self._table is not None:
            self._row = []
        elif tag in ("td", "th") and self._row is not None:
            self._cell = {"text": [], "events": []}
            self._div_stack = []
        elif tag == "div" and self._cell is not None:
            if "event-container" in (attr.get("class") or ""):
                self._cell["events"].append([])
                self._div_stack.append(None)  # container 本身
            elif self._cell["events"]:
                self._div_stack.append([])    # container 內的 div（醫師名/自約診）

    def handle_endtag(self, tag):
        if tag == "table" and self._table is not None:
            self.tables.append(self._table)
            self._table = None
        elif tag == "tr" and self._table is not None and self._row is not None:
            self._table["rows"].append(self._row)
            self._row = None
        elif tag in ("td", "th") and self._row is not None and self._cell is not None:
            self._cell["text"] = "".join(self._cell["text"]).strip()
            self._row.append(self._cell)
            self._cell = None
        elif tag == "div" and self._cell is not None and self._div_stack:
            buf = self._div_stack.pop()
            if buf is not None and self._cell["events"]:
                text = "".join(buf).strip()
                if text:
                    self._cell["events"][-1].append(text)

    def handle_data(self, data):
        if self._cell is not None:
            self._cell["text"].append(data)
            for buf in self._div_stack:
                if buf is not None:
                    buf.append(data)


def _parse_tables(html: str) -> list[dict]:
    parser = _TableParser()
    parser.feed(html)
    if parser._table is not None:
        # 回應中途截斷、</table> 未到：保留已收到的完整列（停診公告近日期在前）
        if parser._row:
            parser._table["rows"].append(parser._row)
        parser.tables.append(parser._table)
    return parser.tables


def parse_timetable_html(html: str, department: str) -> list[dict]:
    """解析單科班表 → [{weekday, session, department, doctor, self_booked}]。
    列首格為星期；續列（首格空）沿用上一列星期（同日時段多位醫師）。"""
    tables = [t for t in _parse_tables(html) if "timetable" in t["class"]]
    if not tables:
        raise ValueError("找不到 timetable 表格（頁面結構可能已變更）")
    entries = []
    weekday = None
    for row in tables[0]["rows"]:
        if len(row) < 4:
            continue
        label = row[0]["text"].strip()
        if label in WEEKDAY_LABELS:
            weekday = WEEKDAY_LABELS[label]
        elif label:
            continue  # 表頭或其他列
        if weekday is None:
            continue
        for idx, session in enumerate(SESSION_BY_COLUMN):
            cell = row[idx + 1]
            for event in cell["events"]:
                if not event:
                    continue
                doctor = event[0].strip()
                if not doctor:
                    continue
                entries.append({
                    "weekday": weekday, "session": session,
                    "department": department, "doctor": doctor,
                    "self_booked": any("自約" in t for t in event[1:]),
                })
    # 同醫師同時段可能同時有一般列與自約診續列：合併為一診，self_booked 取 OR
    merged: dict[tuple, dict] = {}
    for e in entries:
        key = (e["weekday"], e["session"], e["department"], e["doctor"])
        if key in merged:
            merged[key]["self_booked"] = merged[key]["self_booked"] or e["self_booked"]
        else:
            merged[key] = e
    return list(merged.values())


def parse_regweb_html(html: str, department: str) -> list[dict]:
    """解析舊版掛號站門診表（tblSch）：列=診間，欄=週一~週日×上午/下午/夜診。
    格內連結為一般診（醫師名+代碼），無連結的純文字醫師為自約診。"""
    m = re.search(r'id="tblSch">(.*?)</table>', html, re.S)
    if not m:
        raise ValueError("找不到 tblSch 門診表（頁面結構可能已變更）")
    entries = []
    for row_html in re.findall(r"<tr[^>]*>(.*?)</tr>", m.group(1), re.S):
        cells = re.findall(r"<td[^>]*>(.*?)</td>", row_html, re.S)
        if len(cells) != 22:
            continue  # 表頭列
        room = re.sub(r"<[^>]+>", "", cells[0]).strip()
        for idx, cell in enumerate(cells[1:]):
            weekday = idx // 3 + 1
            session = SESSION_BY_COLUMN[idx % 3]
            linked = re.findall(
                r"DrSch\.aspx\?dept=\d+&dr=(\d+)&drname=[^']*'>([^<]+)<br\s*/?>(\d+)</a>",
                cell)
            for code, doctor, _code2 in linked:
                entries.append({
                    "weekday": weekday, "session": session,
                    "department": department, "doctor": doctor.strip(),
                    "doctor_code": code, "room": room, "self_booked": False,
                })
            # 移除連結後剩下的「醫師名<br/>代碼」純文字 = 自約診
            plain = re.sub(r"<a [^>]*>.*?</a>", "", cell, flags=re.S)
            for doctor, code in re.findall(r"([^\s<>]+)<br\s*/?>(\d{3,})", plain):
                entries.append({
                    "weekday": weekday, "session": session,
                    "department": department, "doctor": doctor.strip(),
                    "doctor_code": code, "room": room, "self_booked": True,
                })
    merged: dict[tuple, dict] = {}
    for e in entries:
        key = (e["weekday"], e["session"], e["department"], e["doctor"])
        if key in merged:
            merged[key]["self_booked"] = merged[key]["self_booked"] or e["self_booked"]
        else:
            merged[key] = e
    return list(merged.values())


def parse_closures_html(html: str) -> list[dict]:
    """解析停診公告 → [{date, session, department, doctor, room}]。"""
    closures = []
    for table in _parse_tables(html):
        for row in table["rows"]:
            if len(row) < 5:
                continue
            dept, doctor, room, date_raw, session_raw = (c["text"].strip() for c in row[:5])
            m = re.fullmatch(r"(\d{4})/(\d{1,2})/(\d{1,2})", date_raw)
            if not m or session_raw not in CLOSURE_SESSION:
                continue
            y, mo, d = (int(x) for x in m.groups())
            closures.append({
                "date": date(y, mo, d).isoformat(),
                "session": CLOSURE_SESSION[session_raw],
                "department": dept, "doctor": doctor, "room": room,
            })
    if not closures and "停診" not in html:
        raise ValueError("停診公告頁無可解析列（頁面結構可能已變更）")
    return closures


def _parse_ts(s) -> datetime | None:
    try:
        return datetime.fromisoformat(s) if s else None
    except (ValueError, TypeError):
        return None


def _fetch_with_retries(url: str, timeout: float, attempts: int = 6,
                        sleep_fn=time.sleep, encoding: str = "utf-8",
                        partial_marker: str | None = None) -> str:
    last_err = None
    for attempt in range(attempts):
        if attempt:
            sleep_fn(2.0)
        try:
            return fetch_html(url, timeout=timeout, encoding=encoding,
                              partial_marker=partial_marker)
        except CaptchaSuspected:
            raise
        except Exception as e:  # 斷線/timeout/HTTP：重試
            last_err = e
    raise last_err


def refresh_schedule(prev: dict | None, now: datetime, delay: float = 1.2,
                     timeout: float = 30.0, force: bool = False,
                     sleep_fn=time.sleep, fetch_fn=None) -> dict:
    """依過期判斷更新班表/停診，回傳 schedule dict（永不拋例外拖垮主流程，
    錯誤記在 errors 欄位）。fetch_fn(url, encoding)->html 供測試注入。"""
    fetch_fn = fetch_fn or (lambda url, encoding="utf-8", partial_marker=None:
                            _fetch_with_retries(url, timeout, sleep_fn=sleep_fn,
                                                encoding=encoding,
                                                partial_marker=partial_marker))
    sched = dict(prev) if isinstance(prev, dict) else {}
    sched.setdefault("entries", [])
    sched.setdefault("closures", [])
    errors: list[str] = []

    # --- 班表（每週） ---
    tt_at = _parse_ts(sched.get("timetable_fetched_at"))
    tt_attempt = _parse_ts(sched.get("timetable_attempted_at"))
    tt_stale = force or not sched["entries"] or tt_at is None or (now - tt_at) > TIMETABLE_MAX_AGE
    tt_throttled = (not force and tt_attempt is not None
                    and (now - tt_attempt) < RETRY_THROTTLE and sched["entries"])
    if tt_stale and not tt_throttled:
        sched["timetable_attempted_at"] = now.isoformat()
        new_entries: list[dict] = []
        failed_depts: list[str] = []
        for i, (dept, code) in enumerate(DEPARTMENTS):
            if i > 0:
                sleep_fn(max(delay, 1.0))
            try:
                try:
                    html = fetch_fn(REGWEB_URL.format(code=code), "big5")
                    new_entries.extend(parse_regweb_html(html, dept))
                except CaptchaSuspected:
                    raise
                except Exception:
                    html = fetch_fn(TIMETABLE_URL.format(code=code))
                    new_entries.extend(parse_timetable_html(html, dept))
            except CaptchaSuspected as e:
                errors.append(f"班表疑似挑戰，已停止：{e}")
                failed_depts.extend(d for d, _ in DEPARTMENTS[i:])
                break
            except Exception as e:
                failed_depts.append(dept)
                errors.append(f"班表 {dept} 失敗：{type(e).__name__}: {e}")
        if new_entries:
            # 失敗科別保留舊條目，其餘以新資料取代
            kept = [e for e in sched["entries"] if e.get("department") in failed_depts]
            merged = kept + new_entries
            seen, deduped = set(), []
            for e in merged:
                key = (e["weekday"], e["session"], e["department"], e["doctor"])
                if key not in seen:
                    seen.add(key)
                    deduped.append(e)
            sched["entries"] = sorted(deduped, key=lambda e: (
                e["weekday"], SESSION_BY_COLUMN.index(e["session"]),
                e["department"], e["doctor"]))
            if not failed_depts:
                sched["timetable_fetched_at"] = now.isoformat()
        sched["timetable_failed_departments"] = failed_depts

    # --- 停診公告（每天換日） ---
    cl_at = _parse_ts(sched.get("closures_fetched_at"))
    cl_attempt = _parse_ts(sched.get("closures_attempted_at"))
    cl_stale = force or cl_at is None or cl_at.date() != now.date()
    cl_throttled = (not force and cl_attempt is not None
                    and (now - cl_attempt) < RETRY_THROTTLE
                    and cl_at is not None and cl_at.date() == now.date())
    if cl_stale and not cl_throttled:
        sched["closures_attempted_at"] = now.isoformat()
        try:
            html = fetch_fn(CLOSURES_URL, partial_marker="停診日期")
            sched["closures"] = parse_closures_html(html)
            sched["closures_fetched_at"] = now.isoformat()
        except CaptchaSuspected as e:
            errors.append(f"停診公告疑似挑戰，已停止：{e}")
        except Exception as e:
            errors.append(f"停診公告失敗：{type(e).__name__}: {e}")

    sched["errors"] = errors
    sched["source_urls"] = {
        "timetable": "https://www.westgarden.com.tw/timetable/",
        "closures": "https://www.westgarden.com.tw/停診公告/",
    }
    return sched


def expected_clinics(schedule: dict, on_date: date, session: str) -> dict:
    """某日某時段應開診：排班扣停診。回傳 {expected, closed} 清單。"""
    weekday = on_date.isoweekday()
    closed_keys = {(c["department"], c["doctor"]) for c in schedule.get("closures", [])
                   if c.get("date") == on_date.isoformat() and c.get("session") == session}
    expected, closed = [], []
    for e in schedule.get("entries", []):
        if e.get("weekday") == weekday and e.get("session") == session:
            (closed if (e["department"], e["doctor"]) in closed_keys else expected).append(e)
    return {"expected": expected, "closed": closed}
