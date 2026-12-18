'use strict';
/* 處方量校準預估測試：node tests/test_calibration.js
   依據 2026 年 1–10 月實際處方量：估計量高估實際約 1.5–1.9 倍。 */
var assert = require('assert');
var app = require('../app.js');
var cal = app.calibratedEstimate;

// 2026-12-17 週四夜診估計 501 ×0.55 = 276，週四晚班基準 270 → 約 102% 接近平常
var r = cal(501, 'evening', '2026-12-17');
assert.strictEqual(r.factor, 0.55);
assert.strictEqual(r.estimated, 276);
assert.strictEqual(r.baseline, 270);
assert.strictEqual(r.pctOfBaseline, 102);
assert.strictEqual(r.mood, '接近平常');
assert.strictEqual(r.weekdayLabel, '週四');
assert.strictEqual(r.shiftLabel, '晚班');
assert.strictEqual(r.factorEstimated, false);

// 2026-12-18 週五上午估計約 500 ×0.65 = 325，週五早班基準 386 → 84% 比平常閒（進行中仍會上升）
r = cal(500, 'morning', '2026-12-18');
assert.strictEqual(r.factor, 0.65);
assert.strictEqual(r.estimated, 325);
assert.strictEqual(r.baseline, 386);
assert.strictEqual(r.pctOfBaseline, 84);
assert.strictEqual(r.mood, '比平常閒');

// 下午係數 0.60 標推估；週四午班基準 406（全週下午最高）
r = cal(677, 'afternoon', '2026-12-17');
assert.strictEqual(r.factor, 0.60);
assert.strictEqual(r.factorEstimated, true);
assert.strictEqual(r.baseline, 406);

// 關鍵基準格：週一早 502、週二晚 330（2026-12-21 週一、2026-12-22 週二）
assert.strictEqual(cal(100, 'morning', '2026-12-21').baseline, 502);
assert.strictEqual(cal(100, 'evening', '2026-12-22').baseline, 330);
// 週六早 418、週日全天低量
assert.strictEqual(cal(100, 'morning', '2026-12-19').baseline, 418);
assert.strictEqual(cal(100, 'evening', '2026-12-20').baseline, 36);

// 爆量：預估達基準 110% 以上標比平常忙
r = cal(600, 'evening', '2026-12-17'); // 330 vs 270 = 122%
assert.strictEqual(r.mood, '比平常忙');

// 無日期仍可算預估，只是沒有基準對照；未知時段回 null
r = cal(501, 'evening', null);
assert.strictEqual(r.estimated, 276);
assert.strictEqual(r.baseline, null);
assert.strictEqual(cal(501, 'midnight', '2026-12-17'), null);
assert.strictEqual(cal(null, 'evening', '2026-12-17'), null);

console.log('test_calibration: all passed');
