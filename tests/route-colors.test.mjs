/**
 * 路线配色（ticket #28）：已完成段亮绿、未完成段低对比、方向箭头红色。
 *
 * 接缝沿用既有「prepareStatic + drawFrame 纯绘制 + 录制型 context」：
 * 断言的是落笔那一刻的 `strokeStyle` / `fillStyle`，而不是读实现里的私有变量。
 * 期望色值来自 issue #28 的验收项（独立事实源）：#2ECC71 / rgba(255, 255, 255, 0.42) / #FF4D4F。
 * 未完成段的 0.42 是 #28 落地后按成片验收回调的值（0.28 在亮素材上最大色差只有 27，
 * 过不了「每个组件都要留下墨迹」的 `max|ΔRGB| > 32` 判据），语义不变：仍明显暗于完成段。
 *
 * 几何不变由「改色前代码导出的投影坐标 fixture」保证：
 * 只允许改绘制常量，投影、截断点与航向必须逐坐标不变。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ROUTE, resolveTheme } from '../shared/theme.js';
import { drawFrame, prepareStatic, projectRoute, routeProgressAt } from '../shared/hud.js';
import { resolveComponentRect } from '../shared/layout.js';
import { BUILTIN_PRESET_IDS, resolvePreset } from '../shared/presets.js';

const sample = JSON.parse(readFileSync(new URL('./fixtures/sample.json', import.meta.url), 'utf8'));
const geometry = JSON.parse(readFileSync(new URL('./fixtures/route-geometry.json', import.meta.url), 'utf8'));
const routeComponent = sample.layout.components.find((component) => component.id === 'route');
const fullMetrics = sample.samples.find((entry) => entry.id === 'full').metrics;

const DONE_COLOR = '#2ECC71';
const BASE_COLOR = 'rgba(255, 255, 255, 0.42)';
const ARROW_COLOR = '#FF4D4F';

/**
 * 记录型上下文：只记下 stroke / fill 落笔时的样式与几何。
 * 每帧不应再测量文字，这里仍给出可用实现以区分「测量」与「绘制」失败。
 */
function recordingContext(preset) {
  const strokes = [];
  const fills = [];
  const ctx = {
    strokes,
    fills,
    canvas: { width: preset.width, height: preset.height },
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineCap: 'butt',
    lineJoin: 'miter',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    clearRect() {},
    drawImage() {},
    fillText() {},
    fillRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    roundRect() {},
    save() {},
    restore() {},
    stroke() {
      strokes.push({ style: ctx.strokeStyle, width: ctx.lineWidth });
    },
    fill() {
      fills.push(ctx.fillStyle);
    },
    measureText(text) {
      return { width: text.length * 10, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2 };
    },
  };
  return ctx;
}

/** 在给定预设上预绘一次静态层（只放路线组件，落笔序列里只有路线）。 */
function prepareRoute(preset) {
  const ctx = recordingContext(preset);
  const layer = prepareStatic(ctx, {
    preset,
    components: [routeComponent],
    metrics: fullMetrics,
    activity: sample.activity,
  });
  return { ctx, layer };
}

// 验收项：只改主题绘制常量，横竖屏共用同一组颜色。
test('路线配色常量：完成段亮绿、未完成段低对比、箭头红色', () => {
  assert.equal(ROUTE.doneColor, DONE_COLOR);
  assert.equal(ROUTE.baseColor, BASE_COLOR);
  assert.equal(ROUTE.arrowColor, ARROW_COLOR);

  for (const presetId of BUILTIN_PRESET_IDS) {
    const theme = resolveTheme(resolvePreset(presetId));
    assert.equal(theme.route.doneColor, DONE_COLOR, `${presetId} 完成段颜色`);
    assert.equal(theme.route.baseColor, BASE_COLOR, `${presetId} 未完成段颜色`);
    assert.equal(theme.route.arrowColor, ARROW_COLOR, `${presetId} 箭头颜色`);
  }
});

// 验收项 1 / 2：两个预设下落笔颜色各自正确，且一眼可分（完成段与未完成段不同色）。
test('路线绘制：静态层用低对比未完成色，动态层用绿色完成段与红色箭头', () => {
  for (const presetId of BUILTIN_PRESET_IDS) {
    const preset = resolvePreset(presetId);
    const { ctx: staticCtx, layer } = prepareRoute(preset);

    assert.deepEqual(
      staticCtx.strokes,
      [{ style: BASE_COLOR, width: ROUTE.lineWidth }],
      `${presetId} 静态层只描一次完整路线，且为低对比未完成色`,
    );

    const frameCtx = recordingContext(preset);
    drawFrame(frameCtx, { preset, metrics: fullMetrics, static: layer });

    assert.deepEqual(
      frameCtx.strokes,
      [{ style: DONE_COLOR, width: ROUTE.doneWidth }],
      `${presetId} 已完成段描一次，颜色为亮绿且线宽未改`,
    );
    assert.deepEqual(frameCtx.fills, [ARROW_COLOR], `${presetId} 方向箭头填充为红色`);
    assert.notEqual(BASE_COLOR, DONE_COLOR, '完成与未完成的颜色必须可区分');
  }
});

// 验收项 3：只改绘制常量，投影与截断点逐坐标不变（fixture 取自改色前代码）。
test('路线几何：投影坐标、截断点与航向与改色前 fixture 逐一相等', () => {
  const round6 = (value) => Math.round(value * 1e6) / 1e6;

  for (const presetId of BUILTIN_PRESET_IDS) {
    const preset = resolvePreset(presetId);
    const expected = geometry.presets[presetId];
    const rect = resolveComponentRect(routeComponent, preset);

    assert.deepEqual(
      { x: round6(rect.x), y: round6(rect.y), width: round6(rect.width), height: round6(rect.height) },
      expected.rect,
      `${presetId} 组件矩形不应变化`,
    );

    const route = projectRoute(sample.activity.samples, rect, 18);
    assert.equal(route.segmentCount, expected.segmentCount);
    assert.deepEqual(
      route.runs.map((run) => run.map((point) => ({
        x: round6(point.x),
        y: round6(point.y),
        distanceM: point.distanceM === null ? null : round6(point.distanceM),
      }))),
      expected.runs,
      `${presetId} 投影坐标不应变化`,
    );

    for (const distanceM of geometry.distanceM) {
      const progress = routeProgressAt(route, distanceM);
      const want = expected.progress[String(distanceM)];
      assert.deepEqual(
        progress === null ? null : {
          completed: progress.completed.map((run) => run.map((point) => ({ x: round6(point.x), y: round6(point.y) }))),
          tip: { x: round6(progress.tip.x), y: round6(progress.tip.y) },
          heading: progress.heading === null ? null : round6(progress.heading),
        },
        want,
        `${presetId} 距离 ${distanceM} m 的截断点 / 航向不应变化`,
      );
    }

    // 绘制计划里的路线直接用投影结果，不允许再套一层缩放。
    const { layer } = prepareRoute(preset);
    assert.deepEqual(
      layer.plan[0].route.runs.map((run) => run.map((point) => ({
        x: round6(point.x),
        y: round6(point.y),
        distanceM: point.distanceM === null ? null : round6(point.distanceM),
      }))),
      expected.runs,
      `${presetId} 绘制计划里的路线几何不应变化`,
    );
  }
});
