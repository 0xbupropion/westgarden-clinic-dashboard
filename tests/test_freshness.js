'use strict';
/* 資料新鮮度／時段結束推估測試：node tests/test_freshness.js
   布布 2026-12-18 02:06：郭志豪（新陳代謝科夜診）凌晨看起來還在看，
   因 latest 停在前晚 20:56 被當即時顯示。 */
var assert = require('assert');
var app = require('../app.js');
var freshnessOf = app.freshnessOf, sessionEndMark = app.sessionEndMark;

function at(iso) { return new Date(iso).getTime(); }
var evening = { date: '2026-12-17', session: 'evening', generated_at: '2026-12-17T20:56:36+08:00' };
var kuo = { department: '新陳代謝科', doctor: '郭志豪', current_number: 44, waiting: 15 };
var derm = { department: '皮膚科', doctor: '某醫師', current_number: 80, waiting: 20 };

// 正常即時：20:56 資料、21:05 檢視，不標
var f = freshnessOf(evening, at('2026-12-17T21:05:00+08:00'), false);
assert.strictEqual(f.state, 'live', '正常即時不誤標');
assert.strictEqual(sessionEndMark(kuo, f), null);

// 夜診 22:30：非皮膚科標疑似已看完、皮膚科不標
f = freshnessOf({ date: '2026-12-17', session: 'evening', generated_at: '2026-12-17T22:15:00+08:00' },
                at('2026-12-17T22:30:00+08:00'), false);
assert.strictEqual(f.state, 'evening-late');
var m = sessionEndMark(kuo, f);
assert.ok(m && m.label.indexOf('夜診通常22點多結束') >= 0, '22:30 非皮膚科應標');
assert.strictEqual(sessionEndMark(derm, f), null, '22:30 皮膚科不標');

// 夜診 23:30：全標（含皮膚科），時段已結束
f = freshnessOf({ date: '2026-12-17', session: 'evening', generated_at: '2026-12-17T23:00:00+08:00' },
                at('2026-12-17T23:30:00+08:00'), false);
assert.strictEqual(f.state, 'ended');
assert.ok(sessionEndMark(kuo, f), '23:30 非皮膚科應標');
assert.ok(sessionEndMark(derm, f), '23:30 皮膚科應標');

// 隔天舊資料（布布案例）：12/18 02:06 看 12/17 20:56 夜診 → 已結束，郭志豪標疑似已看完
f = freshnessOf(evening, at('2026-12-18T02:06:00+08:00'), false);
assert.strictEqual(f.state, 'ended', '隔天舊資料標時段結束');
assert.ok(sessionEndMark(kuo, f), '郭志豪不再顯示看診中');
assert.ok(app.freshnessBanner(f).indexOf('時段已結束') >= 0);
assert.ok(app.freshnessBanner(f).indexOf('最後資料') >= 0);

// 時段內逾 30 分鐘未更新：警告資料逾時，不誤標醫師看完
f = freshnessOf(evening, at('2026-12-17T21:50:00+08:00'), false);
assert.strictEqual(f.state, 'stale', '時段內逾時未更新警告');
assert.strictEqual(sessionEndMark(kuo, f), null, '逾時不誤標看完');
assert.ok(app.freshnessBanner(f).indexOf('資料逾時未更新') >= 0);

// 上午 13:45（資料 12:45）→ 已結束；下午 18:45 → 已結束
f = freshnessOf({ date: '2026-12-18', session: 'morning', generated_at: '2026-12-18T12:45:00+08:00' },
                at('2026-12-18T13:45:00+08:00'), false);
assert.strictEqual(f.state, 'ended', '上午13:30後結束');
assert.ok(sessionEndMark(kuo, f));
f = freshnessOf({ date: '2026-12-18', session: 'afternoon', generated_at: '2026-12-18T17:45:00+08:00' },
                at('2026-12-18T18:45:00+08:00'), false);
assert.strictEqual(f.state, 'ended', '下午18:30後結束');

// 上午時段內逾時（10:00 資料、10:45 檢視）→ stale 不標
f = freshnessOf({ date: '2026-12-18', session: 'morning', generated_at: '2026-12-18T10:00:00+08:00' },
                at('2026-12-18T10:45:00+08:00'), false);
assert.strictEqual(f.state, 'stale');
assert.strictEqual(sessionEndMark(kuo, f), null);

// 範例模式不判斷；無資料不判斷；已停診不重複標
assert.strictEqual(freshnessOf(evening, at('2026-12-18T02:06:00+08:00'), true).state, 'live');
assert.strictEqual(freshnessOf(null, at('2026-12-18T02:06:00+08:00'), false).state, 'live');
f = freshnessOf(evening, at('2026-12-18T02:06:00+08:00'), false);
assert.strictEqual(sessionEndMark({ department: '新陳代謝科', doctor: '郭志豪', status: '已停診' }, f), null);

console.log('test_freshness.js: all passed');
