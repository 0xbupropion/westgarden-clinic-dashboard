'use strict';
/* 應開診月曆推算測試：node tests/test_calendar.js
   週班表固定：應開 = 該日星期排班扣已知停診公告；週日無排班 = 0／休診。 */
var assert = require('assert');
var app = require('../app.js');
var expectedForDate = app.expectedForDate;
var monthCalendar = app.monthCalendar;

// 合成班表：週一上午甲乙、下午甲；週五夜診丙
var schedule = {
  entries: [
    { weekday: 1, session: 'morning', department: '家醫科', doctor: '甲', room: '12' },
    { weekday: 1, session: 'morning', department: '骨科', doctor: '乙', room: '09' },
    { weekday: 1, session: 'afternoon', department: '家醫科', doctor: '甲', room: '12' },
    { weekday: 5, session: 'evening', department: '家醫科', doctor: '丙', room: '12', self_booked: true }
  ],
  closures: [
    { date: '2027-01-04', session: 'morning', department: '骨科', doctor: '乙', room: '09診' },
    { date: '2027-01-04', session: 'afternoon', department: 'COVID-19', doctor: '流感疫苗門診', room: '49診' }
  ]
};

// 2027-01-04 週一：上午排班2扣乙停診=1，下午1（疫苗停診不在班表，不扣），夜診0
var jan4 = expectedForDate(schedule, '2027-01-04');
assert.strictEqual(jan4.weekday, 1);
assert.strictEqual(jan4.sessions.morning.expected.length, 1);
assert.strictEqual(jan4.sessions.morning.expected[0].doctor, '甲');
assert.strictEqual(jan4.sessions.morning.closed.length, 1);
assert.strictEqual(jan4.sessions.morning.closed[0].doctor, '乙');
assert.strictEqual(jan4.sessions.afternoon.expected.length, 1);
assert.strictEqual(jan4.sessions.afternoon.closedOther.length, 1);
assert.strictEqual(jan4.sessions.evening.expected.length, 0);

// 2027-01-03 週日：三時段皆0（休診）
var jan3 = expectedForDate(schedule, '2027-01-03');
assert.strictEqual(jan3.weekday, 7);
['morning', 'afternoon', 'evening'].forEach(function (s) {
  assert.strictEqual(jan3.sessions[s].expected.length, 0, '週日 ' + s + ' 應為0');
});

// 2027-01-01 週五：夜診丙1診（自約診保留標記）
var jan1 = expectedForDate(schedule, '2027-01-01');
assert.strictEqual(jan1.weekday, 5);
assert.strictEqual(jan1.sessions.evening.expected.length, 1);
assert.strictEqual(jan1.sessions.evening.expected[0].self_booked, true);

// 整月：2027-01 共31天，週一共4天（4/11/18/25）
var jan = monthCalendar(schedule, 2027, 1);
assert.strictEqual(jan.length, 31);
assert.strictEqual(jan[0].date, '2027-01-01');
assert.strictEqual(jan[30].date, '2027-01-31');
var mondays = jan.filter(function (d) { return d.weekday === 1; });
assert.strictEqual(mondays.length, 4);
// 跨年月份天數：2026-12 共31天、2027-02 共28天
assert.strictEqual(monthCalendar(schedule, 2026, 12).length, 31);
assert.strictEqual(monthCalendar(schedule, 2027, 2).length, 28);

// 真實班表種子驗算（data/schedule.json，188條班表/99條停診）
var real = require('../data/schedule.json');
function counts(dateStr) {
  var d = expectedForDate(real, dateStr);
  return ['morning', 'afternoon', 'evening'].map(function (s) {
    return d.sessions[s].expected.length;
  });
}
assert.deepStrictEqual(counts('2027-01-01'), [14, 9, 10], '1/1週五');
assert.deepStrictEqual(counts('2027-01-03'), [0, 0, 0], '1/3週日休診');
assert.deepStrictEqual(counts('2027-01-04'), [15, 13, 11], '1/4週一（下午扣2診停診）');
assert.deepStrictEqual(counts('2027-01-02'), [11, 0, 0], '1/2週六僅上午（排班14扣3診停診）');

console.log('test_calendar.js: all passed');
