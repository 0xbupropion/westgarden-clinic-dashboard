'use strict';
/* 西園門診戰情表 — 前端 PWA（vanilla JS，無外部依賴）
   資料：data/latest.json、data/analytics.json（相對路徑，cache-busting）
   範例模式：data/sample-latest.json、data/sample-analytics.json（sample:true，預設關閉） */

var SESSIONS = { morning: '上午', afternoon: '下午', evening: '夜診' };
var WEEKDAYS = ['', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
var REFRESH_SECONDS = 60;

var state = {
  latest: null,
  analytics: null,
  latestError: null,
  analyticsError: null,
  sampleMode: false,
  sessionTab: null,        // 目前選的時段分頁
  search: '',
  sort: 'waiting',
  onlyFav: false,
  rankMetric: 'avg',       // avg | median
  countdown: REFRESH_SECONDS,
  loading: false,
  monthOffset: 1,          // 應開診月曆：1=下個月（預設），0=本月
  selectedCalDate: null,   // 月曆選取日期 YYYY-MM-DD
  scheduleFallback: null,  // data/schedule.json
  nowOverrideMs: null      // 測試模擬現在時間（null=裝置時間） 初始種子（latest.schedule 優先）
};

var favs = loadFavs();

function loadFavs() {
  try {
    var raw = localStorage.getItem('wg-clinic-favs');
    var arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (e) { return new Set(); }
}
function saveFavs() {
  try { localStorage.setItem('wg-clinic-favs', JSON.stringify(Array.from(favs))); } catch (e) { /* 忽略 */ }
}
function favKey(department, doctor) { return (department || '') + '|' + (doctor || ''); }

function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function num(v) { return (typeof v === 'number' && isFinite(v)) ? v : null; }
function fmtNum(v, digits) {
  var n = num(v);
  if (n === null) return '—';
  return digits ? n.toFixed(digits) : String(Math.round(n));
}
function fmtTime(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}
function fmtClock(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false });
}
function isStopped(rec) {
  if (!rec) return false;
  var s = String(rec.status || '');
  return s.indexOf('停診') >= 0 || s.toLowerCase().indexOf('closed') >= 0 || s.toLowerCase().indexOf('stopped') >= 0;
}
/* 熱力分級：顏色之外一定附文字標籤（無障礙） */
function heatOf(rec) {
  if (isStopped(rec)) return { cls: 'gray', label: '已停診' };
  var w = num(rec && rec.waiting);
  if (w === null) return { cls: 'gray', label: '資料不足' };
  if (w <= 3) return { cls: 'green', label: '快結束' };
  if (w >= 15) return { cls: 'red', label: '塞' };
  if (w >= 8) return { cls: 'yellow', label: '偏多' };
  return { cls: 'yellow', label: '進行中' };
}
function estTotal(rec) {
  var c = num(rec && rec.current_number), w = num(rec && rec.waiting);
  if (c === null || w === null || isStopped(rec)) return null;
  return c + w;
}

/* ---------------- 處方量校準預估 ----------------
   依據：2026 年 1–10 月藥劑科門急診處方實際量（304 天逐日轉錄分析）。
   「目前號＋未看診」估計量高估實際處方約 1.5–1.9 倍：
   12/17(四) 夜診估計 501 vs 週四晚班實際平均約 270 張（比值約 0.54）；
   12/18(五) 上午估計約 500 vs 週五早班實際平均 386 張。
   係數集中在此，未來配對 2–4 週「估計量峰值 vs 藥局實際時段張數」後更新。
   午診尚無配對觀測，取早診與晚診之間 0.60，屬推估。 */
var CALIBRATION = {
  factors: { morning: 0.65, afternoon: 0.60, evening: 0.55 },
  estimatedFactor: { afternoon: true },   // 午診係數為推估，尚無配對觀測
  sourceLabel: '依 2026 年 1–10 月實際處方量校準',
  // 星期別 × 時段實際處方平均（張）：藥局時段 早 8–12:30／午 12:30–18／晚 18–24，含急診
  baseline: {
    1: { morning: 502, afternoon: 382, evening: 282, total: 1188 },
    2: { morning: 398, afternoon: 247, evening: 330, total: 999 },
    3: { morning: 425, afternoon: 250, evening: 189, total: 889 },
    4: { morning: 327, afternoon: 406, evening: 270, total: 1023 },
    5: { morning: 386, afternoon: 218, evening: 244, total: 872 },
    6: { morning: 418, afternoon: 78, evening: 36, total: 554 },
    7: { morning: 25, afternoon: 36, evening: 36, total: 121 }
  },
  shiftLabel: { morning: '早班', afternoon: '午班', evening: '晚班' }
};
function calibratedEstimate(estSum, session, dateStr) {
  var factor = CALIBRATION.factors[session];
  if (factor == null || num(estSum) === null) return null;
  var estimated = Math.round(estSum * factor);
  var weekday = dateStr ? weekdayOfDateKey(dateStr) : null;
  var base = (weekday && CALIBRATION.baseline[weekday])
    ? CALIBRATION.baseline[weekday][session] : null;
  var pct = (base && base > 0) ? Math.round(estimated / base * 100) : null;
  var mood = pct === null ? null
    : pct >= 110 ? '比平常忙'
    : pct >= 90 ? '接近平常'
    : '比平常閒';
  return {
    factor: factor,
    factorEstimated: !!CALIBRATION.estimatedFactor[session],
    estimated: estimated,
    weekday: weekday,
    weekdayLabel: weekday ? (WEEKDAYS[weekday] || '').replace('星期', '週') : null,
    shiftLabel: CALIBRATION.shiftLabel[session] || SESSIONS[session] || '',
    baseline: base,
    pctOfBaseline: pct,
    mood: mood
  };
}

/* 疑似已看完（布布臨床經驗規則）：目前號超過 30 分鐘未推進。
   保守判斷：需要至少兩個時間點、同目前號的連續觀測跨度 >30 分鐘才標；
   單點、證據不足、剛好 30 分鐘都不標。醫師已消失（未顯示）時，
   必須消失前已觀測到同號 >30 分鐘才標，不用消失後的時間灌水。 */
var STALL_MINUTES = 30;
function stallInfo(points, refMs, stillShown) {
  var pts = (points || []).filter(function (p) {
    return p && isFinite(p.t) && num(p.current) !== null;
  }).slice().sort(function (a, b) { return a.t - b.t; });
  if (pts.length < 2 || !isFinite(refMs)) return null;
  var last = pts[pts.length - 1];
  var runStart = pts.length - 1;
  while (runStart > 0 && pts[runStart - 1].current === last.current) runStart -= 1;
  var runCount = pts.length - runStart;
  if (runCount < 2) return null;
  var sinceMs = pts[runStart].t;               // 同目前號首次觀測（最後推進不晚於此）
  var evidenceEndMs = stillShown ? refMs : last.t;
  if (evidenceEndMs - sinceMs <= STALL_MINUTES * 60000) return null;
  return {
    stalled: true,
    current: last.current,
    sinceMs: sinceMs,
    lastAdvanceMs: sinceMs,
    advanceKnown: runStart > 0,                // false = 序列一開始就同號，推進時間只知不晚於 sinceMs
    minutes: Math.floor((evidenceEndMs - sinceMs) / 60000)
  };
}
function seriesPoints() {
  var rows = (state.latest && Array.isArray(state.latest.today_series) && state.latest.today_series.length)
    ? state.latest.today_series
    : (state.analytics && Array.isArray(state.analytics.today_series) ? state.analytics.today_series : []);
  return rows;
}
/* 回傳 { key: stallInfo }，只對即時時段判斷；ref = latest.generated_at */
function stallMapOf(view) {
  var map = {};
  if (!view || !view.isLive || !state.latest) return map;
  var refMs = new Date(state.latest.generated_at).getTime();
  if (!isFinite(refMs)) return map;
  var byKey = {};
  seriesPoints().forEach(function (p) {
    if (!p || p.session !== view.session) return;
    if (view.date && String(p.captured_at || '').slice(0, 10) !== view.date) return;
    if (isStopped(p)) return;
    var t = new Date(p.captured_at).getTime();
    if (!isFinite(t)) return;
    var key = favKey(p.department, p.doctor);
    (byKey[key] = byKey[key] || []).push({ t: t, current: num(p.current_number) });
  });
  var shownKeys = {};
  view.records.forEach(function (r) {
    var key = favKey(r.department, r.doctor);
    shownKeys[key] = true;
    if (isStopped(r)) return;
    var pts = (byKey[key] || []).slice();
    var rt = new Date(r.captured_at || r.source_time || state.latest.generated_at).getTime();
    if (isFinite(rt)) pts.push({ t: rt, current: num(r.current_number) });
    var info = stallInfo(pts, refMs, true);
    if (info) map[key] = info;
  });
  Object.keys(byKey).forEach(function (key) {
    if (shownKeys[key] || map[key]) return;
    var info = stallInfo(byKey[key], refMs, false);   // 已消失：消失前證據需 >30 分鐘
    if (info) map[key] = info;
  });
  // 時段結束推估（夜診22點後非皮膚科、隔天舊資料等）：補標顯示中診間；
  // 已有停滯證據者保留停滯標籤（較具體）。資料逾時（stale）不補標。
  var fresh = currentFreshness();
  if (fresh.state === 'ended' || fresh.state === 'evening-late') {
    view.records.forEach(function (r) {
      var key = favKey(r.department, r.doctor);
      if (map[key]) return;
      var mark = sessionEndMark(r, fresh);
      if (mark) map[key] = mark;
    });
  }
  return map;
}


/* ---------------- 資料新鮮度／時段結束推估 ----------------
   布布 2026-12-18 02:06 發現：夜診抓取窗口只到 21:15，latest 停在前晚
   20:56，前端把舊快照當即時顯示，郭志豪看起來凌晨還在看。
   判斷（Asia/Taipei 現在時間 vs latest.generated_at 與時段）：
   - 資料日期不是今天、或已超過該時段合理結束時間 → 時段已結束，
     明確標最後資料時間，不讓人誤以為還在看。
   - 夜診 22:00 後非皮膚科標疑似已看完（布布經驗：夜診除皮膚科外
     通常看到晚上十點多結束）；皮膚科 23:00 後才標。
   - 上午 13:30／下午 18:30 後標時段結束，醫師卡疑似已看完。
   - 時段內資料逾 30 分鐘未更新 → 資料逾時未更新警告（抓取可能失敗），
     不誤標醫師看完。30 分鐘停滯規則維持 generated_at 基準，不灌水。 */
var SESSION_END_MIN = { morning: 13 * 60 + 30, afternoon: 18 * 60 + 30, evening: 23 * 60 };
var SESSION_START_MIN = { morning: 9 * 60, afternoon: 14 * 60, evening: 18 * 60 };
var STALE_MINUTES = 30;
function taipeiParts(ms) {
  var d = new Date(ms);
  try {
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(d);
    var map = {};
    parts.forEach(function (x) { map[x.type] = x.value; });
    if (map.year) {
      return {
        date: map.year + '-' + map.month + '-' + map.day,
        minutes: parseInt(map.hour, 10) * 60 + parseInt(map.minute, 10)
      };
    }
  } catch (e) { /* fallback below */ }
  return {
    date: d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()),
    minutes: d.getHours() * 60 + d.getMinutes()
  };
}
function nowMs() { return state.nowOverrideMs || Date.now(); }
function freshnessOf(latest, atMs, sampleMode) {
  if (!latest || sampleMode) return { state: 'live' };
  var genMs = new Date(latest.generated_at).getTime();
  var now = taipeiParts(atMs);
  var dataDate = /^\d{4}-\d{2}-\d{2}$/.test(latest.date || '')
    ? latest.date
    : (isFinite(genMs) ? taipeiParts(genMs).date : null);
  var session = latest.session;
  var ageMinutes = isFinite(genMs) ? Math.floor((atMs - genMs) / 60000) : null;
  var base = { ageMinutes: ageMinutes, dataDate: dataDate, session: session, generatedAt: latest.generated_at };
  if (dataDate && dataDate < now.date) {
    base.state = 'ended'; base.reason = 'past-date'; return base;
  }
  if (dataDate && dataDate === now.date && SESSION_END_MIN[session] != null) {
    if (now.minutes > SESSION_END_MIN[session]) {
      base.state = 'ended'; base.reason = 'past-end'; return base;
    }
    if (session === 'evening' && now.minutes > 22 * 60) {
      base.state = 'evening-late'; return base;   // 非皮膚科疑似已看完，皮膚科可能還在看
    }
  }
  if (ageMinutes !== null && ageMinutes > STALE_MINUTES &&
      SESSION_START_MIN[session] != null && now.minutes >= SESSION_START_MIN[session] - 15) {
    base.state = 'stale'; return base;
  }
  base.state = 'live'; return base;
}
function currentFreshness() { return freshnessOf(state.latest, nowMs(), state.sampleMode); }
/* 時段結束推估標記；回傳 null 表示不標（皮膚科夜診 23:00 前、資料逾時等） */
function sessionEndMark(rec, fresh) {
  if (!rec || isStopped(rec) || !fresh) return null;
  var isDerm = String(rec.department || '').indexOf('皮膚科') >= 0;
  if (fresh.state === 'evening-late') {
    if (isDerm) return null;
    return { stalled: true, sessionEnded: true, label: '疑似已看完（夜診通常22點多結束）',
             note: '時段結束推估 · 最後資料 ' + fmtTime(fresh.generatedAt) };
  }
  if (fresh.state !== 'ended') return null;
  var label = (fresh.session === 'evening' && !isDerm)
    ? '疑似已看完（夜診通常22點多結束）'
    : '疑似已看完（時段已結束・推估）';
  return { stalled: true, sessionEnded: true, label: label,
           note: '時段已結束推估 · 最後資料 ' + fmtTime(fresh.generatedAt) };
}
function freshnessBanner(fresh) {
  if (!fresh || fresh.state === 'live') return '';
  var last = '最後資料 ' + fmtTime(fresh.generatedAt);
  if (fresh.state === 'ended') return '🕐 時段已結束 · ' + last + '（以下為最後快照，不是即時看診中）';
  if (fresh.state === 'evening-late') return '🌙 夜診多數診間疑似已看完（皮膚科除外）· ' + last;
  if (fresh.state === 'stale') return '⚠️ 資料逾時未更新（已 ' + fresh.ageMinutes + ' 分鐘，抓取可能失敗）· ' + last + '，數字僅供參考';
  return '';
}

/* ---------------- 資料載入 ---------------- */
function fetchJson(path) {
  var url = path + '?t=' + Date.now();
  return fetch(url, { cache: 'no-store' }).then(function (res) {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  });
}

function loadData() {
  if (state.loading) return Promise.resolve();
  state.loading = true;
  state.countdown = REFRESH_SECONDS;
  renderCountdown();
  var latestPath = state.sampleMode ? 'data/sample-latest.json' : 'data/latest.json';
  var analyticsPath = state.sampleMode ? 'data/sample-analytics.json' : 'data/analytics.json';
  var schedulePath = state.sampleMode ? null : 'data/schedule.json';
  return Promise.allSettled([
    fetchJson(latestPath), fetchJson(analyticsPath),
    schedulePath ? fetchJson(schedulePath) : Promise.reject(new Error('sample'))
  ]).then(function (results) {
    if (results[2].status === 'fulfilled') state.scheduleFallback = results[2].value || null;
    state.loading = false;
    if (results[0].status === 'fulfilled') {
      state.latest = results[0].value || {};
      state.latestError = null;
      if (!state.sessionTab && state.latest.session) state.sessionTab = state.latest.session;
    } else {
      state.latestError = results[0].reason;
      if (!state.latest) state.latest = null;
    }
    if (results[1].status === 'fulfilled') {
      state.analytics = results[1].value || {};
      state.analyticsError = null;
    } else {
      state.analyticsError = results[1].reason;
      if (!state.analytics) state.analytics = null;
    }
    renderAll();
  });
}

/* ---------------- 渲染：頂部 ---------------- */
function renderHeader() {
  var L = state.latest;
  var meta = $('headerMeta'), line = $('metaLine');
  if (!L) {
    meta.textContent = state.sampleMode ? '範例資料載入失敗' : '尚無資料（等待排程首次抓取）';
    line.innerHTML = '';
    return;
  }
  var dateTxt = L.date || '';
  var wd = WEEKDAYS[L.weekday] || '';
  var sess = L.session_label || SESSIONS[L.session] || '';
  meta.textContent = [dateTxt, wd, sess].filter(Boolean).join(' · ') || '門診戰情表';
  var parts = [];
  parts.push('<span>資料更新：<b>' + esc(fmtTime(L.generated_at)) + '</b></span>');
  if (L.source_data_time) parts.push('<span>來源資料時間：<b>' + esc(fmtTime(L.source_data_time)) + '</b></span>');
  parts.push('<span>每 60 秒自動重讀（排程約 10–15 分鐘更新來源）</span>');
  if (L.source_url) parts.push('<span><a href="' + esc(L.source_url) + '" target="_blank" rel="noopener noreferrer">來源頁面 ↗</a></span>');
  line.innerHTML = parts.join('');
  if (L.source_url) $('sourceLink').href = L.source_url;
}

function renderAlert() {
  var box = $('alertBanner');
  var msgs = [];
  if (state.latestError && !state.latest) {
    msgs.push(state.sampleMode
      ? '範例資料檔讀取失敗（data/sample-latest.json）。'
      : '目前讀不到即時資料（data/latest.json 不存在或抓取尚未完成），畫面先顯示空狀態，排程更新後會自動出現。');
  } else if (state.latestError) {
    msgs.push('本次重新整理失敗，顯示的是上一次成功讀到的資料。');
  }
  if (state.analyticsError && !state.analytics) {
    msgs.push('分析資料（data/analytics.json）尚不存在，排班分析分頁會在累積後顯示。');
  }
  var freshBanner = freshnessBanner(currentFreshness());
  if (freshBanner) msgs.unshift(freshBanner);
  // 科別抓取狀態異常提示
  var ds = state.latest && Array.isArray(state.latest.department_status) ? state.latest.department_status : [];
  var bad = ds.filter(function (d) { return d && d.ok === false; });
  if (bad.length) {
    msgs.push('有 ' + bad.length + ' 科本次抓取失敗：' + bad.map(function (d) { return esc(d.department || ''); }).join('、') + '，其餘科別正常顯示。');
  }
  if (msgs.length) { box.innerHTML = msgs.join('<br>'); box.hidden = false; }
  else box.hidden = true;
  $('sampleBanner').hidden = !state.sampleMode;
}

/* ---------------- 渲染：總覽 ---------------- */
function liveRecords() {
  var recs = state.latest && Array.isArray(state.latest.records) ? state.latest.records : [];
  return recs.filter(function (r) { return r && (r.doctor || r.department); });
}

/* 非即時時段：從 analytics.daily_sessions 找最近一次該時段彙總 */
function summaryRecords(session) {
  var rows = state.analytics && Array.isArray(state.analytics.daily_sessions) ? state.analytics.daily_sessions : [];
  var mine = rows.filter(function (r) { return r && r.session === session; });
  if (!mine.length) return { date: null, records: [] };
  var latestDate = mine.reduce(function (acc, r) { return (r.date && r.date > acc) ? r.date : acc; }, '');
  var recs = mine.filter(function (r) { return r.date === latestDate; }).map(function (r) {
    return {
      department: r.department, doctor: r.doctor,
      current_number: num(r.last_current) !== null ? r.last_current : r.max_current,
      waiting: num(r.last_waiting) !== null ? r.last_waiting : r.max_waiting,
      status: '', _summary: r
    };
  });
  return { date: latestDate, records: recs };
}

function currentView() {
  var liveSession = state.latest ? state.latest.session : null;
  var tab = state.sessionTab || liveSession || 'morning';
  if (state.latest && tab === liveSession) {
    return { isLive: true, session: tab, records: liveRecords(), date: state.latest.date };
  }
  var s = summaryRecords(tab);
  return { isLive: false, session: tab, records: s.records, date: s.date };
}

function applyFilters(records, view) {
  var stalls = view ? stallMapOf(view) : {};
  var q = state.search.trim().toLowerCase();
  var out = records.filter(function (r) {
    if (state.onlyFav && !favs.has(favKey(r.department, r.doctor))) return false;
    if (!q) return true;
    return String(r.doctor || '').toLowerCase().indexOf(q) >= 0 ||
           String(r.department || '').toLowerCase().indexOf(q) >= 0;
  });
  out.sort(function (a, b) {
    var fa = favs.has(favKey(a.department, a.doctor)) ? 0 : 1;
    var fb = favs.has(favKey(b.department, b.doctor)) ? 0 : 1;
    if (fa !== fb) return fa - fb; // 自選置頂
    if (state.sort === 'department') {
      var d = String(a.department || '').localeCompare(String(b.department || ''), 'zh-Hant');
      if (d !== 0) return d;
      return String(a.doctor || '').localeCompare(String(b.doctor || ''), 'zh-Hant');
    }
    if (state.sort === 'current') {
      return (num(b.current_number) || -1) - (num(a.current_number) || -1);
    }
    // waiting 預設：已停診／疑似已看完沉底
    var sa = (isStopped(a) || stalls[favKey(a.department, a.doctor)]) ? 1 : 0;
    var sb = (isStopped(b) || stalls[favKey(b.department, b.doctor)]) ? 1 : 0;
    if (sa !== sb) return sa - sb;
    return (num(b.waiting) || -1) - (num(a.waiting) || -1);
  });
  return out;
}

/* ---------------- 應開診對照表 ----------------
   schedule 來源：latest.schedule（排程併入）優先，data/schedule.json 種子 fallback。
   應開 = 當日星期該時段排班扣停診公告；顯示中 = 應開診裡已出現在進度名單者。 */
function scheduleData() {
  if (state.sampleMode) return null;
  var s = (state.latest && state.latest.schedule) || state.scheduleFallback;
  return (s && Array.isArray(s.entries) && s.entries.length) ? s : null;
}
function coverageOf(view) {
  var s = scheduleData();
  if (!s || !view.date) return null;
  var d = new Date(view.date + 'T00:00:00');
  if (isNaN(d.getTime())) return null;
  var weekday = d.getDay() === 0 ? 7 : d.getDay();
  var closures = Array.isArray(s.closures) ? s.closures : [];
  var closedKeys = {};
  closures.forEach(function (c) {
    if (c && c.date === view.date && c.session === view.session) {
      closedKeys[favKey(c.department, c.doctor)] = c;
    }
  });
  var shownKeys = {};
  view.records.forEach(function (r) { shownKeys[favKey(r.department, r.doctor)] = r; });
  var stalls = stallMapOf(view);
  var expected = [], closed = [], missing = [], missingStalled = [], shownCount = 0, shownStalled = 0;
  s.entries.forEach(function (e) {
    if (!e || e.weekday !== weekday || e.session !== view.session) return;
    var key = favKey(e.department, e.doctor);
    if (closedKeys[key]) { closed.push(e); return; }
    expected.push(e);
    if (shownKeys[key]) {
      shownCount += 1;
      if (stalls[key]) shownStalled += 1;
    } else if (stalls[key]) missingStalled.push(e);
    else missing.push(e);
  });
  if (!expected.length && !closed.length) return null;
  var expectedKeys = {};
  expected.forEach(function (e) { expectedKeys[favKey(e.department, e.doctor)] = true; });
  var extra = view.records.filter(function (r) {
    return !expectedKeys[favKey(r.department, r.doctor)] && !closedKeys[favKey(r.department, r.doctor)];
  });
  return {
    schedule: s, expected: expected, closed: closed, missing: missing,
    missingStalled: missingStalled, shownStalled: shownStalled,
    shown: shownCount, total: expected.length, extra: extra
  };
}
/* ---------------- 應開診月曆（下個月每天各時段應開診數） ----------------
   醫院以週為單位、每週哪個時段哪位醫師固定：應開 = 該日星期週班表扣已知停診公告。
   無排班日（週日、週六下午/夜診等）為 0／休診；國定假日臨時調整以公告為準。 */
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function dateKeyOf(y, m, d) { return y + '-' + pad2(m) + '-' + pad2(d); }
function weekdayOfDateKey(dateStr) {
  var d = new Date(dateStr + 'T00:00:00');
  if (isNaN(d.getTime())) return null;
  return d.getDay() === 0 ? 7 : d.getDay();   // 1=週一 … 7=週日（與班表一致）
}
function expectedForDate(schedule, dateStr) {
  var weekday = weekdayOfDateKey(dateStr);
  var sessions = {};
  ['morning', 'afternoon', 'evening'].forEach(function (session) {
    sessions[session] = { expected: [], closed: [], closedOther: [] };
  });
  if (!schedule || weekday === null) return { date: dateStr, weekday: weekday, sessions: sessions };
  var closures = Array.isArray(schedule.closures) ? schedule.closures : [];
  var closedKeys = {};
  closures.forEach(function (c) {
    if (c && c.date === dateStr && sessions[c.session]) {
      closedKeys[c.session + '|' + favKey(c.department, c.doctor)] = c;
    }
  });
  var seen = {};
  (Array.isArray(schedule.entries) ? schedule.entries : []).forEach(function (e) {
    if (!e || e.weekday !== weekday || !sessions[e.session]) return;
    var key = e.session + '|' + favKey(e.department, e.doctor);
    if (seen[key]) return;
    seen[key] = true;
    if (closedKeys[key]) sessions[e.session].closed.push(e);
    else sessions[e.session].expected.push(e);
  });
  // 停診公告中不在週班表者（如疫苗門診）：不影響應開診數，詳情另列供參考
  closures.forEach(function (c) {
    if (!c || c.date !== dateStr || !sessions[c.session]) return;
    var key = c.session + '|' + favKey(c.department, c.doctor);
    if (!seen[key]) sessions[c.session].closedOther.push(c);
  });
  return { date: dateStr, weekday: weekday, sessions: sessions };
}
function monthCalendar(schedule, year, month) {   // month: 1–12
  var daysInMonth = new Date(year, month, 0).getDate();
  var days = [];
  for (var d = 1; d <= daysInMonth; d++) {
    days.push(expectedForDate(schedule, dateKeyOf(year, month, d)));
  }
  return days;
}
function taipeiTodayKey() {
  try {
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    var map = {};
    parts.forEach(function (p) { map[p.type] = p.value; });
    if (map.year && map.month && map.day) return map.year + '-' + map.month + '-' + map.day;
  } catch (e) { /* fallback below */ }
  var now = new Date();
  return dateKeyOf(now.getFullYear(), now.getMonth() + 1, now.getDate());
}
function calendarBaseKey() {
  // 以資料日期為準（latest.date），無資料時用今天（Asia/Taipei）
  if (state.latest && /^\d{4}-\d{2}-\d{2}$/.test(state.latest.date || '')) return state.latest.date;
  return taipeiTodayKey();
}
function renderMonthCalendar() {
  var wrap = $('calendarWrap');
  if (!wrap) return;
  var s = scheduleData();
  if (!s) {
    wrap.innerHTML = '<div class="empty"><span class="big" aria-hidden="true">🗓️</span>' +
      '<h2>班表資料累積中</h2><p>' + (state.sampleMode
        ? '範例模式沒有班表資料，關閉範例模式後這裡會依週班表與停診公告推算應開診月曆。'
        : '尚讀不到門診班表（latest.schedule／data/schedule.json），排程抓到班表後這裡會自動出現下個月每天各時段應開診數。') +
      '</p></div>';
    return;
  }
  var base = calendarBaseKey();
  var baseY = parseInt(base.slice(0, 4), 10), baseM = parseInt(base.slice(5, 7), 10);
  var offset = state.monthOffset === 0 ? 0 : 1;
  var totalMonths = baseY * 12 + (baseM - 1) + offset;
  var year = Math.floor(totalMonths / 12), month = totalMonths % 12 + 1;
  var days = monthCalendar(s, year, month);
  var monthPrefix = year + '-' + pad2(month) + '-';
  var todayKey = taipeiTodayKey();
  if (!state.selectedCalDate || state.selectedCalDate.indexOf(monthPrefix) !== 0) {
    state.selectedCalDate = todayKey.indexOf(monthPrefix) === 0 ? todayKey : monthPrefix + '01';
  }
  var totals = { morning: 0, afternoon: 0, evening: 0 };
  days.forEach(function (day) {
    ['morning', 'afternoon', 'evening'].forEach(function (session) {
      totals[session] += day.sessions[session].expected.length;
    });
  });
  var firstWeekday = days[0].weekday;   // 1=週一
  var blanks = '';
  for (var i = 1; i < firstWeekday; i++) blanks += '<div class="cal-day blank" aria-hidden="true"></div>';
  var cells = days.map(function (day) {
    var counts = ['morning', 'afternoon', 'evening'].map(function (session) {
      return day.sessions[session].expected.length;
    });
    var closedCount = ['morning', 'afternoon', 'evening'].reduce(function (sum, session) {
      return sum + day.sessions[session].closed.length;
    }, 0);
    var allZero = counts[0] + counts[1] + counts[2] === 0;
    var selected = day.date === state.selectedCalDate;
    return '<button type="button" class="cal-day' + (allZero ? ' rest' : '') +
      (day.date === todayKey ? ' today' : '') + (selected ? ' selected' : '') +
      '" data-cal-date="' + day.date + '" aria-pressed="' + selected + '" aria-label="' +
      esc(day.date + ' ' + (WEEKDAYS[day.weekday] || '') + '，上午應開 ' + counts[0] +
        ' 診、下午 ' + counts[1] + ' 診、夜診 ' + counts[2] + ' 診' +
        (closedCount ? '，停診 ' + closedCount + ' 診' : '')) + '">' +
      '<span class="cal-date">' + parseInt(day.date.slice(8, 10), 10) +
      (day.date === todayKey ? '<span class="cal-today">今天</span>' : '') + '</span>' +
      (allZero
        ? '<span class="cal-rest">休診</span>'
        : '<span class="cal-counts"><span>上 <b>' + counts[0] + '</b></span>' +
          '<span>下 <b>' + counts[1] + '</b></span><span>夜 <b>' + counts[2] + '</b></span></span>') +
      (closedCount ? '<span class="cal-closed">停 ' + closedCount + '</span>' : '') +
      '</button>';
  }).join('');
  var selectedDay = days.filter(function (d) { return d.date === state.selectedCalDate; })[0] || days[0];
  function doctorChip(e, label, cls) {
    var room = e.room ? String(e.room).replace(/診$/, '') + '診' : '';
    return '<span class="cov-chip ' + cls + '">' + esc(e.department || '') + ' ' + esc(e.doctor || '') +
      (room ? ' · ' + esc(room) : '') + (e.self_booked ? '（自約診）' : '') +
      '<span class="cov-chip-label">' + label + '</span></span>';
  }
  var detail = '<div class="cal-detail"><h3>' + esc(selectedDay.date) + ' ' +
    esc(WEEKDAYS[selectedDay.weekday] || '') + ' 應開診名單</h3>' +
    ['morning', 'afternoon', 'evening'].map(function (session) {
      var info = selectedDay.sessions[session];
      var html = '<div class="cov-group"><span class="cov-group-label">' + SESSIONS[session] +
        '應開 ' + info.expected.length + ' 診</span>' +
        (info.expected.length
          ? info.expected.map(function (e) { return doctorChip(e, '應開', 'extra'); }).join('')
          : '<span class="hint">無排班／休診</span>') + '</div>';
      if (info.closed.length) {
        html += '<div class="cov-group"><span class="cov-group-label">' + SESSIONS[session] + '停診</span>' +
          info.closed.map(function (e) { return doctorChip(e, '停診', 'closed'); }).join('') + '</div>';
      }
      if (info.closedOther.length) {
        html += '<div class="cov-group"><span class="cov-group-label">' + SESSIONS[session] + '其他停診公告</span>' +
          info.closedOther.map(function (e) { return doctorChip(e, '停診', 'closed'); }).join('') + '</div>';
      }
      return html;
    }).join('') + '</div>';
  wrap.innerHTML = '<section class="card calendar-card" aria-label="應開診月曆">' +
    '<h2>' + (offset === 1 ? '下個月' : '本月') + '應開診月曆（' + year + ' 年 ' + month + ' 月）</h2>' +
    '<div class="metric-switch" role="group" aria-label="月曆月份切換">' +
    '<button type="button" class="seg" data-month-offset="0" aria-pressed="' + (offset === 0) + '">本月</button>' +
    '<button type="button" class="seg" data-month-offset="1" aria-pressed="' + (offset === 1) + '">下個月</button></div>' +
    '<p class="hint" style="font-size:.95rem;color:var(--text)">全月應開診次：上午 <b>' + totals.morning +
    '</b> · 下午 <b>' + totals.afternoon + '</b> · 夜診 <b>' + totals.evening +
    '</b>。每格為當日上／下／夜應開診數，點日期看醫師名單。</p>' +
    '<div class="cal-grid" role="group" aria-label="' + year + ' 年 ' + month + ' 月每天各時段應開診數">' +
    ['一', '二', '三', '四', '五', '六', '日'].map(function (w) {
      return '<div class="cal-head">週' + w + '</div>';
    }).join('') + blanks + cells + '</div>' + detail +
    '<p class="hint">依目前週班表（每週更新）與已公布停診公告（每天更新）推算，會自動修正；' +
    '臨時停診、國定假日門診調整以醫院公告為準。班表更新 ' + esc(fmtTime(s.timetable_fetched_at)) +
    ' · 停診公告更新 ' + esc(fmtTime(s.closures_fetched_at)) + '。</p></section>';
}
function renderCoverage(view) {
  var wrap = $('coverageWrap');
  var cov = coverageOf(view);
  if (!cov) { wrap.innerHTML = ''; return; }
  var full = cov.shown >= cov.total;
  function chip(e, cls, label) {
    return '<span class="cov-chip ' + cls + '">' + esc(e.department || '') + ' ' + esc(e.doctor || '') +
      (e.self_booked ? '（自約診）' : '') + '<span class="cov-chip-label">' + label + '</span></span>';
  }
  var html = '<section class="card coverage" aria-label="應開診對照表">' +
    '<h2>應開診對照表</h2>' +
    '<p class="coverage-line">顯示中 <b>' + cov.shown + '</b>／應開 <b>' + cov.total + '</b> 診' +
    (cov.shownStalled ? '，其中 <b>' + cov.shownStalled + '</b> 診疑似已看完' : '') +
    (full ? ' <span class="badge green">涵蓋完整</span>' : ' <span class="badge yellow">尚有未顯示</span>') +
    (cov.closed.length ? ' · 停診 ' + cov.closed.length + ' 診' : '') + '</p>';
  if (cov.missingStalled && cov.missingStalled.length) {
    html += '<div class="cov-group"><span class="cov-group-label">已消失且消失前超過30分鐘未推進</span>' +
      cov.missingStalled.map(function (e) { return chip(e, 'stalled', '疑似已看完'); }).join('') + '</div>';
  }
  if (cov.missing.length) {
    html += '<div class="cov-group"><span class="cov-group-label">未顯示（疑似已看完／尚未開始）</span>' +
      cov.missing.map(function (e) { return chip(e, 'missing', '未顯示'); }).join('') + '</div>';
  }
  if (cov.closed.length) {
    html += '<div class="cov-group"><span class="cov-group-label">停診公告</span>' +
      cov.closed.map(function (e) { return chip(e, 'closed', '停診'); }).join('') + '</div>';
  }
  if (cov.extra.length) {
    html += '<div class="cov-group"><span class="cov-group-label">班表外顯示中（臨時加診等）</span>' +
      cov.extra.map(function (r) {
        return chip({ department: r.department, doctor: r.doctor }, 'extra', '顯示中');
      }).join('') + '</div>';
  }
  var s = cov.schedule;
  html += '<p class="hint">班表更新 ' + esc(fmtTime(s.timetable_fetched_at)) +
    ' · 停診公告更新 ' + esc(fmtTime(s.closures_fetched_at)) +
    '；應開 = 官網班表扣停診公告，實際開診以現場為準。</p></section>';
  wrap.innerHTML = html;
}

function renderKpis(view) {
  var recs = view.records;
  var stalls = stallMapOf(view);
  var shown = recs.filter(function (r) { return !isStopped(r); });
  var stalledRecs = shown.filter(function (r) { return stalls[favKey(r.department, r.doctor)]; });
  var active = shown.filter(function (r) { return !stalls[favKey(r.department, r.doctor)]; });
  var stopped = recs.length - shown.length;
  var waitingSum = active.reduce(function (s, r) { return s + (num(r.waiting) || 0); }, 0);
  var stalledWaiting = stalledRecs.reduce(function (s, r) { return s + (num(r.waiting) || 0); }, 0);
  var estSum = shown.reduce(function (s, r) { var e = estTotal(r); return s + (e || 0); }, 0);
  var busiest = active.slice().sort(function (a, b) { return (num(b.waiting) || -1) - (num(a.waiting) || -1); })[0];
  var fresh = view.isLive ? currentFreshness() : { state: 'live' };
  var ended = fresh.state === 'ended';
  var scope = ended ? '時段已結束 · 最後快照 ' + fmtTime(fresh.generatedAt)
    : fresh.state === 'stale' ? '資料逾時未更新 · 最後資料 ' + fmtTime(fresh.generatedAt)
    : view.isLive ? '目前時段' : ('最近彙總 ' + (view.date || ''));
  $('kpiGrid').innerHTML =
    kpi(ended ? '看診中診數（時段已結束）' : '看診中診數', active.length,
        scope + (stalledRecs.length ? ' · 疑似已看完 ' + stalledRecs.length + ' 診另計' : '') +
        (stopped ? ' · 已停診 ' + stopped + ' 診另計' : ''), '') +
    kpi(ended ? '未看診總人數（已結束）' : view.isLive ? '未看診總人數（看診中）' : '全部未看診總人數', waitingSum,
        view.isLive
          ? (ended ? '時段已結束，最後快照殘留 ' + stalledWaiting + ' 人未計入'
                   : '看診中診間加總' + (stalledWaiting ? ' · 疑似已看完殘留 ' + stalledWaiting + ' 人未計入' : ''))
          : '該次彙總末次未看診加總',
        waitingSum >= 100 ? 'hot' : '') +
    kpi(ended ? '最後快照估計量總和' : '顯示中診間估計量總和', estSum,
        (ended ? '最後快照' : '目前顯示') + '診間的目前號＋未看診加總（估計）' +
        (function () { var c = coverageOf(view); return c ? ' · 涵蓋 ' + c.shown + '／' + c.total + ' 診' : ''; })(),
        'accent') +
    (function () {
      var cal = calibratedEstimate(estSum, view.session, view.date);
      if (!cal) return kpi('預估處方', '—', '尚無資料可校準', 'calibrated');
      var label = ended ? '最後快照預估處方'
        : !view.isLive ? '最近彙總預估處方'
        : fresh.state === 'stale' ? '預估處方（資料逾時）'
        : '預估處方';
      var sub = '估計量 ' + estSum + ' × ' + cal.factor.toFixed(2) +
        '（' + SESSIONS[view.session] + '係數' + (cal.factorEstimated ? '，推估' : '') + '）· ' +
        CALIBRATION.sourceLabel;
      if (cal.baseline !== null) {
        sub += '；' + cal.weekdayLabel + cal.shiftLabel + '實際平均約 ' + cal.baseline +
          ' 張，約基準 ' + cal.pctOfBaseline + '%（' + cal.mood + '）';
      }
      if (view.isLive && !ended) sub += '；時段進行中估計量仍會上升，涵蓋不完整時偏低';
      if (state.sampleMode) sub += '；範例資料';
      return kpi(label, '約 ' + cal.estimated + ' 張', sub,
                 'calibrated' + (cal.pctOfBaseline !== null && cal.pctOfBaseline >= 110 ? ' hot' : ''));
    })() +
    kpi('最塞診間', busiest ? esc(busiest.doctor || '—') : '—',
        busiest ? esc(busiest.department || '') + ' · 未看診 ' + fmtNum(busiest.waiting) + ' 人'
                : ended ? '時段已結束' : '目前無資料',
        busiest && (num(busiest.waiting) || 0) >= 15 ? 'hot' : '');
  function kpi(label, value, sub, cls) {
    return '<div class="kpi ' + cls + '"><div class="kpi-label">' + esc(label) + '</div>' +
      '<div class="kpi-value">' + value + '</div><div class="kpi-sub">' + sub + '</div></div>';
  }
}

function renderSessionSwitch(view) {
  var liveSession = state.latest ? state.latest.session : null;
  document.querySelectorAll('.seg[data-session]').forEach(function (btn) {
    var s = btn.getAttribute('data-session');
    var selected = s === view.session;
    btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    var fresh = currentFreshness();
    var dot = '';
    if (s === liveSession) {
      dot = fresh.state === 'ended' ? '<span class="live-dot">● 已結束</span>'
        : fresh.state === 'stale' ? '<span class="live-dot">● 資料逾時</span>'
        : '<span class="live-dot">● 即時</span>';
    }
    btn.innerHTML = esc(SESSIONS[s]) + dot;
  });
  var note = $('sessionNote');
  if (view.isLive) {
    var banner = freshnessBanner(currentFreshness());
    note.textContent = state.sampleMode ? '範例模式：以下為合成示範數字。' : banner;
  } else if (view.records.length) {
    note.textContent = '⚠️ 「' + SESSIONS[view.session] + '」不是目前時段，沒有即時資料；以下顯示最近一次彙總（' + (view.date || '日期未知') + '）的末次數字，僅供參考。';
  } else {
    note.textContent = '⚠️ 「' + SESSIONS[view.session] + '」目前沒有即時資料，歷史彙總也還沒累積到這個時段。';
  }
}

function cardHtml(rec, isLive, stall) {
  var stopped = isStopped(rec);
  var heat = (!stopped && stall)
    ? { cls: 'gray', label: stall.label || '疑似已看完（30分鐘未推進）' }
    : heatOf(rec);
  var c = num(rec.current_number), w = num(rec.waiting), est = estTotal(rec);
  var pct = (est && c !== null && est > 0) ? Math.min(100, Math.round(c / est * 100)) : null;
  var isFav = favs.has(favKey(rec.department, rec.doctor));
  var statusTxt = stopped ? '已停診' : (rec.status ? String(rec.status) : '');
  var foot = '';
  if (rec._summary) {
    var s = rec._summary;
    foot = '彙總：最高目前號 ' + fmtNum(s.max_current) + ' · 最高未看診 ' + fmtNum(s.max_waiting) +
      ' · 估計總量高峰 ' + fmtNum(s.peak_estimated_total) +
      (num(s.speed_per_hour) !== null ? ' · 推進約 ' + fmtNum(s.speed_per_hour, 1) + ' 號/小時' : '');
  } else if (rec.source_time || rec.captured_at) {
    foot = '來源時間 ' + fmtClock(rec.source_time || rec.captured_at);
  }
  if (!stopped && stall && stall.sessionEnded) {
    foot = (foot ? foot + ' · ' : '') + (stall.note || '時段已結束推估');
  } else if (!stopped && stall) {
    foot = (foot ? foot + ' · ' : '') +
      (stall.advanceKnown ? '最後推進 ' : '至少自 ') + fmtClock(new Date(stall.lastAdvanceMs).toISOString()) +
      (stall.advanceKnown ? '' : ' 起') + '未推進（約 ' + stall.minutes + ' 分鐘）';
  }
  return '<button type="button" class="clinic heat-' + heat.cls + '" data-dept="' + esc(rec.department || '') +
    '" data-doctor="' + esc(rec.doctor || '') + '" aria-label="查看 ' + esc(rec.department || '') + ' ' +
    esc(rec.doctor || '') + ' 醫師詳情，目前狀態 ' + esc(heat.label) + '">' +
    '<span class="clinic-head"><span><span class="dept">' + esc(rec.department || '科別未知') + '</span><br>' +
    '<span class="doctor">' + esc(rec.doctor || '醫師未知') + '</span></span>' +
    '<span class="star" role="button" tabindex="0" data-star="1" aria-pressed="' + (isFav ? 'true' : 'false') +
    '" aria-label="' + (isFav ? '取消自選 ' : '加入自選 ') + esc(rec.doctor || '') + '">' + (isFav ? '★' : '☆') + '</span></span>' +
    '<span class="badge ' + heat.cls + '">' + esc(heat.label) + (statusTxt && !stopped && !stall ? ' · ' + esc(statusTxt) : '') + '</span>' +
    (stopped
      ? '<div class="numbers"><div><div class="num-label">目前看診號</div><div class="current-num">—</div></div>' +
        '<div class="est-total">本診已停診</div></div>'
      : '<div class="numbers">' +
        '<div><div class="num-label">目前看診號</div><div class="current-num">' + (c === null ? '—' : c) + '</div></div>' +
        '<div><div class="num-label">未看診</div><div class="waiting-num ' + heat.cls + '">' + (w === null ? '—' : w) + ' 人</div></div>' +
        '<div><div class="num-label">估計總量指標</div><div class="est-total"><b>' + (est === null ? '—' : est) + '</b>（估計）</div></div>' +
        '</div>' +
        (pct !== null
          ? '<div class="progress" role="img" aria-label="估計進度約 ' + pct + '%"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
            '<div class="progress-caption"><span>估計進度 ' + pct + '%</span><span>目前號 ÷ 估計總量</span></div>'
          : '')) +
    (foot ? '<div class="card-foot">' + esc(foot) + (isLive ? '' : ' · 非即時') + '</div>' : '') +
    '</button>';
}

function renderCards(view) {
  var wrap = $('cardsWrap');
  if (!state.latest && !view.records.length) {
    wrap.innerHTML = '<div class="empty"><span class="big" aria-hidden="true">🏥</span>' +
      '<h2>目前還沒有看診資料</h2><p>資料檔尚未產生或讀取失敗。排程抓取完成後，這裡會自動顯示各診間進度；' +
      '也可以先打開下方「範例資料模式」看介面長相（合成數字）。</p></div>';
    return;
  }
  var filtered = applyFilters(view.records, view);
  if (!view.records.length) {
    wrap.innerHTML = '<div class="empty"><span class="big" aria-hidden="true">🕐</span>' +
      '<h2>這個時段目前沒有資料</h2><p>' + (view.isLive
        ? '來源頁面目前沒有列出任何診間（可能尚未開診，或醫師已結束逾一小時而消失）。'
        : '歷史彙總尚未累積到這個時段，累積幾天後就會出現。') + '</p></div>';
    return;
  }
  if (!filtered.length) {
    wrap.innerHTML = '<div class="empty"><span class="big" aria-hidden="true">🔍</span>' +
      '<h2>找不到符合的診間</h2><p>' + (state.onlyFav ? '自選清單裡沒有符合的醫師，先點卡片右上角星號加入自選。' : '換個關鍵字試試，或清除搜尋。') + '</p></div>';
    return;
  }
  var stalls = stallMapOf(view);
  wrap.innerHTML = '<div class="cards-grid">' + filtered.map(function (r) {
    return cardHtml(r, view.isLive, stalls[favKey(r.department, r.doctor)]);
  }).join('') + '</div>';
}

/* ---------------- 醫師詳情 ---------------- */
function doctorStats(department, doctor) {
  var list = state.analytics && Array.isArray(state.analytics.doctor_stats) ? state.analytics.doctor_stats : [];
  var hit = list.filter(function (d) { return d && d.doctor === doctor && (!department || d.department === department); })[0]
    || list.filter(function (d) { return d && d.doctor === doctor; })[0];
  if (hit) return hit;
  // 沒有 doctor_stats 時用 daily_sessions 現算
  var rows = (state.analytics && Array.isArray(state.analytics.daily_sessions) ? state.analytics.daily_sessions : [])
    .filter(function (r) { return r && r.doctor === doctor; });
  if (!rows.length) return null;
  var peaks = rows.map(function (r) { return num(r.peak_estimated_total); }).filter(function (v) { return v !== null; }).sort(function (a, b) { return a - b; });
  var speeds = rows.map(function (r) { return num(r.speed_per_hour); }).filter(function (v) { return v !== null; });
  var waits = rows.map(function (r) { return num(r.max_waiting); }).filter(function (v) { return v !== null; });
  function avg(a) { return a.length ? a.reduce(function (s, v) { return s + v; }, 0) / a.length : null; }
  return {
    doctor: doctor, department: department, session_count: rows.length,
    avg_peak_estimated_total: avg(peaks),
    median_peak_estimated_total: peaks.length ? peaks[Math.floor(peaks.length / 2)] : null,
    max_peak_estimated_total: peaks.length ? peaks[peaks.length - 1] : null,
    avg_max_waiting: avg(waits), avg_speed_per_hour: avg(speeds)
  };
}

function lineChartSvg(points, seriesDefs, opts) {
  // points: [{x:Date, values:[...]}]; seriesDefs:[{label,color}]
  var W = 680, H = 260, padL = 44, padR = 14, padT = 14, padB = 34;
  var allVals = [];
  points.forEach(function (p) { p.values.forEach(function (v) { if (v !== null) allVals.push(v); }); });
  if (!allVals.length) return '';
  var maxV = Math.max.apply(null, allVals.concat([10]));
  var minT = points[0].x.getTime(), maxT = points[points.length - 1].x.getTime();
  if (maxT === minT) maxT = minT + 60000;
  function X(t) { return padL + (t - minT) / (maxT - minT) * (W - padL - padR); }
  function Y(v) { return H - padB - (v / maxV) * (H - padT - padB); }
  var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(opts.aria || '曲線圖') + '">';
  for (var i = 0; i <= 4; i++) {
    var gv = maxV * i / 4, gy = Y(gv);
    svg += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy + '" stroke="#d7e5f2" stroke-width="1"/>' +
      '<text x="' + (padL - 6) + '" y="' + (gy + 4) + '" fill="#5a718c" font-size="11" text-anchor="end">' + Math.round(gv) + '</text>';
  }
  [0, 0.5, 1].forEach(function (f) {
    var t = new Date(minT + (maxT - minT) * f);
    svg += '<text x="' + X(t.getTime()) + '" y="' + (H - 10) + '" fill="#5a718c" font-size="11" text-anchor="middle">' +
      esc(t.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })) + '</text>';
  });
  seriesDefs.forEach(function (def, si) {
    var pts = points.filter(function (p) { return p.values[si] !== null; });
    if (pts.length > 1) {
      svg += '<polyline fill="none" stroke="' + def.color + '" stroke-width="2.5" points="' +
        pts.map(function (p) { return X(p.x.getTime()).toFixed(1) + ',' + Y(p.values[si]).toFixed(1); }).join(' ') + '"/>';
    }
    pts.forEach(function (p) {
      svg += '<circle cx="' + X(p.x.getTime()).toFixed(1) + '" cy="' + Y(p.values[si]).toFixed(1) + '" r="3" fill="' + def.color + '"><title>' +
        esc(fmtClock(p.x.toISOString())) + ' ' + esc(def.label) + ' ' + p.values[si] + '</title></circle>';
    });
  });
  return svg + '</svg>';
}

function openDoctor(department, doctor) {
  var body = $('doctorModalBody');
  var live = liveRecords().filter(function (r) { return r.doctor === doctor && (!department || r.department === department); })[0];
  var stats = doctorStats(department, doctor);
  var series = ((state.latest && Array.isArray(state.latest.today_series) && state.latest.today_series.length) ? state.latest.today_series : (state.analytics && Array.isArray(state.analytics.today_series) ? state.analytics.today_series : []))
    .filter(function (p) { return p && p.doctor === doctor && (!department || !p.department || p.department === department); })
    .map(function (p) {
      var d = new Date(p.captured_at);
      return isNaN(d.getTime()) ? null : { x: d, values: [num(p.current_number), num(p.waiting)] };
    })
    .filter(Boolean)
    .sort(function (a, b) { return a.x - b.x; });

  var html = '<h2 id="doctorModalTitle">' + esc(doctor || '醫師') + '</h2>' +
    '<p class="hint">' + esc(department || '') +
    (live ? ' · 目前號 <b>' + fmtNum(live.current_number) + '</b> · 未看診 <b>' + fmtNum(live.waiting) +
      ' 人</b> · 估計總量指標 <b>' + fmtNum(estTotal(live)) + '</b>（估計）' : ' · 目前時段不在看診名單中') + '</p>';

  html += '<h3 style="margin-top:16px">今日進度曲線</h3>';
  if (series.length >= 2) {
    html += '<div class="chart-wrap">' + lineChartSvg(series,
      [{ label: '目前號', color: '#0a51a1' }, { label: '未看診', color: '#d64545' }],
      { aria: doctor + ' 今日目前號與未看診曲線' }) + '</div>' +
      '<div class="legend"><span><span class="sw" style="background:#0a51a1"></span>目前號</span>' +
      '<span><span class="sw" style="background:#d64545"></span>未看診人數</span></div>';
  } else {
    html += '<p class="hint">今日曲線資料累積中（需要抓取端提供 today_series 且至少兩個時間點，目前 ' + series.length + ' 點）。累積一陣子後這裡會畫出目前號與未看診的雙線走勢。</p>';
  }

  html += '<h3 style="margin-top:18px">歷史彙總（估計總量指標）</h3>';
  if (stats) {
    html += '<div class="stat-grid">' +
      stat('平均估計總量', fmtNum(stats.avg_peak_estimated_total, 1)) +
      stat('中位數估計總量', fmtNum(stats.median_peak_estimated_total, 1)) +
      stat('最多估計總量', fmtNum(stats.max_peak_estimated_total)) +
      stat('歷史診次數', fmtNum(stats.session_count)) +
      stat('平均最高未看診', fmtNum(stats.avg_max_waiting, 1) + ' 人') +
      stat('平均推進速度', fmtNum(stats.avg_speed_per_hour, 1) + ' 號/小時') +
      '</div><p class="hint">估計總量 = 目前號 + 未看診的高峰值，屬預估指標（跳號、未報到、加掛未知）。</p>';
  } else {
    html += '<p class="hint">尚無這位醫師的歷史彙總，資料累積幾天後會出現平均／中位數／最多估計總量與推進速度。</p>';
  }

  var recent = (state.analytics && Array.isArray(state.analytics.daily_sessions) ? state.analytics.daily_sessions : [])
    .filter(function (r) { return r && r.doctor === doctor; })
    .sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); })
    .slice(0, 8);
  if (recent.length) {
    html += '<h3 style="margin-top:18px">最近診次</h3><div class="chart-wrap"><table class="mini"><thead><tr>' +
      '<th>日期</th><th>時段</th><th>估計總量高峰</th><th>最高未看診</th><th>速度（號/時）</th><th>估計結束</th></tr></thead><tbody>' +
      recent.map(function (r) {
        return '<tr><td>' + esc(r.date || '') + '</td><td>' + esc(SESSIONS[r.session] || r.session || '') + '</td><td>' +
          fmtNum(r.peak_estimated_total) + '</td><td>' + fmtNum(r.max_waiting) + '</td><td>' +
          fmtNum(r.speed_per_hour, 1) + '</td><td>' + esc(r.estimated_end_time ? fmtClock(r.estimated_end_time) : '—') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }
  body.innerHTML = html;
  showModal('doctorModal');
  function stat(label, value) {
    return '<div class="stat"><div class="s-label">' + esc(label) + '</div><div class="s-value">' + esc(value) + '</div></div>';
  }
}

/* ---------------- 排班分析 ---------------- */
function heatColor(v, max) {
  if (v === null || !max) return 'background:#f2f7fc;color:#7d97b5';
  var f = Math.max(0, Math.min(1, v / max));
  // 淺藍 -> 品牌藍（人越多越深），深底用白字、淺底用深藍字
  return 'background:rgba(10,81,161,' + (0.08 + 0.85 * f).toFixed(2) + ');color:' + (f > 0.45 ? '#fff' : '#073a75');
}

function renderAnalytics() {
  var wrap = $('analyticsWrap');
  var A = state.analytics;
  if (!A) {
    wrap.innerHTML = '<div class="empty"><span class="big" aria-hidden="true">📊</span>' +
      '<h2>分析資料累積中</h2><p>data/analytics.json 尚不存在或讀取失敗。排程開始抓取並累積歷史後，' +
      '這裡會出現醫師人數排行、星期×時段熱力圖、每15分鐘走勢與未來七天預估。' +
      '也可以打開下方「範例資料模式」先看分析頁長相（合成數字）。</p></div>';
    return;
  }
  var range = A.data_range || {};
  var html = '<div class="analytics-stack">';

  // 資料範圍
  html += '<section class="card span2"><h2>資料範圍</h2><p class="hint" style="font-size:.95rem;color:var(--text)">' +
    (range.from || range.to
      ? esc(range.from || '—') + ' ～ ' + esc(range.to || '—') + '，共 <b>' + fmtNum(range.days) + '</b> 天'
      : '尚無歷史範圍資訊') +
    (A.generated_at ? ' · 分析產生於 ' + esc(fmtTime(A.generated_at)) : '') +
    '</p><p class="hint">目標保留約一年紀錄，用於排班人力分析；天數越少，排行與預估越只能當參考。</p></section>';

  // 醫師人數排行
  var stats = (Array.isArray(A.doctor_stats) ? A.doctor_stats : []).slice();
  var metricKey = state.rankMetric === 'median' ? 'median_peak_estimated_total' : 'avg_peak_estimated_total';
  stats = stats.filter(function (d) { return d && num(d[metricKey]) !== null; })
    .sort(function (a, b) { return b[metricKey] - a[metricKey]; }).slice(0, 20);
  var maxRank = stats.length ? stats[0][metricKey] : 0;
  html += '<section class="card"><h2>醫師人數排行（估計總量指標）</h2>' +
    '<div class="metric-switch" role="group" aria-label="排行指標切換">' +
    '<button type="button" class="seg" data-rank="avg" aria-pressed="' + (state.rankMetric === 'avg') + '">依平均</button>' +
    '<button type="button" class="seg" data-rank="median" aria-pressed="' + (state.rankMetric === 'median') + '">依中位數</button></div>' +
    (stats.length
      ? stats.map(function (d, i) {
          return '<div class="rank-row"><div class="rank-name">' + (i + 1) + '. ' + esc(d.doctor || '') +
            '<small>' + esc(d.department || '') + ' · ' + fmtNum(d.session_count) + ' 診次 · 平均速度 ' +
            fmtNum(d.avg_speed_per_hour, 1) + ' 號/時</small></div>' +
            '<div class="rank-bar" role="img" aria-label="' + esc(d.doctor || '') + ' ' +
            (state.rankMetric === 'median' ? '中位數' : '平均') + '估計總量 ' + fmtNum(d[metricKey], 1) + '">' +
            '<div class="rank-fill" style="width:' + (maxRank ? Math.round(d[metricKey] / maxRank * 100) : 0) + '%"></div></div>' +
            '<div class="rank-val">' + fmtNum(d[metricKey], 1) + '</div></div>';
        }).join('')
      : '<p class="hint">尚無醫師彙總，資料累積中。</p>') +
    '<p class="hint">估計總量高峰的' + (state.rankMetric === 'median' ? '中位數' : '平均') +
    '，屬預估指標；排班時建議同時看診次數，診次太少的醫師數字不穩定。</p></section>';

  // 星期 × 時段熱力圖
  var heat = Array.isArray(A.weekday_session_heatmap) ? A.weekday_session_heatmap : [];
  var heatMap = {};
  var heatMax = 0;
  heat.forEach(function (h) {
    if (!h) return;
    heatMap[h.weekday + '|' + h.session] = h;
    if (num(h.avg_peak_total) !== null) heatMax = Math.max(heatMax, h.avg_peak_total);
  });
  html += '<section class="card"><h2>星期 × 時段熱力圖</h2><div class="heatmap"><table aria-label="星期與時段平均估計總量熱力圖">' +
    '<thead><tr><th scope="col">星期</th><th scope="col">上午</th><th scope="col">下午</th><th scope="col">夜診</th></tr></thead><tbody>' +
    [1, 2, 3, 4, 5, 6, 7].map(function (wd) {
      return '<tr><th scope="row">' + esc(WEEKDAYS[wd].replace('星期', '週')) + '</th>' +
        ['morning', 'afternoon', 'evening'].map(function (s) {
          var h = heatMap[wd + '|' + s];
          var v = h ? num(h.avg_peak_total) : null;
          if (v === null) return '<td class="no-data">無資料</td>';
          return '<td style="' + heatColor(v, heatMax) + '" title="' + esc(WEEKDAYS[wd] + SESSIONS[s]) +
            ' 平均估計總量 ' + fmtNum(v, 1) + '，中位數 ' + fmtNum(h.median_peak_total, 1) +
            '，樣本 ' + fmtNum(h.sample_days) + ' 天">' + fmtNum(v, 0) +
            '<small>' + fmtNum(h.sample_days) + ' 天樣本</small></td>';
        }).join('') + '</tr>';
    }).join('') + '</tbody></table></div>' +
    '<p class="hint">格內數字為該星期、該時段所有診間估計總量高峰的平均加總（預估指標）；顏色越紅越忙。樣本天數少時僅供參考。</p></section>';

  // 每15分鐘圖（新格式 quarter_hourly；舊 analytics 只有 hourly 時 fallback 顯示並標明）
  var quarter = (Array.isArray(A.quarter_hourly) ? A.quarter_hourly : [])
    .filter(function (h) { return h && num(h.hour) !== null && num(h.minute) !== null; })
    .sort(function (a, b) { return (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute); });
  var hourly = (Array.isArray(A.hourly) ? A.hourly : [])
    .filter(function (h) { return h && num(h.hour) !== null; })
    .sort(function (a, b) { return a.hour - b.hour; });
  html += '<section class="card span2"><h2>每15分鐘未看診與推進速度</h2>' +
    (quarter.length
      ? quarterChartSvg(quarter, false) +
        '<div class="legend"><span><span class="sw" style="background:#d64545"></span>平均未看診總人數（柱）</span>' +
        '<span><span class="sw" style="background:#0a51a1"></span>每位醫師平均推進速度 號/15分鐘（線）</span></div>' +
        '<p class="hint">每格 15 分鐘（09:00、09:15、09:30、09:45…），橫軸只標整點，滑過或點按柱子可看該格數字。</p>'
      : hourly.length
        ? '<p class="hint">目前分析檔還是舊的每小時彙總格式，下次排程重建分析後會自動改為每15分鐘一格；先以舊格式顯示：</p>' +
          quarterChartSvg(hourly, true) +
          '<div class="legend"><span><span class="sw" style="background:#d64545"></span>平均未看診總人數（柱）</span>' +
          '<span><span class="sw" style="background:#0a51a1"></span>每位醫師平均推進速度 號/小時（線，舊格式）</span></div>'
        : '<p class="hint">尚無每15分鐘彙總，資料累積中。</p>') +
    '<p class="hint">用來看一天裡哪幾個時段最塞、推進最快，協助安排發藥人力尖峰。</p></section>';

  // 未來七天預估
  var fc = Array.isArray(A.forecast_next_7_days) ? A.forecast_next_7_days : [];
  html += '<section class="card span2"><h2>未來七天預估（依同星期、同時段歷史）</h2>' +
    (fc.length
      ? '<div class="forecast-grid">' + fc.map(function (f) {
          if (!f) return '';
          var insufficient = f.insufficient === true || (num(f.sample_days) !== null && f.sample_days < 3);
          return '<div class="forecast-item' + (insufficient ? ' insufficient' : '') + '">' +
            '<div class="f-date">' + esc(f.date || '') + ' ' + esc((WEEKDAYS[f.weekday] || '').replace('星期', '週')) + '</div>' +
            '<div class="f-session">' + esc(SESSIONS[f.session] || f.session || '') + '</div>' +
            (insufficient
              ? '<div class="f-value">資料累積中</div><div class="hint">樣本 ' + fmtNum(f.sample_days) + ' 天，不足 3 天不給預估數字</div>'
              : '<div class="f-value">' + fmtNum(f.estimated_peak_total, 0) + '</div>' +
                '<div class="hint">預估估計總量（樣本 ' + fmtNum(f.sample_days) + ' 天）</div>') +
            '</div>';
        }).join('') + '</div>'
      : '<p class="hint">尚無預估資料，歷史累積後會依同星期、同時段推估。</p>') +
    '<p class="hint">預估只是歷史平均的延伸，遇到連假、醫師請假或加診都會失準，請搭配班表判斷。</p></section>';

  // analytics 自帶 limitations
  var lims = Array.isArray(A.limitations) ? A.limitations.filter(Boolean) : [];
  if (lims.length) {
    html += '<section class="card span2"><h2>分析資料附註</h2><ul style="margin:0;padding-left:1.25em;color:var(--muted)">' +
      lims.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('') + '</ul></section>';
  }

  html += '</div>';
  wrap.innerHTML = html;
  wrap.querySelectorAll('[data-rank]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.rankMetric = btn.getAttribute('data-rank');
      renderAnalytics();
    });
  });
}

function quarterChartSvg(rows, legacyHourly) {
  var W = 860, H = 280, padL = 46, padR = 46, padT = 16, padB = 36;
  function speedOf(h) { return num(legacyHourly ? h.avg_speed_per_hour : h.avg_speed_per_15min); }
  function labelOf(h) {
    return legacyHourly ? h.hour + '時' : (h.label || (pad2(h.hour) + ':' + pad2(h.minute)));
  }
  var maxWait = Math.max.apply(null, rows.map(function (h) { return num(h.avg_waiting_total) || 0; }).concat([10]));
  var maxSpeed = Math.max.apply(null, rows.map(function (h) { return speedOf(h) || 0; }).concat([legacyHourly ? 10 : 3]));
  var plotW = W - padL - padR, plotH = H - padT - padB;
  var step = plotW / Math.max(rows.length, 1);
  var barW = Math.max(3, Math.min(38, step * 0.62));
  function Yw(v) { return padT + plotH - (v / maxWait) * plotH; }
  function Ys(v) { return padT + plotH - (v / maxSpeed) * plotH; }
  var svg = '<div class="chart-wrap"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' +
    (legacyHourly ? '每小時' : '每15分鐘') + '平均未看診總人數與每位醫師平均推進速度圖">';
  for (var i = 0; i <= 4; i++) {
    var gy = padT + plotH * i / 4;
    svg += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy + '" stroke="#d7e5f2"/>' +
      '<text x="' + (padL - 6) + '" y="' + (gy + 4) + '" fill="#d64545" font-size="11" text-anchor="end">' + Math.round(maxWait * (1 - i / 4)) + '</text>' +
      '<text x="' + (W - padR + 6) + '" y="' + (gy + 4) + '" fill="#0a51a1" font-size="11">' +
      (legacyHourly ? Math.round(maxSpeed * (1 - i / 4)) : (maxSpeed * (1 - i / 4)).toFixed(1)) + '</text>';
  }
  var speedPts = [];
  rows.forEach(function (h, idx) {
    var cx = padL + step * idx + step / 2;
    var w = num(h.avg_waiting_total) || 0;
    var sp = speedOf(h);
    svg += '<rect x="' + (cx - barW / 2) + '" y="' + Yw(w) + '" width="' + barW + '" height="' + (padT + plotH - Yw(w)) +
      '" rx="3" fill="rgba(214,69,69,.72)"><title>' + esc(labelOf(h)) + ' 平均未看診 ' + fmtNum(w, 1) +
      ' 人' + (sp !== null ? '，推進速度 ' + fmtNum(sp, 1) + (legacyHourly ? ' 號/小時' : ' 號/15分鐘') : '') +
      '（樣本 ' + fmtNum(h.sample_count) + '）</title></rect>';
    // 15分鐘格太多，橫軸只標整點（舊格式每格都標）
    if (legacyHourly || h.minute === 0) {
      svg += '<text x="' + cx + '" y="' + (H - 12) + '" fill="#5a718c" font-size="11" text-anchor="middle">' +
        esc(legacyHourly ? labelOf(h) : pad2(h.hour) + ':00') + '</text>';
    }
    if (sp !== null) speedPts.push(cx.toFixed(1) + ',' + Ys(sp).toFixed(1));
  });
  if (speedPts.length > 1) {
    svg += '<polyline fill="none" stroke="#0a51a1" stroke-width="2.5" points="' + speedPts.join(' ') + '"/>';
  }
  return svg + '</svg></div>';
}

/* ---------------- Modal 共用（關閉鈕 / 點背景 / Esc 都能關） ---------------- */
var lastFocus = null;
function showModal(id) {
  lastFocus = document.activeElement;
  $(id).hidden = false;
  var closeBtn = $(id).querySelector('.modal-close');
  if (closeBtn) closeBtn.focus();
}
function hideModal(id) {
  $(id).hidden = true;
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
function wireModal(id, closeIds, onClose) {
  var backdrop = $(id);
  backdrop.addEventListener('click', function (e) {
    if (e.target === backdrop) { hideModal(id); if (onClose) onClose(); }
  });
  closeIds.forEach(function (cid) {
    var el = $(cid);
    if (el) el.addEventListener('click', function () { hideModal(id); if (onClose) onClose(); });
  });
}

/* ---------------- 加入主畫面提示 ---------------- */
var deferredInstallPrompt = null;
if (typeof window !== 'undefined') window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  deferredInstallPrompt = e;
  $('installNativeBtn').hidden = false;
});
function dismissInstallHint() {
  try { localStorage.setItem('wg-clinic-install-dismissed', '1'); } catch (e) { /* 忽略 */ }
}
function maybeShowInstallHint() {
  var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  var dismissed = false;
  try { dismissed = localStorage.getItem('wg-clinic-install-dismissed') === '1'; } catch (e) { /* 忽略 */ }
  if (!standalone && !dismissed) showModal('installModal');
}

/* ---------------- 倒數與事件 ---------------- */
function renderCountdown() { $('countdown').textContent = String(state.countdown); }
if (typeof document !== 'undefined') setInterval(function () {
  if (document.hidden) return;
  state.countdown -= 1;
  if (state.countdown <= 0) { loadData(); }
  renderCountdown();
}, 1000);

function renderAll() {
  renderHeader();
  renderAlert();
  var view = currentView();
  renderSessionSwitch(view);
  renderKpis(view);
  renderCoverage(view);
  renderCards(view);
  renderAnalytics();
  renderMonthCalendar();
}

function init() {
  // 分頁
  document.querySelectorAll('.tab[data-tab]').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.tab[data-tab]').forEach(function (t) {
        var active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
        $('panel-' + t.getAttribute('data-tab')).hidden = !active;
      });
    });
  });
  // 時段
  document.querySelectorAll('.seg[data-session]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.sessionTab = btn.getAttribute('data-session');
      renderAll();
    });
  });
  $('searchInput').addEventListener('input', function (e) {
    state.search = e.target.value || '';
    renderCards(currentView());
  });
  $('sortSelect').addEventListener('change', function (e) {
    state.sort = e.target.value;
    renderCards(currentView());
  });
  $('favToggle').addEventListener('click', function () {
    state.onlyFav = !state.onlyFav;
    $('favToggle').setAttribute('aria-pressed', state.onlyFav ? 'true' : 'false');
    renderCards(currentView());
  });
  $('refreshBtn').addEventListener('click', function () { loadData(); });
  $('sampleToggle').addEventListener('change', function (e) {
    state.sampleMode = !!e.target.checked;
    state.latest = null; state.analytics = null; state.sessionTab = null;
    loadData();
  });

  // 卡片點擊（事件委派）：星號切換自選、其餘開詳情
  $('cardsWrap').addEventListener('click', function (e) {
    var star = e.target.closest('[data-star]');
    var card = e.target.closest('.clinic');
    if (!card) return;
    var dept = card.getAttribute('data-dept'), doctor = card.getAttribute('data-doctor');
    if (star) {
      e.stopPropagation();
      var key = favKey(dept, doctor);
      if (favs.has(key)) favs.delete(key); else favs.add(key);
      saveFavs();
      renderCards(currentView());
      return;
    }
    openDoctor(dept, doctor);
  });
  $('cardsWrap').addEventListener('keydown', function (e) {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.hasAttribute && e.target.hasAttribute('data-star')) {
      e.preventDefault();
      e.target.click();
    }
  });

  // 應開診月曆：月份切換與日期選取（事件委派，內容每次重繪）
  $('calendarWrap').addEventListener('click', function (e) {
    var monthBtn = e.target.closest('[data-month-offset]');
    if (monthBtn) {
      state.monthOffset = parseInt(monthBtn.getAttribute('data-month-offset'), 10) === 0 ? 0 : 1;
      state.selectedCalDate = null;
      renderMonthCalendar();
      return;
    }
    var dayBtn = e.target.closest('[data-cal-date]');
    if (dayBtn) {
      state.selectedCalDate = dayBtn.getAttribute('data-cal-date');
      renderMonthCalendar();
    }
  });

  wireModal('doctorModal', ['doctorModalClose']);
  wireModal('installModal', ['installClose', 'installOkBtn'], dismissInstallHint);
  $('installBtn').addEventListener('click', function () { showModal('installModal'); });
  $('installNativeBtn').addEventListener('click', function () {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    deferredInstallPrompt.userChoice.then(function () {
      deferredInstallPrompt = null;
      hideModal('installModal');
      dismissInstallHint();
    });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (!$('doctorModal').hidden) hideModal('doctorModal');
    if (!$('installModal').hidden) { hideModal('installModal'); dismissInstallHint(); }
  });

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch(function () { /* SW 失敗不影響使用 */ });
  }

  renderCountdown();
  loadData().then(function () { setTimeout(maybeShowInstallHint, 600); });
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', init);
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    stallInfo: stallInfo, STALL_MINUTES: STALL_MINUTES,
    freshnessOf: freshnessOf, sessionEndMark: sessionEndMark, freshnessBanner: freshnessBanner,
    expectedForDate: expectedForDate, monthCalendar: monthCalendar,
    calibratedEstimate: calibratedEstimate, CALIBRATION: CALIBRATION
  };
}
