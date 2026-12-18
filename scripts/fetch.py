#!/usr/bin/env python3
"""抓取西園醫院看診進度，寫入 data/latest.json、data/snapshots/YYYY-MM.jsonl、
data/analytics.json。僅標準庫，適合 GitHub Actions 直接 python3 執行。

範例：
  python3 scripts/fetch.py                      # 依台北時間自動判斷時段
  python3 scripts/fetch.py --session evening    # 指定時段
  python3 scripts/fetch.py --departments 家醫科,骨科 --dry-run
  python3 scripts/fetch.py --analytics-only     # 只由 snapshots 重建 analytics
結束碼：0 正常（含非門診時間跳過）；2 疑似 CAPTCHA/挑戰（已停止，未繞過）；
        1 其他錯誤（例如全部科別失敗）。
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from clinic import (  # noqa: E402
    DEPARTMENTS, DEPT_CODE, SESSIONS, TAIPEI, append_snapshots,
    build_analytics, build_latest, detect_session, fetch_session,
    load_snapshots, prune_snapshots,
)
from schedule import refresh_schedule  # noqa: E402


def resolve_departments(spec: str | None) -> list[str]:
    if not spec:
        return [name for name, _ in DEPARTMENTS]
    code_to_name = {code: name for name, code in DEPARTMENTS}
    result = []
    for token in spec.split(","):
        token = token.strip()
        if not token:
            continue
        if token in DEPT_CODE:
            result.append(token)
        elif token in code_to_name:
            result.append(code_to_name[token])
        else:
            raise SystemExit(f"未知科別: {token}（可用: {', '.join(DEPT_CODE)}）")
    return result


def write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="西園醫院看診進度抓取")
    ap.add_argument("--session", choices=list(SESSIONS), default=None,
                    help="指定時段；未指定則依 Asia/Taipei 現在時間判斷（含結束後45分鐘補抓）")
    ap.add_argument("--departments", default=None,
                    help="逗號分隔科別名或代碼子集，預設全部21科")
    ap.add_argument("--output-dir", default=None,
                    help="data 目錄（預設 <repo>/data）")
    ap.add_argument("--dry-run", action="store_true",
                    help="抓取並印出摘要，但不寫任何檔案")
    ap.add_argument("--analytics-only", action="store_true",
                    help="不抓取，只由既有 snapshots 重建 analytics.json")
    ap.add_argument("--delay", type=float, default=1.2,
                    help="逐科請求間隔秒數（最小1.0，預設1.2）")
    ap.add_argument("--timeout", type=float, default=15.0, help="單次請求逾時秒數")
    ap.add_argument("--retention-days", type=int, default=365,
                    help="snapshot 保留天數（預設365）")
    ap.add_argument("--no-prune", action="store_true", help="不執行保留政策清理")
    ap.add_argument("--no-schedule", action="store_true",
                    help="不更新應開診對照表（班表/停診公告）")
    ap.add_argument("--force-schedule", action="store_true",
                    help="強制重抓班表與停診公告（忽略過期判斷）")
    ap.add_argument("--skip-analytics", action="store_true",
                    help="不重建 analytics.json（供高頻抓取時降低 commit 體積，"
                         "另以 --analytics-only 每日重建）")
    args = ap.parse_args(argv)

    data_dir = Path(args.output_dir) if args.output_dir else \
        Path(__file__).resolve().parent.parent / "data"
    now = datetime.now(TAIPEI)

    if args.analytics_only:
        if not args.no_prune and not args.dry_run:
            print("prune:", prune_snapshots(data_dir, now.date(), args.retention_days))
        analytics = build_analytics(load_snapshots(data_dir), now)
        if args.dry_run:
            print(json.dumps({"dry_run": True, "data_range": analytics["data_range"]},
                             ensure_ascii=False))
        else:
            write_json(data_dir / "analytics.json", analytics)
            print(f"analytics rebuilt: {analytics['data_range']}")
        return 0

    session = args.session or detect_session(now)
    if session is None:
        print(json.dumps({"skipped": True, "reason": "非門診時間（含補抓窗口外）",
                          "now": now.isoformat()}, ensure_ascii=False))
        return 0

    departments = resolve_departments(args.departments)
    result = fetch_session(session, departments, delay=max(args.delay, 1.0),
                           timeout=args.timeout)
    generated_at = datetime.now(TAIPEI)
    latest = build_latest(session, result, generated_at)

    ok_depts = [d for d in result["department_status"] if d["ok"]]
    summary = {
        "session": session, "session_label": SESSIONS[session]["label"],
        "generated_at": latest["generated_at"],
        "source_data_time": latest["source_data_time"],
        "departments_ok": len(ok_depts),
        "departments_total": len(departments),
        "records": len(result["records"]),
        "empty_departments": [d["department"] for d in ok_depts if d["record_count"] == 0],
        "failed_departments": [{"department": d["department"], "error": d["error"]}
                               for d in result["department_status"] if not d["ok"]],
        "captcha_suspected": result["captcha_suspected"],
        "dry_run": args.dry_run,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))

    if result["captcha_suspected"]:
        print("疑似 CAPTCHA/挑戰：已整體停止，未嘗試繞過，未寫入資料。", file=sys.stderr)
        return 2
    if not ok_depts:
        print("全部科別抓取失敗，未寫入資料。", file=sys.stderr)
        return 1
    if args.dry_run:
        return 0

    prev = None
    prev_path = data_dir / "latest.json"
    if prev_path.is_file():
        try:
            prev = json.loads(prev_path.read_text(encoding="utf-8"))
        except Exception:
            prev = None

    # 應開診對照表：併入 latest.json 的 schedule 欄位持久化（workflow 的
    # commit 清單含 latest.json，不含 data/schedule.json）。班表每週、
    # 停診公告換日才重抓；失敗只記 errors，絕不拖垮進度抓取。
    prev_schedule = (prev or {}).get("schedule")
    if not isinstance(prev_schedule, dict):
        # 初始種子：repo 內的 data/schedule.json（首次上線時隨程式推上）
        seed_path = data_dir / "schedule.json"
        if seed_path.is_file():
            try:
                prev_schedule = json.loads(seed_path.read_text(encoding="utf-8"))
            except Exception:
                prev_schedule = None
    schedule = prev_schedule
    if not args.no_schedule:
        try:
            schedule = refresh_schedule(prev_schedule, generated_at,
                                        delay=max(args.delay, 1.0),
                                        timeout=args.timeout,
                                        force=args.force_schedule)
            print("schedule:", json.dumps({
                "entries": len(schedule.get("entries", [])),
                "closures": len(schedule.get("closures", [])),
                "timetable_fetched_at": schedule.get("timetable_fetched_at"),
                "closures_fetched_at": schedule.get("closures_fetched_at"),
                "errors": schedule.get("errors", []),
            }, ensure_ascii=False))
        except Exception as e:  # 理論上 refresh_schedule 不拋例外，雙重保險
            print(f"schedule 更新失敗（沿用舊資料）: {type(e).__name__}: {e}",
                  file=sys.stderr)
            schedule = prev_schedule
    if isinstance(schedule, dict) and schedule.get("entries"):
        latest["schedule"] = schedule
    schedule_changed = json.dumps(schedule, ensure_ascii=False, sort_keys=True) != \
        json.dumps(prev_schedule, ensure_ascii=False, sort_keys=True)

    # 無資料且與上一份同日同時段同為空：不重寫，避免週末/無診時段每輪空 commit
    # （但班表剛更新時要寫入，讓 schedule 欄位落地）
    if (not result["records"] and prev and prev.get("date") == latest["date"]
            and prev.get("session") == session and not prev.get("records")
            and not schedule_changed):
        print("skipped_no_change: 本時段仍無資料且與上一份相同，未重寫")
        return 0
    # today_series 累積於 latest.json：同日沿用上一份的點 + 本輪，讓醫師曲線即時更新，
    # 不必每輪重建 analytics.json。
    series = []
    if prev and prev.get("date") == latest["date"] and isinstance(prev.get("today_series"), list):
        series = prev["today_series"]
    seen = {(x.get("captured_at"), x.get("department"), x.get("doctor")) for x in series}
    for r in result["records"]:
        key = (r["captured_at"], r["department"], r["doctor"])
        if key not in seen:
            series.append({
                "captured_at": r["captured_at"], "session": r["session"],
                "department": r["department"], "doctor": r["doctor"],
                "current_number": r.get("current_number"),
                "waiting": r.get("waiting"), "status": r.get("status"),
            })
            seen.add(key)
    latest["today_series"] = series
    write_json(data_dir / "latest.json", latest)
    append_snapshots(data_dir, result["records"])
    if not args.no_prune:
        print("prune:", prune_snapshots(data_dir, generated_at.date(), args.retention_days))
    if args.skip_analytics:
        print(f"wrote {data_dir}/latest.json, snapshots (analytics skipped)")
    else:
        analytics = build_analytics(load_snapshots(data_dir), generated_at)
        write_json(data_dir / "analytics.json", analytics)
        print(f"wrote {data_dir}/latest.json, snapshots, analytics.json "
              f"({analytics['data_range']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
