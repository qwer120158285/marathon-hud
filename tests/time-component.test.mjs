import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createCanvas, encodePng, registerFonts } from '../cli/adapter.mjs';
import { drawFrame, prepareStatic } from '../shared/hud.js';
import { BUILTIN_PRESET_IDS, resolvePreset } from '../shared/presets.js';
import { formatClockHms, formatElapsedHms, wallClockAt } from '../shared/time.js';

await registerFonts();

const sample = JSON.parse(readFileSync(new URL('./fixtures/sample.json', import.meta.url), 'utf8'));

/** 时间组件的格位与 project.json 一致；测试只关心组件本身，矩形仍由布局引擎解析。 */
const TIME_COMPONENT = Object.freeze({
  id: 'time',
  anchor: 'top-right',
  col: 2,
  row: 8,
  colSpan: 8,
  rowSpan: 3,
  zIndex: 2,
  visible: true,
});

/** 用示意活动 + 指定快照预绘一次，返回静态层；`metrics` 决定排版参考帧。 */
function prepareTime({
  component = TIME_COMPONENT,
  metrics = { ...sample.samples[0].metrics, tMs: 332000 },
  activity = sample.activity,
  timezone = sample.timezone,
  presetId = 'douyin-portrait',
} = {}) {
  const preset = resolvePreset(presetId);
  const { ctx } = createCanvas({ width: preset.width, height: preset.height });
  const layer = prepareStatic(ctx, {
    preset,
    components: [component],
    metrics,
    activity,
    timezone,
  });
  return { preset, layer };
}

/** 只记录调用的假上下文：drawFrame 不允许测量文字（静态排版已完成）。 */
function recordingContext(preset) {
  const calls = { drawImage: 0, clearRect: 0, fillText: [] };
  return {
    calls,
    canvas: { width: preset.width, height: preset.height },
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    textAlign: 'left',
    textBaseline: 'alphabetic',
    lineJoin: 'round',
    clearRect() { calls.clearRect += 1; },
    drawImage() { calls.drawImage += 1; },
    fillText(text, x, y) { calls.fillText.push({ text, x, y }); },
    fill() {},
    stroke() {},
    beginPath() {},
    roundRect() {},
    save() {},
    restore() {},
    measureText() { throw new Error('drawFrame 不应测量文字'); },
  };
}

/** 把逐字符绘制按基线还原成行，行内按 x 排序；返回从上到下的字符串数组。 */
function drawLines(layer, preset, metrics) {
  const ctx = recordingContext(preset);
  drawFrame(ctx, { preset, metrics, static: layer });
  const byBaseline = new Map();
  for (const call of ctx.calls.fillText) {
    if (!byBaseline.has(call.y)) byBaseline.set(call.y, []);
    byBaseline.get(call.y).push(call);
  }
  return [...byBaseline.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, chars]) => chars.sort((a, b) => a.x - b.x).map((call) => call.text).join(''));
}

/** 渲染示意布局；`extra` 追加组件（用来证明关闭的新组件不改变任何像素）。 */
function renderLayout(presetId, extra = []) {
  const preset = resolvePreset(presetId);
  const { canvas, ctx } = createCanvas({ width: preset.width, height: preset.height });
  const staticCanvas = createCanvas({ width: preset.width, height: preset.height });
  const metrics = sample.samples[0].metrics;
  const layer = prepareStatic(staticCanvas.ctx, {
    preset,
    components: [...sample.layout.components, ...extra],
    metrics,
    activity: sample.activity,
    weatherSnapshot: sample.weatherSnapshot,
    timezone: sample.timezone,
  });
  drawFrame(ctx, { preset, metrics, static: layer });
  return encodePng(canvas);
}

// spec #19 / ticket #22：新组件默认关闭，现有工程配置与基准图零像素变化。
test('时间组件默认关闭：两份工程配置都登记了组件但 visible 为 false', () => {
  for (const file of ['../project.json', '../project.landscape.json']) {
    const project = JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
    const entry = project.layout.components.find((component) => component.id === 'time');

    assert.ok(entry !== undefined, `${file} 应登记 time 组件`);
    assert.equal(entry.visible, false, `${file} 的 time 组件必须默认关闭`);
    for (const key of ['anchor', 'col', 'row', 'colSpan', 'rowSpan', 'zIndex']) {
      assert.ok(entry[key] !== undefined, `${file} 的 time 组件缺少 ${key}`);
    }
  }
});

test('关闭的时间组件不落笔：与不含该组件的画面逐像素相同', () => {
  const hidden = { ...TIME_COMPONENT, visible: false };
  for (const presetId of BUILTIN_PRESET_IDS) {
    const without = renderLayout(presetId);
    const withHidden = renderLayout(presetId, [hidden]);
    assert.deepEqual(
      Buffer.compare(withHidden, without),
      0,
      `${presetId}：关闭的时间组件改变了像素`,
    );
  }
});

// spec #19 / ticket #22：同一块显示墙钟与已用时间，均为 HH:MM:SS。
test('开启后一块卡片显示两行 HH:MM:SS：墙钟 + 已用时间', () => {
  const metrics = { ...sample.samples[0].metrics, tMs: 332000 };
  const { preset, layer } = prepareTime({ metrics });

  assert.equal(layer.plan.length, 1);
  assert.equal(layer.plan[0].componentId, 'time');
  const labels = layer.plan[0].staticTexts.map((text) => text.text);
  assert.deepEqual(labels, ['CLOCK', 'ELAPSED']);

  const lines = drawLines(layer, preset, metrics);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines, ['19:05:32', '00:05:32']);
  for (const line of lines) assert.match(line, /^\d{2}:\d{2}:\d{2}$/);
});

test('组件输出的墙钟按「UTC 相加 → 工程时区」：跨午夜、跨时区、夏令时切换都对', () => {
  const base = sample.samples[0].metrics;
  const cases = [
    // 跨午夜：15:59:30Z + 30 s = 上海次日 00:00:00。
    { start: '2026-11-15T15:59:30Z', tMs: 30000, tz: 'Asia/Shanghai', wall: '00:00:00', elapsed: '00:00:30' },
    // 跨时区：同一 UTC 时刻（12:30Z）在纽约是 07:30，在上海是 20:30。
    { start: '2026-11-15T11:00:00Z', tMs: 5400000, tz: 'America/New_York', wall: '07:30:00', elapsed: '01:30:00' },
    { start: '2026-11-15T11:00:00Z', tMs: 5400000, tz: 'Asia/Shanghai', wall: '20:30:00', elapsed: '01:30:00' },
    // 春季夏令时开始：02:00 EST 直接跳到 03:00 EDT。
    { start: '2026-03-08T06:30:00Z', tMs: 1800000, tz: 'America/New_York', wall: '03:00:00', elapsed: '00:30:00' },
    // 秋季夏令时结束：01:30 EDT 加 1 h 回到 01:30 EST。
    { start: '2026-11-01T05:30:00Z', tMs: 3600000, tz: 'America/New_York', wall: '01:30:00', elapsed: '01:00:00' },
  ];

  for (const entry of cases) {
    const metrics = { ...base, tMs: entry.tMs };
    const { preset, layer } = prepareTime({
      metrics,
      activity: { ...sample.activity, startTimeUtc: entry.start },
      timezone: entry.tz,
    });
    assert.deepEqual(
      drawLines(layer, preset, metrics),
      [entry.wall, entry.elapsed],
      `${entry.tz} / ${entry.start} +${entry.tMs} ms`,
    );
  }
});

test('两个时间同源但逐帧现算：不同快照给出不同的墙钟与已用时间', () => {
  const base = sample.samples[0].metrics;
  const { preset, layer } = prepareTime({ metrics: { ...base, tMs: 0 } });

  assert.deepEqual(drawLines(layer, preset, { ...base, tMs: 0 }), ['19:00:00', '00:00:00']);
  assert.deepEqual(drawLines(layer, preset, { ...base, tMs: 5400000 }), ['20:30:00', '01:30:00']);
});

// spec #19 / ticket #22：缺可靠时间戳或相对时间时整块不画（数据可用性门控）。
test('缺起始时间或相对时间时整块不画：无底板、无标签、无数字', () => {
  const base = sample.samples[0].metrics;
  const cases = [
    { name: '缺 startTimeUtc', activity: { ...sample.activity, startTimeUtc: undefined }, tMs: 332000 },
    { name: 'startTimeUtc 不可解析', activity: { ...sample.activity, startTimeUtc: '不是时间' }, tMs: 332000 },
    { name: '缺 tMs', activity: sample.activity, tMs: undefined },
    { name: 'tMs 为 NaN', activity: sample.activity, tMs: Number.NaN },
    { name: 'tMs 为 Infinity', activity: sample.activity, tMs: Number.POSITIVE_INFINITY },
  ];

  for (const entry of cases) {
    const metrics = { ...base, tMs: entry.tMs };
    const { preset, layer } = prepareTime({ metrics, activity: entry.activity });
    assert.deepEqual(layer.plan, [], `${entry.name}：不应进入绘制计划`);
    assert.deepEqual(drawLines(layer, preset, metrics), [], `${entry.name}：不应落笔`);
  }
});

// spec #19 / ticket #22：墙钟与已用时间都用 HH:MM:SS，且墙钟严格

// 「起始 UTC + 相对时间 → 工程时区」，避免跨午夜 / 跨时区 / 夏令时切换出错。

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

test('非法时区直接报错，与既有天气墙钟同一份文案', () => {
  assert.throws(
    () => formatClockHms(Date.UTC(2026, 0, 1), 'Mars/Olympus'),
    /timezone 不是合法时区/,
  );
});
