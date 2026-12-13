/**
 * 进度组件子组件「海拔剖面」（ticket #21，spec #19 A3a）。
 *
 * 接缝与既有路线 / 进度测试一致：`prepareStatic` 规划静态层，`drawFrame` 逐帧绘制，
 * 用录制型 context 观察曲线与当前位置标记落在哪里。期望值来自独立事实：
 * 采样点的累计距离与海拔、以及 spec 规定的预处理顺序（过滤 → 中位数合并 → 升序 →
 * 仅平滑绘制坐标、首尾保留 → 每个点保留累计距离）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCanvas, registerFonts } from '../cli/adapter.mjs';
import { drawFrame, prepareStatic } from '../shared/hud.js';
import { loadSchema, validateProject } from '../cli/project.mjs';
import { resolvePreset } from '../shared/presets.js';

await registerFonts();

const sample = JSON.parse(readFileSync(new URL('./fixtures/sample.json', import.meta.url), 'utf8'));
const PRESET = resolvePreset('douyin-portrait');
const componentById = (id) => sample.layout.components.find((component) => component.id === id);
const fullMetrics = sample.samples.find((entry) => entry.id === 'full').metrics;

/** 构造一份带海拔的 ActivityData；字段形状与 data/tcx.mjs 的 Sample 一致。 */
function elevationActivity(points, totalDistanceM = 1000) {
  return {
    ...sample.activity,
    totalDistanceM,
    samples: points.map((point, index) => ({
      tMs: index * 1000,
      distanceM: point.distanceM,
      speedMps: null,
      heartRateBpm: null,
      cadenceSpm: null,
      altitudeM: point.altitudeM,
      powerWatts: null,
      lat: null,
      lon: null,
    })),
  };
}

const withAltitude = (distanceM = 0) => ({
  ...fullMetrics,
  distanceM,
  availability: { ...fullMetrics.availability, altitude: true },
});

/** 开启海拔剖面，并给足 rowSpan（组件默认只占 2 行格位）。 */
function progressWithProfile(overrides = {}) {
  return {
    ...componentById('progress'),
    rowSpan: 8,
    ...overrides,
    subcomponents: { ...overrides.subcomponents, elevationProfile: true },
  };
}

function prepare(component, { metrics = withAltitude(), activity } = {}) {
  const { ctx } = createCanvas({ width: PRESET.width, height: PRESET.height });
  const layer = prepareStatic(ctx, { preset: PRESET, components: [component], metrics, activity });
  const item = layer.plan.find((entry) => entry.componentId === component.id);
  return { layer, item };
}

/** 规划结果里曲线点的海拔范围固定映射到 plot 上下边：0 → 底边，100 → 顶边。 */
function expectedY(plot, altitudeM) {
  return plot.y + plot.height - (altitudeM / 100) * plot.height;
}

/**
 * 录制型上下文：记录曲线路径与标记圆弧，不在 drawFrame 里测量文字。
 */
function recordingContext() {
  const calls = {
    drawImage: 0,
    fillText: [],
    fill: 0,
    stroke: 0,
    moveTo: [],
    lineTo: [],
    roundRectWidths: [],
    arcs: [],
    strokes: [],
    currentPath: [],
  };
  const ctx = {
    calls,
    canvas: { width: PRESET.width, height: PRESET.height },
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineCap: 'butt',
    lineJoin: 'miter',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    clearRect() {},
    drawImage() { calls.drawImage += 1; },
    fillText(text, x, y) { calls.fillText.push({ text, x, y }); },
    fill() { calls.fill += 1; },
    stroke() {
      calls.stroke += 1;
      calls.strokes.push({
        style: ctx.strokeStyle,
        width: ctx.lineWidth,
        points: calls.currentPath.slice(),
      });
    },
    beginPath() { calls.currentPath = []; },
    closePath() {},
    moveTo(x, y) {
      calls.moveTo.push({ x, y });
      calls.currentPath.push({ x, y });
    },
    lineTo(x, y) {
      calls.lineTo.push({ x, y });
      calls.currentPath.push({ x, y });
    },
    roundRect(x, y, width) { calls.roundRectWidths.push(width); },
    arc(x, y, radius) { calls.arcs.push({ x, y, radius }); },
    save() {},
    restore() {},
    measureText() {
      throw new Error('drawFrame 不应测量文字：静态排版已经在 prepareStatic 时完成');
    },
  };
  return ctx;
}

const draw = (layer, metrics) => {
  const recorder = recordingContext();
  drawFrame(recorder, { preset: PRESET, metrics, static: layer });
  return recorder.calls;
};

// ---------------------------------------------------------------------------
// 默认关闭与数据可用性门控
// ---------------------------------------------------------------------------

test('海拔剖面默认关闭：不在绘制计划里，也不画曲线或标记', () => {
  const { layer, item } = prepare(componentById('progress'), {
    activity: elevationActivity([
      { distanceM: 0, altitudeM: 0 },
      { distanceM: 500, altitudeM: 50 },
      { distanceM: 1000, altitudeM: 100 },
    ]),
  });

  assert.equal(item.progress.elevation, undefined, '未开启子组件时不应规划海拔剖面');
  const calls = draw(layer, withAltitude(500));
  assert.equal(calls.arcs.length, 0, '未开启时不能画当前位置标记');
  assert.equal(calls.stroke, 0, '未开启时静态曲线不会在逐帧层重画');
});

test('无有效海拔数据时整块不画：面板不增高、不画曲线、不报高度错误', () => {
  const noAltitude = elevationActivity([
    { distanceM: 0, altitudeM: null },
    { distanceM: 500, altitudeM: null },
    { distanceM: 1000, altitudeM: null },
  ]);
  const off = prepare(componentById('progress'), { activity: noAltitude });
  const on = prepare(progressWithProfile(), { activity: noAltitude });

  assert.equal(on.item.progress.elevation, undefined, '没有一个有限海拔值时不规划曲线');
  assert.equal(on.item.panel.height, off.item.panel.height, '没有数据时面板高度不能被空剖面撑高');
  assert.equal(draw(on.layer, withAltitude(500)).arcs.length, 0);
});

test('数据可用性为假时即使子组件开启也不画', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 500, altitudeM: 50 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const { item } = prepare(progressWithProfile(), {
    activity,
    metrics: { ...fullMetrics, availability: { ...fullMetrics.availability, altitude: false } },
  });
  assert.equal(item.progress.elevation, undefined);
});

// ---------------------------------------------------------------------------
// 横轴：累计距离而不是采样序号
// ---------------------------------------------------------------------------

test('横轴按累计距离定位：0/100/200/1000 m 落在 0% / 10% / 20% / 100%', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 50 },
    { distanceM: 100, altitudeM: 50 },
    { distanceM: 200, altitudeM: 50 },
    { distanceM: 1000, altitudeM: 50 },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  const { plot, points } = item.progress.elevation;

  assert.equal(points.length, 4);
  assert.ok(Math.abs(points[0].x - plot.x) < 1e-9);
  assert.ok(Math.abs(points[1].x - (plot.x + plot.width * 0.1)) < 1e-9);
  assert.ok(Math.abs(points[2].x - (plot.x + plot.width * 0.2)) < 1e-9);
  assert.ok(Math.abs(points[3].x - (plot.x + plot.width)) < 1e-9);

  // 若按采样序号等距分布，第二、三点会落在 1/3、2/3 处。
  assert.ok(Math.abs(points[1].x - (plot.x + plot.width / 3)) > 1);
  assert.ok(Math.abs(points[2].x - (plot.x + plot.width * 2 / 3)) > 1);
});

// ---------------------------------------------------------------------------
// 预处理：过滤、精确相等合并、排序
// ---------------------------------------------------------------------------

test('过滤非有限海拔与无效距离，其余点仍按距离定位', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 100, altitudeM: null },
    { distanceM: 200, altitudeM: Number.NaN },
    { distanceM: null, altitudeM: 40 },
    { distanceM: -5, altitudeM: 30 },
    { distanceM: 300, altitudeM: 100 },
    { distanceM: 500, altitudeM: Number.POSITIVE_INFINITY },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  const { plot, points } = item.progress.elevation;

  assert.deepEqual(points.map((point) => point.distanceM), [0, 300]);
  assert.ok(Math.abs(points[0].x - plot.x) < 1e-9);
  assert.ok(Math.abs(points[1].x - (plot.x + plot.width * 0.3)) < 1e-9);
});

test('同一累计距离精确相等时用中位数合并：奇数个取中间值', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 300, altitudeM: 100 },
    { distanceM: 1000, altitudeM: 10 },
    { distanceM: 1000, altitudeM: 50 },
    { distanceM: 1000, altitudeM: 40 },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  const { plot, points } = item.progress.elevation;

  assert.equal(points.length, 3, '三个同距离点必须合并成一个');
  // 中位数是 40（不是算术平均 33.33）；末点保留原值，不参与移动平均。
  assert.ok(Math.abs(points[2].y - expectedY(plot, 40)) < 1e-6);
});

test('同一累计距离精确相等时用中位数合并：偶数个取中间两数平均', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 300, altitudeM: 100 },
    { distanceM: 1000, altitudeM: 10 },
    { distanceM: 1000, altitudeM: 50 },
    { distanceM: 1000, altitudeM: 40 },
    { distanceM: 1000, altitudeM: 60 },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  const { plot, points } = item.progress.elevation;

  assert.equal(points.length, 3);
  // 排序后中间两数是 40 与 50，中位数 45（不是算术平均 40）。
  assert.ok(Math.abs(points[2].y - expectedY(plot, 45)) < 1e-6);
});

test('距离只是接近但不完全相等时不能合并', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 100, altitudeM: 10 },
    { distanceM: 100.0001, altitudeM: 20 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  const { points } = item.progress.elevation;

  assert.equal(points.length, 4, '精确相等才合并，不能引入浮点容差');
  assert.deepEqual(points.map((point) => point.distanceM), [0, 100, 100.0001, 1000]);
});

test('乱序采样按累计距离升序排列', () => {
  const activity = elevationActivity([
    { distanceM: 1000, altitudeM: 100 },
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 500, altitudeM: 50 },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  assert.deepEqual(
    item.progress.elevation.points.map((point) => point.distanceM),
    [0, 500, 1000],
  );
});

// ---------------------------------------------------------------------------
// 3 点移动平均：仅平滑绘制坐标、首尾保留原值、点数不足不平滑
// ---------------------------------------------------------------------------

test('3 点移动平均只作用于绘制坐标：内部尖刺被压平，首尾端点保留原值', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 100 },
    { distanceM: 250, altitudeM: 0 },
    { distanceM: 500, altitudeM: 0 },
    { distanceM: 750, altitudeM: 0 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  const { plot, points } = item.progress.elevation;

  assert.equal(points.length, 5);
  assert.ok(Math.abs(points[0].y - expectedY(plot, 100)) < 1e-6, '首点保留原值');
  assert.ok(Math.abs(points[4].y - expectedY(plot, 100)) < 1e-6, '末点保留原值');
  // 内部点 = 相邻三点海拔的算术平均：(100+0+0)/3、0、(0+0+100)/3。
  assert.ok(Math.abs(points[1].y - expectedY(plot, 100 / 3)) < 1e-6);
  assert.ok(Math.abs(points[2].y - expectedY(plot, 0)) < 1e-6);
  assert.ok(Math.abs(points[3].y - expectedY(plot, 100 / 3)) < 1e-6);
});

test('少于 3 个点时不做平滑，直接按原值绘制', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const { item } = prepare(progressWithProfile(), { activity });
  const { plot, points } = item.progress.elevation;

  assert.equal(points.length, 2);
  assert.ok(Math.abs(points[0].y - expectedY(plot, 0)) < 1e-9);
  assert.ok(Math.abs(points[1].y - expectedY(plot, 100)) < 1e-9);
});

test('平滑不改写原始采样数据', () => {
  const samples = [
    { distanceM: 0, altitudeM: 100 },
    { distanceM: 250, altitudeM: 0 },
    { distanceM: 500, altitudeM: 0 },
    { distanceM: 750, altitudeM: 0 },
    { distanceM: 1000, altitudeM: 100 },
    { distanceM: 1000, altitudeM: 50 },
  ];
  const activity = elevationActivity(samples);
  const snapshot = JSON.parse(JSON.stringify(activity));

  const { layer } = prepare(progressWithProfile(), { activity });
  draw(layer, withAltitude(500));

  assert.deepEqual(activity, snapshot, '采样点（距离、海拔、顺序）必须保持原样');
});

// ---------------------------------------------------------------------------
// 当前位置标记：每帧由同一份 metrics 快照现算
// ---------------------------------------------------------------------------

test('当前位置标记随每帧距离移动，并与累计距离对应', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 250, altitudeM: 25 },
    { distanceM: 500, altitudeM: 50 },
    { distanceM: 750, altitudeM: 75 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const { layer, item } = prepare(progressWithProfile(), { activity });
  const { plot } = item.progress.elevation;

  const at250 = draw(layer, withAltitude(250));
  const at750 = draw(layer, withAltitude(750));

  assert.equal(at250.arcs.length, 1, '每帧画一个当前位置标记');
  assert.equal(at750.arcs.length, 1);
  assert.ok(Math.abs(at250.arcs[0].x - (plot.x + plot.width * 0.25)) < 1e-6);
  assert.ok(Math.abs(at750.arcs[0].x - (plot.x + plot.width * 0.75)) < 1e-6);
  assert.ok(Math.abs(at250.arcs[0].y - expectedY(plot, 25)) < 1e-6);
  assert.ok(Math.abs(at750.arcs[0].y - expectedY(plot, 75)) < 1e-6);

  // 标记与进度条填充取自同一个 metrics.distanceM：条的填充宽度也按 25% / 75% 现算。
  const bar = item.progress.bar;
  assert.ok(Math.abs(at250.roundRectWidths[0] - bar.width * 0.25) < 1e-6);
  assert.ok(Math.abs(at750.roundRectWidths[0] - bar.width * 0.75) < 1e-6);
});

test('当前帧距离缺失时不画标记，也不退回规划期位置', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 500, altitudeM: 50 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const { layer } = prepare(progressWithProfile(), { activity, metrics: withAltitude(500) });
  const calls = draw(layer, { ...fullMetrics, distanceM: null, availability: fullMetrics.availability });
  assert.equal(calls.arcs.length, 0);
});

// ---------------------------------------------------------------------------
// 已完成 / 未完成段的视觉区分（spec #19 用户故事 21）
// ---------------------------------------------------------------------------

test('已完成海拔段：0% 不画，50% 截断到当前距离，100% 覆盖整条曲线且用完成色', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 250, altitudeM: 25 },
    { distanceM: 500, altitudeM: 50 },
    { distanceM: 750, altitudeM: 75 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const { layer, item } = prepare(progressWithProfile(), { activity });
  const elevation = item.progress.elevation;
  const { plot } = elevation;

  // 0%：没有任何已完成线段，只有未完成（静态）曲线与标记。
  const atZero = draw(layer, withAltitude(0));
  assert.equal(atZero.strokes.length, 0, '0% 不应绘制已完成段');

  // 50%：已完成段从起点画到按距离插值出的截断点，颜色与未完成段不同。
  const atHalf = draw(layer, withAltitude(500));
  assert.equal(atHalf.strokes.length, 1, '50% 应有一条已完成段');
  const half = atHalf.strokes[0];
  assert.equal(half.style, elevation.doneColor);
  assert.notEqual(half.style, elevation.lineColor, '已完成段必须与未完成段颜色不同');
  assert.ok(Math.abs(half.points[0].x - plot.x) < 1e-9, '已完成段应从曲线起点开始');
  const split = half.points.at(-1);
  assert.ok(Math.abs(split.x - (plot.x + plot.width * 0.5)) < 1e-6, '截断点横坐标应对应 50%');
  assert.ok(Math.abs(split.y - expectedY(plot, 50)) < 1e-6, '截断点纵坐标应落在曲线上');
  // 标记与截断点同步：同一份 metrics.distanceM 现算。
  assert.ok(Math.abs(atHalf.arcs[0].x - split.x) < 1e-6);
  assert.ok(Math.abs(atHalf.arcs[0].y - split.y) < 1e-6);

  // 100%：整条曲线都在已完成段里。
  const atFull = draw(layer, withAltitude(1000));
  assert.equal(atFull.strokes.length, 1);
  const full = atFull.strokes[0];
  assert.equal(full.style, elevation.doneColor);
  assert.ok(Math.abs(full.points[0].x - plot.x) < 1e-9);
  assert.ok(Math.abs(full.points.at(-1).x - (plot.x + plot.width)) < 1e-6);
  for (const point of elevation.points) {
    assert.ok(
      full.points.some((drawn) => Math.abs(drawn.x - point.x) < 1e-6 && Math.abs(drawn.y - point.y) < 1e-6),
      `100% 时规划点（distance ${point.distanceM} m）必须在已完成段上`,
    );
  }
});

// ---------------------------------------------------------------------------
// rowSpan 高度错误
// ---------------------------------------------------------------------------

test('rowSpan 不足时抛海拔剖面高度错误，提示增大 rowSpan', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 500, altitudeM: 50 },
    { distanceM: 1000, altitudeM: 100 },
  ]);
  const component = { ...progressWithProfile(), rowSpan: 2 };

  assert.throws(
    () => prepare(component, { activity }),
    (error) => /容不下海拔剖面/.test(error.message) && /请增大 rowSpan/.test(error.message),
  );
  assert.doesNotThrow(() => prepare(progressWithProfile(), { activity }));
});

test('剖面高度按剩余空间自适应：3 行得 33 px，4 行以上封顶 56 px', () => {
  const activity = elevationActivity([
    { distanceM: 0, altitudeM: 0 },
    { distanceM: 500, altitudeM: 50 },
    { distanceM: 1000, altitudeM: 100 },
  ]);

  // 格位 40 px：3 行 = 120 px，固定部分 77 + 间距 10，剖面正好 33。
  const threeRows = prepare({ ...progressWithProfile(), rowSpan: 3 }, { activity });
  assert.equal(threeRows.item.progress.elevation.plot.height, 33);

  // 4 行 = 160 px 有富余，但曲线上限仍是主题里的 56，面板不会被拉满。
  const fourRows = prepare({ ...progressWithProfile(), rowSpan: 4 }, { activity });
  assert.equal(fourRows.item.progress.elevation.plot.height, 56);
  assert.equal(fourRows.item.panel.height, 77 + 10 + 56);
});

// ---------------------------------------------------------------------------
// Schema 契约：新子组件必须在白名单里，否则编辑器保存与 CLI 都会拒绝
// ---------------------------------------------------------------------------

test('schema 子组件白名单接受 elevationProfile，并仍然拒绝未知子组件', () => {
  const schema = loadSchema();
  const project = JSON.parse(
    readFileSync(new URL('./fixtures/project.valid.json', import.meta.url), 'utf8'),
  );
  const progress = project.layout.components.find((component) => component.id === 'progress');
  progress.subcomponents.elevationProfile = true;

  assert.deepEqual(validateProject(project, schema), []);

  progress.subcomponents.unknownSubcomponent = true;
  assert.ok(validateProject(project, schema).length > 0, '未知子组件仍应被 additionalProperties:false 拒绝');
});
