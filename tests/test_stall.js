'use strict';
/* 疑似已看完（30 分鐘未推進）判斷測試：node tests/test_stall.js */
var assert = require('assert');
var stallInfo = require('../app.js').stallInfo;

var MIN = 60000;
var T0 = new Date('2026-12-17T19:00:00+08:00').getTime();
function pts(list) { return list.map(function (x) { return { t: T0 + x[0] * MIN, current: x[1] }; }); }

// 推進中：最近才推進，不標
assert.strictEqual(stallInfo(pts([[0, 40], [15, 45], [30, 50]]), T0 + 45 * MIN, true), null, '推進中不標');
// 推進後停滯但未滿 30 分鐘，不標
assert.strictEqual(stallInfo(pts([[0, 40], [15, 50], [30, 50]]), T0 + 44 * MIN, true), null, '未滿30分不標');
// 剛好 30 分鐘，不標（需超過）
assert.strictEqual(stallInfo(pts([[0, 50], [15, 50]]), T0 + 30 * MIN, true), null, '剛好30分不標');
// 超過 30 分鐘同號，標；最後推進 = 同號首次觀測
var s1 = stallInfo(pts([[0, 40], [15, 50], [30, 50], [45, 50]]), T0 + 46 * MIN, true);
assert.ok(s1 && s1.stalled, '超過30分應標');
assert.strictEqual(s1.lastAdvanceMs, T0 + 15 * MIN);
assert.strictEqual(s1.advanceKnown, true);
// 一開始就同號（今晚鄭展燁型）：標，advanceKnown=false
var s2 = stallInfo(pts([[0, 36], [15, 36], [45, 36]]), T0 + 72 * MIN, true);
assert.ok(s2 && s2.stalled && s2.advanceKnown === false, '序列起點同號應標');
// 單點證據不足，不標（即使距今很久）
assert.strictEqual(stallInfo(pts([[0, 36]]), T0 + 120 * MIN, true), null, '單點不標');
assert.strictEqual(stallInfo([], T0 + 120 * MIN, true), null, '無資料不標');
// 缺科間隔：消失者只觀測同號 10 分鐘就消失，之後時間不灌水，不標
assert.strictEqual(stallInfo(pts([[0, 36], [10, 36]]), T0 + 90 * MIN, false), null, '消失前證據不足不標');
// 消失者消失前已觀測同號 >30 分鐘，標
var s3 = stallInfo(pts([[0, 36], [20, 36], [40, 36]]), T0 + 90 * MIN, false);
assert.ok(s3 && s3.stalled, '消失前同號>30分應標');
// 顯示中但缺科一陣子：同號觀測跨度 >30 分鐘（含缺口）仍標
var s4 = stallInfo(pts([[0, 36], [50, 36]]), T0 + 55 * MIN, true);
assert.ok(s4 && s4.stalled, '缺科間隔後同號應標');
// 目前號倒退/變化視為新推進，不標
assert.strictEqual(stallInfo(pts([[0, 50], [40, 50], [45, 51]]), T0 + 50 * MIN, true), null, '剛推進不標');

console.log('test_stall.js: all passed');
