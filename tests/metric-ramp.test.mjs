/**
 * 数值色阶（Metric Color Ramp，ticket #56）：心率 / 步频 / 配速随强度平滑变色。
 *
 * 接缝沿用规格 Testing Decisions 里预定的两条：
 *  1. 取色纯函数 `rampColorAt`：断言首阈值下的第一色、末锚点上的最后一色、两阈值之间的
 *     混合色，以及沿强度递增方向单调向红、连续无跳变、配速翻转方向、非有限值回退。
 *  2. 「prepareStatic + drawFrame 纯绘制 + 录制型 context」：断言每一笔数值的 `fillStyle`
 *     正是取色函数对「当前帧原始数值」的输出；功率 / 海拔保持固定白色；同帧重复渲染一致；
 *     命令行与浏览器两端都从 shared/hud.js 引入同一份实现。
 *
 * 期望色值来自规格与主题常量（独立事实源）：五档色
 * #2ECC71 / #B4D34A / #F2C14E / #F28C3C / #FF4D4F，阈值
 * 心率 120/140/155/175、步频 160/176/184/192、配速 340/300/255/220。
 * 单调 / 连续性断言不复用实现函数，只把返回色转成 RGB 后自行计算「红度 = R - G」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { drawFrame, prepareStatic, rampColorAt } from '../shared/hud.js';
import { COLORS, VALUE_RAMPS } from '../shared/theme.js';
import { resolvePreset } from '../shared/presets.js';

// 规格给定的五档色与阈值，作为独立事实源（不是从实现读回）。
const COLORS_RAMP = ['#2ECC71', '#B4D34A', '#F2C14E', '#F28C3C', '#FF4D4F'];
const THRESHOLDS = {
  heartRate: [120, 140, 155, 175],
  cadence: [160, 176, 184, 192],
  pace: [340, 300, 255, 220],
};

// 十六进制颜色大小写无关：字面常量用大写，插值路径产出小写，比较前统一。
const norm = (hex) => hex.toLowerCase();
const rgb = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
/** 红度：越大越靠红端。绿=-158、黄绿=-31、琥珀=49、橙=102、红=178。 */
const redness = (hex) => {
  const [r, g] = rgb(hex);
  return r - g;
};

// ── 接缝一：取色纯函数 ──────────────────────────────────────────────────────

test('取色纯函数：首锚点之下取第一档色（绿），三行口径一致', () => {
  assert.equal(rampColorAt(0, VALUE_RAMPS.heartRate), COLORS_RAMP[0]);
  assert.equal(rampColorAt(119, VALUE_RAMPS.heartRate), COLORS_RAMP[0]);
  assert.equal(rampColorAt(100, VALUE_RAMPS.cadence), COLORS_RAMP[0]);
  // 配速 invert：秒数越大越弱，慢于最慢锚点取第一色。
  assert.equal(rampColorAt(400, VALUE_RAMPS.pace), COLORS_RAMP[0]);
});

test('取色纯函数：末锚点之上取最后一档色（红），末锚点本身即纯红', () => {
  assert.equal(rampColorAt(195, VALUE_RAMPS.heartRate), COLORS_RAMP[4]);
  assert.equal(rampColorAt(210, VALUE_RAMPS.cadence), COLORS_RAMP[4]);
  // 心率 185 落在末段插值中，必须比阈值 175（橙）更红但还未到纯红。
  assert.equal(norm(rampColorAt(185, VALUE_RAMPS.heartRate)), '#f96d46');
  // 配速 invert：秒数越小越强，快于外推锚点取最后一色。
  assert.equal(rampColorAt(185, VALUE_RAMPS.pace), COLORS_RAMP[4]);
});

test('取色纯函数：四个阈值依次落在前四档纯色，外推锚点落在第五档', () => {
  const hr = VALUE_RAMPS.heartRate;
  THRESHOLDS.heartRate.forEach((edge, i) => {
    assert.equal(norm(rampColorAt(edge, hr)), norm(COLORS_RAMP[i]), `心率阈值 ${edge} 对应第 ${i + 1} 档色`);
  });
  // 末段间距 = 175 - 155 = 20，外推锚点 = 175 + 20 = 195 → 纯红。
  assert.equal(rampColorAt(195, hr), COLORS_RAMP[4]);
});

test('取色纯函数：两阈值之间取混合色，且不是任一端点色', () => {
  // 独立手算：心率 130 = 绿与黄绿的中点 → #71d05e；147.5 = 黄绿与琥珀中点 → #d3ca4c。
  assert.equal(rampColorAt(130, VALUE_RAMPS.heartRate), '#71d05e');
  assert.equal(rampColorAt(147.5, VALUE_RAMPS.heartRate), '#d3ca4c');
  const mixed = rampColorAt(165, VALUE_RAMPS.heartRate);
  assert.notEqual(mixed, COLORS_RAMP[2]);
  assert.notEqual(mixed, COLORS_RAMP[3]);
});

test('取色纯函数：沿数值递增方向红度单调不降', () => {
  const values = [0, 100, 120, 130, 140, 148, 155, 165, 175, 185, 195, 220];
  const scores = values.map((v) => redness(rampColorAt(v, VALUE_RAMPS.heartRate)));
  for (let i = 1; i < scores.length; i += 1) {
    assert.ok(scores[i] >= scores[i - 1], `心率 ${values[i]} 的红度不应低于 ${values[i - 1]}`);
  }
  assert.ok(scores.at(-1) > scores[0], '从绿端到红端必须有明显的整体推进');
});

test('取色纯函数：相邻采样点逐通道变化很小，颜色连续无跳变', () => {
  const step = 0.5;
  let prev = rgb(rampColorAt(0, VALUE_RAMPS.heartRate));
  for (let v = step; v <= 220; v += step) {
    const cur = rgb(rampColorAt(v, VALUE_RAMPS.heartRate));
    const maxDelta = Math.max(...cur.map((channel, i) => Math.abs(channel - prev[i])));
    assert.ok(maxDelta <= 8, `心率 ${v} 相对上一点出现跳变（单通道 Δ=${maxDelta}）`);
    prev = cur;
  }
});

test('取色纯函数：配速 invert 方向正确——跑得越快越红', () => {
  const pace = VALUE_RAMPS.pace;
  const slow = rampColorAt(400, pace);
  const base = rampColorAt(340, pace);
  const mid = rampColorAt(255, pace);
  const fast = rampColorAt(185, pace);
  assert.equal(base, COLORS_RAMP[0], '最慢锚点为绿');
  assert.equal(fast, COLORS_RAMP[4], '快于外推锚点为纯红');
  assert.ok(redness(mid) > redness(base), '4:15 应比 5:40 红');
  assert.ok(redness(fast) > redness(mid), '3:05 应比 4:15 红');
  assert.ok(redness(base) >= redness(slow), '慢于最慢锚点不会更红');
});

test('取色纯函数：非有限值回退到第一档色', () => {
  for (const ramp of Object.values(VALUE_RAMPS)) {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(rampColorAt(value, ramp), COLORS_RAMP[0]);
    }
  }
});

// ── 接缝二：录制型绘制上下文 ────────────────────────────────────────────────

/** 记录每一笔 fillText 落笔当时的 fillStyle 与字形位置。 */
function recordingContext(preset) {
  const glyphs = [];
  const ctx = {
    glyphs,
    canvas: { width: preset.width, height: preset.height },
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineCap: 'butt',
    lineJoin: 'round',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    clearRect() {},
    drawImage() {},
    fillText(text, x, y) { glyphs.push({ text, x, y, fillStyle: ctx.fillStyle }); },
    fillRect() {},
    fill() {},
    stroke() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    roundRect() {},
    save() {},
    restore() {},
    measureText(text) {
      return { width: text.length * 10, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2 };
    },
  };
  return ctx;
}

const preset = resolvePreset('douyin-portrait');
const metricsComponent = {
  id: 'metrics',
  anchor: 'bottom-left',
  col: 0,
  row: 0,
  colSpan: 8,
  rowSpan: 12, // 五行数据卡需要更高矩形（3 行时 8 足够）。
  zIndex: 3,
  visible: true,
  subcomponents: { power: true, elevation: true },
};
const allAvailable = {
  pace: true, heartRate: true, cadence: true, altitude: true, power: true, gps: true,
};

function prepareAllRows(drawLike) {
  const ctx = recordingContext(preset);
  const layer = prepareStatic(ctx, {
    preset,
    components: [metricsComponent],
    metrics: { ...drawLike, availability: allAvailable },
  });
  return layer;
}

/** 按动态条目的基线，把录制到的字形分组回各行。 */
function glyphsByBaseline(ctx, layer) {
  const byBaseline = new Map();
  for (const glyph of ctx.glyphs) {
    if (!byBaseline.has(glyph.y)) byBaseline.set(glyph.y, []);
    byBaseline.get(glyph.y).push(glyph);
  }
  const rows = new Map();
  for (const entry of layer.plan[0].dynamic) {
    const glyphs = byBaseline.get(entry.baseline) ?? [];
    rows.set(entry.field, {
      glyphs,
      text: glyphs.slice().sort((a, b) => a.x - b.x).map((g) => g.text).join(''),
      entry,
    });
  }
  return rows;
}

const drawMetrics = {
  tMs: 754000,
  paceSecPerKm: 300,
  heartRateBpm: 155,
  cadenceSpm: 192,
  powerWatts: 250,
  altitudeM: 30,
  distanceM: 3210.5,
  availability: allAvailable,
};

test('逐帧着色：有色阶行的落笔 fillStyle 是当前帧原始数值的取色结果', () => {
  // 静态层用一组数值准备，动态帧换成另一组：颜色必须跟当前帧走，而非准备时的值。
  const layer = prepareAllRows({
    paceSecPerKm: 332, heartRateBpm: 130, cadenceSpm: 160, powerWatts: 100, altitudeM: 5,
  });
  const ctx = recordingContext(preset);
  drawFrame(ctx, { preset, metrics: drawMetrics, static: layer });

  const rows = glyphsByBaseline(ctx, layer);
  assert.deepEqual([...rows.keys()],
    ['paceSecPerKm', 'heartRateBpm', 'cadenceSpm', 'powerWatts', 'altitudeM']);

  for (const [field, { glyphs, entry }] of rows) {
    assert.ok(glyphs.length > 0, `${field} 应有落笔字形`);
    const expected = entry.ramp === undefined
      ? COLORS.value
      : rampColorAt(drawMetrics[field], entry.ramp);
    for (const glyph of glyphs) {
      assert.equal(norm(glyph.fillStyle), norm(expected), `${field} 的 fillStyle 应是当前帧取色结果`);
    }
  }

  // 独立锚定具体数值：心率 155 必须是琥珀 #F2C14E，避免「等于函数输出」式同义反复。
  assert.equal(norm(rows.get('heartRateBpm').glyphs[0].fillStyle), '#f2c14e');
  assert.equal(rows.get('heartRateBpm').text, '155');
});

test('逐帧着色：功率与海拔保持固定白色，不参与数值色阶', () => {
  const layer = prepareAllRows(drawMetrics);
  const ctx = recordingContext(preset);
  drawFrame(ctx, { preset, metrics: drawMetrics, static: layer });

  const rows = glyphsByBaseline(ctx, layer);
  for (const field of ['powerWatts', 'altitudeM']) {
    for (const glyph of rows.get(field).glyphs) {
      assert.equal(glyph.fillStyle, COLORS.value, `${field} 必须保持白色`);
      assert.notEqual(glyph.fillStyle, COLORS_RAMP[4], `${field} 不得随强度变色`);
    }
  }
});

test('逐帧着色：同一帧数值重复渲染得到相同颜色（确定性）', () => {
  const layer = prepareAllRows(drawMetrics);
  const first = recordingContext(preset);
  const second = recordingContext(preset);
  drawFrame(first, { preset, metrics: drawMetrics, static: layer });
  drawFrame(second, { preset, metrics: drawMetrics, static: layer });

  const flatten = (ctx) => ctx.glyphs.map((g) => [g.text, g.x, g.y, g.fillStyle]);
  assert.deepEqual(flatten(second), flatten(first));
});

test('双端共用同一份取色实现：命令行与浏览器都从 shared/hud.js 引入 drawFrame', () => {
  const cli = readFileSync(new URL('../core/hud-core.mjs', import.meta.url), 'utf8');
  const browser = readFileSync(new URL('../editor/golden.html', import.meta.url), 'utf8');
  for (const [label, source] of [['命令行', cli], ['浏览器', browser]]) {
    assert.match(source, /import\s*\{[^}]*\bdrawFrame\b[^}]*\}\s*from\s*['"]\.\.\/shared\/hud\.js['"]/,
      `${label}绘制必须从 shared/hud.js 引入 drawFrame`);
    assert.doesNotMatch(source, /function\s+rampColorAt\b/, `${label}不得自带取色实现`);
  }
});

test('三行色阶都单调向红端、逐单位连续：步频与配速同样不跳色', () => {
  const sweeps = [
    { ramp: VALUE_RAMPS.heartRate, from: 100, to: 210 },
    { ramp: VALUE_RAMPS.cadence, from: 140, to: 220 },
    // 配速秒数越小越强，按数值递减扫描等价按强度递增扫描。
    { ramp: VALUE_RAMPS.pace, from: 400, to: 170 },
  ];
  for (const { ramp, from, to } of sweeps) {
    const step = from < to ? 1 : -1;
    let previous = rampColorAt(from, ramp);
    for (let value = from + step; step > 0 ? value <= to : value >= to; value += step) {
      const current = rampColorAt(value, ramp);
      assert.ok(redness(current) >= redness(previous), `数值 ${value} 不应比上一点更偏绿`);
      const next = rgb(current);
      const before = rgb(previous);
      const jump = Math.max(...next.map((channel, i) => Math.abs(channel - before[i])));
      assert.ok(jump <= 10, `数值 ${value} 相对上一点跳色 ${jump}：${previous} → ${current}`);
      previous = current;
    }
  }
});

test('逐帧着色：同帧数值在另一帧之后重绘仍得到相同颜色，没有时间平滑残留', () => {
  const layer = prepareAllRows(drawMetrics);
  const other = {
    ...drawMetrics,
    paceSecPerKm: 240,
    heartRateBpm: 120,
    cadenceSpm: 160,
    powerWatts: 111,
    altitudeM: 9,
  };
  const render = (metrics) => {
    const ctx = recordingContext(preset);
    drawFrame(ctx, { preset, metrics, static: layer });
    return glyphsByBaseline(ctx, layer);
  };

  const first = render(drawMetrics);
  const between = render(other);
  const again = render(drawMetrics);
  for (const field of ['paceSecPerKm', 'heartRateBpm', 'cadenceSpm', 'powerWatts', 'altitudeM']) {
    assert.deepEqual(
      again.get(field).glyphs.map((g) => g.fillStyle),
      first.get(field).glyphs.map((g) => g.fillStyle),
      `${field} 同帧重绘必须与首次一致`,
    );
  }
  assert.notEqual(
    between.get('heartRateBpm').glyphs[0].fillStyle,
    first.get('heartRateBpm').glyphs[0].fillStyle,
    '插入的另一帧必须真的换色，否则确定性断言没有意义',
  );
  // 不参与着色的两行落笔固定白色（不是主题常量间接引用）。
  for (const field of ['powerWatts', 'altitudeM']) {
    for (const glyph of first.get(field).glyphs) assert.equal(glyph.fillStyle, '#FFFFFF');
  }
});

test('缺值行仍整行不画：步频不可用时不出现第三个数值行', () => {
  const component = { ...metricsComponent, rowSpan: 8, subcomponents: { power: false, elevation: false } };
  const metrics = {
    tMs: 754000,
    distanceM: 3210.5,
    paceSecPerKm: 318.7,
    heartRateBpm: 168,
    cadenceSpm: null,
    powerWatts: null,
    altitudeM: null,
    availability: {
      pace: true, heartRate: true, cadence: false, power: false,
      altitude: false, gps: true, lapMarkers: false,
    },
  };
  const prepareCtx = recordingContext(preset);
  const layer = prepareStatic(prepareCtx, { preset, components: [component], metrics });
  const ctx = recordingContext(preset);
  drawFrame(ctx, { preset, metrics, static: layer });
  const rows = glyphsByBaseline(ctx, layer);

  assert.deepEqual([...rows.keys()], ['paceSecPerKm', 'heartRateBpm']);
  assert.equal(rows.get('paceSecPerKm').text, '5:19');
  assert.equal(rows.get('heartRateBpm').text, '168');
  assert.equal(new Set(ctx.glyphs.map((g) => g.y)).size, 2, '不能在任何其它基线上落笔');
  assert.equal(rows.get('heartRateBpm').glyphs[0].fillStyle,
    rampColorAt(metrics.heartRateBpm, VALUE_RAMPS.heartRate));
});
