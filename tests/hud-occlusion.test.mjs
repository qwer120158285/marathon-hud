/**
 * 数值遮挡回归（ticket #55）。
 *
 * 接缝沿用既有「prepareStatic + drawFrame 纯绘制 + 录制型 context」（同 route-colors.test.mjs）：
 * 只断言落笔那一刻的字形位置、文本与颜色，不读绘制计划或任何实现私有变量。
 *
 * 复现的用户路径：静态层用参考帧（活动第 0 帧）排版，之后每一帧只重画数值。
 * 参考帧位数比后续帧少时，按参考帧实测宽度摆单位会挡住增长出来的最后一位。
 * 修复口径是按每行「最大位数」预留槽位，单位位置与当前帧取值彻底解耦。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { drawFrame, prepareStatic } from '../shared/hud.js';
import { BUILTIN_PRESET_IDS, resolvePreset } from '../shared/presets.js';

const sample = JSON.parse(readFileSync(new URL('./fixtures/sample.json', import.meta.url), 'utf8'));
const metricsComponent = sample.layout.components.find((component) => component.id === 'metrics');

/**
 * 录制型上下文：每笔 fillText 记下文本、起笔 x、基线 y 与当时的 fillStyle。
 *
 * measureText 给出本测试自己的确定等宽模型（数字 10px、冒号等非数字 4px），
 * 用来模拟绘制侧逐字符推进；期望的「最后一笔右缘」由这些独立常量算出，
 * 不读取 shared/hud.js 内部的 tabular/step 等私有数据。
 */
const DIGIT_PX = 10;
const OTHER_PX = 4;
function advanceOf(text) {
  return [...text].reduce((sum, char) => sum + (char >= '0' && char <= '9' ? DIGIT_PX : OTHER_PX), 0);
}
const isGlyph = (text) => /^[0-9:]$/.test(text);

function recordingContext(preset) {
  const calls = { fillText: [], drawImage: 0 };
  return {
    calls,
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
    drawImage() { calls.drawImage += 1; },
    fillText(text, x, y) { calls.fillText.push({ text, x, y, color: this.fillStyle }); },
    fillRect() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    roundRect() {},
    save() {},
    restore() {},
    stroke() {},
    fill() {},
    measureText(text) {
      return { width: advanceOf(text), actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2 };
    },
  };
}

/** 全部数值行都可用的快照：可选的功率 / 海拔也在参考帧就给到值，确保五行都被排版。 */
function metricsFor(overrides = {}, availabilityOverrides = {}) {
  return {
    tMs: 0,
    paceSecPerKm: 312,
    heartRateBpm: 85,
    cadenceSpm: 85,
    powerWatts: 120,
    altitudeM: 120,
    distanceM: 0,
    availability: {
      pace: true,
      heartRate: true,
      cadence: true,
      altitude: true,
      power: true,
      gps: false,
      gct: false,
      lapMarkers: false,
      ...availabilityOverrides,
    },
    ...overrides,
  };
}

/** 打开两个可选子组件，并给足五行数据卡的高度。 */
const ALL_ROWS_COMPONENT = {
  ...metricsComponent,
  subcomponents: { power: true, elevation: true },
  rowSpan: 12,
};

function prepareAllRows(preset, ctx, metrics) {
  return prepareStatic(ctx, { preset, components: [ALL_ROWS_COMPONENT], metrics });
}

/** 把动态层落笔按基线分组，还原每一行的数值字符串与逐字 x。 */
function digitLines(ctx) {
  const groups = new Map();
  for (const call of ctx.calls.fillText) {
    if (!isGlyph(call.text)) continue;
    if (!groups.has(call.y)) groups.set(call.y, []);
    groups.get(call.y).push(call);
  }
  return [...groups.values()].map((calls) => [...calls].sort((a, b) => a.x - b.x));
}

/**
 * 每行一条独立事实源：起跑值（位数少）、另一种起跑位数、增长后的值与应画出的文本。
 * grownText 是人工写下的期望，不是把实现逻辑再算一遍。
 */
const ROWS = [
  { id: 'pace', label: 'PACE', unit: 'MIN / KM', field: 'paceSecPerKm', start: 312, otherStart: 600, grown: 612, grownText: '10:12' },
  { id: 'heartRate', label: 'HR', unit: 'BPM', field: 'heartRateBpm', start: 85, otherStart: 105, grown: 175, grownText: '175' },
  { id: 'cadence', label: 'CAD', unit: 'SPM', field: 'cadenceSpm', start: 85, otherStart: 105, grown: 192, grownText: '192' },
  { id: 'power', label: 'POWER', unit: 'W', field: 'powerWatts', start: 120, otherStart: 1080, grown: 1200, grownText: '1200' },
  { id: 'elevation', label: 'ELEV', unit: 'M', field: 'altitudeM', start: 120, otherStart: 1080, grown: 1200, grownText: '1200' },
];

test('数值位数增长不遮挡单位：五行 × 两种画布预设 × 两种起跑位数', () => {
  for (const presetId of BUILTIN_PRESET_IDS) {
    const preset = resolvePreset(presetId);

    for (const row of ROWS) {
      const unitXs = [];

      for (const start of [row.start, row.otherStart]) {
        const label = `${presetId}/${row.id}/起跑 ${start}`;

        // 参考帧：用位数较少的起跑值预绘静态层。
        const staticCtx = recordingContext(preset);
        const layer = prepareAllRows(preset, staticCtx, metricsFor({ [row.field]: start }));

        const unitCalls = staticCtx.calls.fillText.filter((call) => call.text === row.unit);
        assert.equal(unitCalls.length, 1, `${label} 单位只能在静态层绘一次`);
        const unit = unitCalls[0];
        unitXs.push(unit.x);

        // 后续帧：同一个静态层，只把该行数值换成位数增长后的值。
        const frameCtx = recordingContext(preset);
        drawFrame(frameCtx, {
          preset,
          metrics: metricsFor({ [row.field]: row.grown }),
          static: layer,
        });
        assert.equal(
          frameCtx.calls.fillText.filter((call) => call.text === row.unit).length,
          0,
          `${label} 动态层不应重画单位`,
        );

        const line = digitLines(frameCtx).find((calls) => calls[0].y === unit.y);
        assert.ok(line, `${label} 单位所在基线应画出数值`);
        assert.equal(line.map((call) => call.text).join(''), row.grownText, `${label} 画出的数值应等于当前帧取值`);

        // 用户可见的遮挡判据：最后一笔右缘不得越过单位起笔位置。
        const last = line.at(-1);
        const rightEdge = last.x + advanceOf(last.text);
        assert.ok(
          rightEdge <= unit.x,
          `${label} 末字右缘 ${rightEdge} 越过单位起笔 ${unit.x}`,
        );

        // 数值仍左对齐贴标签：首笔 x 与静态层标签的起笔 x 一致。
        const labelCall = staticCtx.calls.fillText.find((call) => call.text === row.label);
        assert.equal(line[0].x, labelCall.x, `${label} 数值应继续左对齐贴标签`);
      }

      assert.equal(unitXs[0], unitXs[1], `${presetId}/${row.id} 单位位置不得随起跑位数变化`);
    }
  }
});

test('缺值行整行不画：静态层不出单位与标签，动态层不出数字与占位', () => {
  for (const presetId of BUILTIN_PRESET_IDS) {
    const preset = resolvePreset(presetId);
    // HR / CAD 整场无数据；POWER 整场有数据但参考帧取不到值——两者都不该排版。
    const missing = metricsFor(
      { heartRateBpm: null, cadenceSpm: null, powerWatts: null },
      { heartRate: false, cadence: false },
    );

    const staticCtx = recordingContext(preset);
    const layer = prepareAllRows(preset, staticCtx, missing);
    const staticTexts = staticCtx.calls.fillText.map((call) => call.text);
    for (const absent of ['CAD', 'SPM', 'HR', 'BPM', 'POWER', 'W']) {
      assert.ok(!staticTexts.includes(absent), `${presetId} 缺值行不应出现 ${absent}`);
    }
    const units = staticTexts.filter((text) => ['MIN / KM', 'BPM', 'SPM', 'W', 'M'].includes(text));
    assert.deepEqual(units, ['MIN / KM', 'M'], `${presetId} 只剩配速与海拔两行`);

    const frameCtx = recordingContext(preset);
    drawFrame(frameCtx, { preset, metrics: missing, static: layer });
    const lines = digitLines(frameCtx);
    assert.equal(lines.length, 2, `${presetId} 动态层只应画两行数值`);
    for (const line of lines) {
      const text = line.map((call) => call.text).join('');
      assert.ok(!text.includes('--') && !/^0+$/.test(text), `${presetId} 不应画出占位 ${text}`);
    }
  }
});
