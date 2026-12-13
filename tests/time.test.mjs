/**
 * 时间纯函数（ADR 0017）：日期、墙钟、已用时间。
 *
 * 这三个取值现在都画在天气卡上（卡上的时间行为动态层），组件级断言在
 * `tests/weather.test.mjs`；这里只钉纯函数的边界——跨午夜、跨时区、夏令时、非法时区。
 *
 * 期望值来自独立事实源：2026-11-15T11:00Z 在 Asia/Shanghai 是 19:00、在 UTC 是 11:00；
 * 2026-03-08 美国东部夏令时开始、2026-11-01 结束。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatClockHms,
  formatDateYmd,
  formatElapsedHms,
  wallClockAt,
  wallDateAt,
} from '../shared/time.js';

test('已用时间按 HH:MM:SS 截断到秒，不四舍五入提前跳秒', () => {
  assert.equal(formatElapsedHms(0), '00:00:00');
  assert.equal(formatElapsedHms(332000), '00:05:32');
  assert.equal(formatElapsedHms(332999), '00:05:32');
  assert.equal(formatElapsedHms(3723000), '01:02:03');
  // 超过 99 小时不回绕：真实活动时长可能跨多天，宁可如实显示。
  assert.equal(formatElapsedHms(360000000), '100:00:00');
});

test('已用时间缺失或非法时返回 null：不画 0、不留占位', () => {
  assert.equal(formatElapsedHms(undefined), null);
  assert.equal(formatElapsedHms(null), null);
  assert.equal(formatElapsedHms(Number.NaN), null);
  assert.equal(formatElapsedHms(Number.POSITIVE_INFINITY), null);
  assert.equal(formatElapsedHms(-1), null);
  assert.equal(formatElapsedHms('12000'), null);
});

test('墙钟在无夏令时的工程时区：同一 UTC 时刻按配置时区显示', () => {
  const startUtc = '2026-11-15T11:00:00.000Z';
  // 起始 11:00Z = 上海 19:00，已过 332 s。
  assert.equal(wallClockAt(startUtc, 332000, 'Asia/Shanghai'), '19:05:32');
  assert.equal(wallClockAt(startUtc, 0, 'UTC'), '11:00:00');
  assert.equal(wallClockAt(startUtc, 0, 'America/New_York'), '06:00:00');
});

test('跨午夜：先相加得到 UTC 时刻，再转时区；不是先转本地再相加', () => {
  // 15:59:30Z = 上海 23:59:30，30 s 后进入次日 00:00:00。
  assert.equal(wallClockAt('2026-11-15T15:59:30Z', 30000, 'Asia/Shanghai'), '00:00:00');
  // 反向：接近本地的 00:00 但 UTC 仍在同一天，也不能提前进位。
  assert.equal(wallClockAt('2026-11-15T15:59:29Z', 0, 'Asia/Shanghai'), '23:59:29');
});

test('跨时区：同一快照在不同工程时区得到各自的墙钟，已用时间不变', () => {
  const startUtc = '2026-11-15T11:00:00.000Z';
  const tMs = 5400000; // 1 h 30 min
  assert.equal(wallClockAt(startUtc, tMs, 'Asia/Shanghai'), '20:30:00');
  assert.equal(wallClockAt(startUtc, tMs, 'UTC'), '12:30:00');
  assert.equal(wallClockAt(startUtc, tMs, 'America/New_York'), '07:30:00');
  assert.equal(formatElapsedHms(tMs), '01:30:00');
});

test('夏令时切换：春季跳过的 02:00 与秋季重复的 01:00 都按真实 UTC 时间轴推进', () => {
  // 2026-03-08 美国东部夏令时开始：02:00 EST 直接跳到 03:00 EDT。
  // 06:30Z = 01:30 EST，30 min 后 07:00Z = 03:00 EDT（本地没有 02:xx）。
  assert.equal(wallClockAt('2026-03-08T06:30:00Z', 1800000, 'America/New_York'), '03:00:00');
  assert.equal(formatElapsedHms(1800000), '00:30:00');

  // 2026-11-01 夏令时结束：05:30Z = 01:30 EDT，1 h 后 06:30Z = 01:30 EST（重复同一钟点）。
  assert.equal(wallClockAt('2026-11-01T05:30:00Z', 3600000, 'America/New_York'), '01:30:00');
  assert.equal(formatElapsedHms(3600000), '01:00:00');
});

test('墙钟中点不会出现 24 时：引擎给出 24 时也归一为 00', () => {
  // 部分引擎用 h24 周期，午夜输出 hour 24；这不是本地时间的真实钟点。
  const original = Intl.DateTimeFormat.prototype.formatToParts;
  Intl.DateTimeFormat.prototype.formatToParts = () => ([
    { type: 'hour', value: '24' },
    { type: 'literal', value: ':' },
    { type: 'minute', value: '00' },
    { type: 'literal', value: ':' },
    { type: 'second', value: '07' },
  ]);

  try {
    assert.equal(formatClockHms(Date.UTC(2026, 0, 1), 'UTC'), '00:00:07');
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = original;
  }
});

test('墙钟缺失起始时间 / 相对时间时返回 null，绝不回退到渲染机器的当前时间', () => {
  assert.equal(wallClockAt(undefined, 1000, 'Asia/Shanghai'), null);
  assert.equal(wallClockAt('', 1000, 'Asia/Shanghai'), null);
  assert.equal(wallClockAt('不是时间', 1000, 'Asia/Shanghai'), null);
  assert.equal(wallClockAt('2026-11-15T11:00:00Z', undefined, 'Asia/Shanghai'), null);
  assert.equal(wallClockAt('2026-11-15T11:00:00Z', Number.NaN, 'Asia/Shanghai'), null);
  assert.equal(wallClockAt('2026-11-15T11:00:00Z', -1, 'Asia/Shanghai'), null);
});

// ---------------------------------------------------------------------------
// 日期（ADR 0017 第 4 条：日期跟着当前时刻走）
// ---------------------------------------------------------------------------

test('日期按工程时区的 YYYY-MM-DD 给出', () => {
  assert.equal(formatDateYmd(Date.UTC(2026, 10, 15, 11, 0, 0), 'Asia/Shanghai'), '2026-11-15');
  assert.equal(formatDateYmd(Date.UTC(2026, 10, 15, 11, 0, 0), 'UTC'), '2026-11-15');
  // 同一 UTC 时刻，在两个时区可能落在不同的日子：16:00Z 在东八区已是次日零点。
  assert.equal(formatDateYmd(Date.UTC(2026, 10, 15, 16, 0, 0), 'Asia/Shanghai'), '2026-11-16');
  assert.equal(formatDateYmd(Date.UTC(2026, 10, 15, 16, 0, 0), 'UTC'), '2026-11-15');
});

test('墙钟日期与墙钟同一时间轴：跨午夜时日期翻页，与时分秒同步', () => {
  const startUtc = '2026-11-15T15:59:30Z';
  assert.equal(wallDateAt(startUtc, 0, 'Asia/Shanghai'), '2026-11-15');
  assert.equal(wallClockAt(startUtc, 0, 'Asia/Shanghai'), '23:59:30');
  assert.equal(wallDateAt(startUtc, 30000, 'Asia/Shanghai'), '2026-11-16');
  assert.equal(wallClockAt(startUtc, 30000, 'Asia/Shanghai'), '00:00:00');
});

test('日期缺失起始时间 / 相对时间时返回 null', () => {
  assert.equal(formatDateYmd(Number.NaN, 'Asia/Shanghai'), null);
  assert.equal(wallDateAt(undefined, 0, 'Asia/Shanghai'), null);
  assert.equal(wallDateAt('不是时间', 0, 'Asia/Shanghai'), null);
  assert.equal(wallDateAt('2026-11-15T11:00:00Z', undefined, 'Asia/Shanghai'), null);
  assert.equal(wallDateAt('2026-11-15T11:00:00Z', -1, 'Asia/Shanghai'), null);
});

test('非法时区直接报错，与既有墙钟同一份文案', () => {
  assert.throws(
    () => formatClockHms(Date.UTC(2026, 0, 1), 'Mars/Olympus'),
    /timezone 不是合法时区/,
  );
  assert.throws(
    () => formatDateYmd(Date.UTC(2026, 0, 1), 'Mars/Olympus'),
    /timezone 不是合法时区/,
  );
});
