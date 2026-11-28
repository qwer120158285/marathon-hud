/**
 * 共享 HUD 核心的边界契约（ADR-0007）。
 *
 * 期望值来源：
 * - 依赖方向来自 ADR-0007「共享核心不得依赖 FFmpeg、HTTP 或文件 IO」；
 * - 同一帧号在两条独立渲染路径上必须得到同一张 HUD 帧（ADR-0001 / ADR-0007）；
 * - 本票区间与淡入淡出按恒等处理（hudInterval=null、fade=null），行为与今天一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCanvas, registerFonts } from '../cli/adapter.mjs';
import { buildMotion } from '../data/interpolate.mjs';
import { resolvePreset } from '../shared/presets.js';
import {
  createHudRenderer,
  fadeAlphaAt,
  hudIntervalOf,
  isWithinHudInterval,
  resolveFade,
} from '../core/hud-core.mjs';

const CORE_DIR = fileURLToPath(new URL('../core', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SAMPLE = JSON.parse(readFileSync(path.join(REPO_ROOT, 'tests/fixtures/sample.json'), 'utf8'));

await registerFonts();

/** 收集 core/ 下的源码文件（`.md` 文档不扫描）。 */
function collectSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(fullPath);
    return /\.(js|mjs)$/.test(entry.name) ? [fullPath] : [];
  });
}

// 验收项：共享核心不依赖 FFmpeg、HTTP 或文件 IO，也不读浏览器或 Node 专有全局。
const FORBIDDEN = [
  { label: 'window', pattern: /\bwindow\b/ },
  { label: 'document', pattern: /\bdocument\b/ },
  { label: 'process', pattern: /\bprocess\b/ },
  { label: 'require()', pattern: /\brequire\s*\(/ },
  { label: 'node: 专有模块', pattern: /['"]node:/ },
  { label: 'child_process', pattern: /child_process/ },
  { label: '直接依赖 @napi-rs/canvas', pattern: /@napi-rs\/canvas/ },
];

test('core/ 源码不引用浏览器 / Node 专有全局，也不依赖画布实现包', () => {
  const files = collectSourceFiles(CORE_DIR);
  assert.ok(files.length > 0, 'core/ 下应当存在可扫描的源码文件');

  const violations = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const { label, pattern } of FORBIDDEN) {
      if (pattern.test(source)) violations.push(`${path.relative(CORE_DIR, file)} 出现 ${label}`);
    }
  }

  assert.deepEqual(violations, []);
});

// 核心只允许 import shared/* 与 data/* 的纯模块：绘制规则不反向依赖适配器。
test('core/ 只 import ../shared/ 与 ../data/，不 import cli/、editor/ 或外部包', () => {
  const files = collectSourceFiles(CORE_DIR);
  const violations = [];

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const specifiers = [
      ...source.matchAll(/from\s+['"]([^'"]+)['"]/g),
      ...source.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((match) => match[1]);

    for (const specifier of specifiers) {
      const allowed = specifier.startsWith('../shared/') || specifier.startsWith('../data/');
      if (!allowed) violations.push(`${path.relative(CORE_DIR, file)} import ${specifier}`);
    }
  }

  assert.deepEqual(violations, []);
});

/** 指标随时间变化的运动数据：第 0/1/2 s 的心率分别是 140/150/160。 */
const CHANGING_MOTION = buildMotion([
  { tMs: 0, speedMps: 4, heartRateBpm: 140, cadenceSpm: 180, altitudeM: 20, powerWatts: null, lat: null, lon: null, distanceM: 0 },
  { tMs: 1000, speedMps: 4, heartRateBpm: 150, cadenceSpm: 170, altitudeM: 20, powerWatts: null, lat: null, lon: null, distanceM: 4 },
  { tMs: 2000, speedMps: 4, heartRateBpm: 160, cadenceSpm: 160, altitudeM: 20, powerWatts: null, lat: null, lon: null, distanceM: 8 },
], { kmMarkers: [] });

function metricsComponent() {
  return SAMPLE.layout.components.find((component) => component.id === 'metrics');
}

/**
 * 同一帧号在两个独立 renderer 实例（各自独立画布）上逐字节比对。
 *
 * 不比较内部字段：只通过返回的 canvas 像素断言「绘制结果相同」，
 * 这样核心内部可以重构而契约不变（ADR-0007 接缝三）。
 */
test('同一帧号在两个独立 renderer 上产出逐字节相同的 RGBA', () => {
  const preset = resolvePreset('douyin-portrait');
  const makeRenderer = () => createHudRenderer({
    preset,
    components: [metricsComponent()],
    motion: CHANGING_MOTION,
    fps: 1,
    createCanvas,
  });

  const first = makeRenderer().renderFrame(1);
  const second = makeRenderer().renderFrame(1);

  const a = Buffer.from(first.canvas.data());
  const b = Buffer.from(second.canvas.data());
  assert.equal(Buffer.compare(a, b), 0, '同一帧号的两条渲染路径应逐字节一致');
  // 像素不是全透明：否则上面的相等只是「都没画」。
  assert.ok(a.some((byte) => byte !== 0), '该帧应当画出内容');
  assert.equal(first.frame, 1);
  assert.equal(first.timeMs, 1000);
});

// 本票恒等配置：hudInterval=null → 永远 active；fade=null → alpha 恒 1。
test('恒等配置下每帧 active===true、alpha===1', () => {
  const preset = resolvePreset('douyin-portrait');
  const renderer = createHudRenderer({
    preset,
    components: [metricsComponent()],
    motion: CHANGING_MOTION,
    fps: 1,
    createCanvas,
  });

  for (const frame of [0, 1, 2]) {
    const result = renderer.renderFrame(frame);
    assert.equal(result.active, true, `第 ${frame} 帧应在有效区间内`);
    assert.equal(result.alpha, 1, `第 ${frame} 帧在恒等淡入淡出下 alpha 为 1`);
  }
});

// 浏览器编辑器没有播放时间轴：用示意 metrics 直接合成一帧，不经过帧号映射。
test('renderMetrics 不需要运动时间轴：用给定 metrics 直接合成 HUD', () => {
  const preset = resolvePreset('douyin-portrait');
  const renderer = createHudRenderer({
    preset,
    components: [metricsComponent()],
    metrics: SAMPLE.samples[0].metrics,
    createCanvas,
  });

  const result = renderer.renderMetrics(SAMPLE.samples[0].metrics);
  assert.equal(result.alpha, 1);
  const data = Buffer.from(result.canvas.data());
  assert.ok(data.some((byte) => byte !== 0), '应当画出指标卡内容');
});

// 纯函数：区间由运动序列首末采样点界定；没有采样点时没有区间。
test('hudIntervalOf 取运动序列首末采样点，空序列返回 null', () => {
  assert.deepEqual(hudIntervalOf(CHANGING_MOTION), { startMs: 0, endMs: 2000 });
  assert.equal(hudIntervalOf({ samples: [] }), null);
});

// 计算顺序只有一处定义：适配器不得各自 import prepareStatic / drawFrame 重算绘制规则。
test('CLI 与浏览器适配器都通过核心取 HUD，不各自调用 prepareStatic / drawFrame', () => {
  const editor = readFileSync(path.join(REPO_ROOT, 'editor/editor.js'), 'utf8');
  const frameLoop = readFileSync(path.join(REPO_ROOT, 'cli/frame-loop.mjs'), 'utf8');
  const render = readFileSync(path.join(REPO_ROOT, 'cli/render.mjs'), 'utf8');

  for (const [label, source] of [['editor/editor.js', editor], ['cli/frame-loop.mjs', frameLoop], ['cli/render.mjs', render]]) {
    assert.doesNotMatch(source, /from\s+['"][^'"]*shared\/hud\.js['"]/, `${label} 不应直接 import shared/hud.js`);
  }
  assert.match(editor, /from\s+['"]\.\.\/core\/hud-core\.mjs['"]/);
});

// 接口契约以文档形式冻结：核心职责与固定计算顺序必须写清楚（ADR-0007）。
test('适配器契约文档写明唯一计算顺序与核心 / 适配器职责', () => {
  const doc = readFileSync(path.join(REPO_ROOT, 'shared/adapter-contract.md'), 'utf8');
  assert.match(doc, /唯一计算顺序/);
  assert.match(doc, /createHudRenderer/);
  assert.match(doc, /renderMetrics/);
});

// HUD 有效区间（#39）：由运动记录首末采样点界定，区间外输出全透明帧、首末点边界对称。
// 期望值来源：GLOSSARY「HUD 有效区间」——仅区间内的帧绘制 HUD；
// 运动时刻 = frame / fps × 1000 + alignmentOffsetMs（ADR 0006），首末采样点本身仍在区间内。
test('区间外帧全透明、首末采样点对称落在区间内', () => {
  const preset = resolvePreset('douyin-portrait');
  const motion = buildMotion([
    { tMs: 1000, speedMps: 4, heartRateBpm: 140, cadenceSpm: 180, altitudeM: 20, powerWatts: null, lat: null, lon: null, distanceM: 0 },
    { tMs: 1500, speedMps: 4, heartRateBpm: 150, cadenceSpm: 170, altitudeM: 20, powerWatts: null, lat: null, lon: null, distanceM: 4 },
    { tMs: 2000, speedMps: 4, heartRateBpm: 160, cadenceSpm: 160, altitudeM: 20, powerWatts: null, lat: null, lon: null, distanceM: 8 },
  ], { kmMarkers: [] });

  const renderer = createHudRenderer({
    preset,
    components: [metricsComponent()],
    motion,
    fps: 10,
    alignmentOffsetMs: 0,
    createCanvas,
  });
  assert.deepEqual(renderer.interval, { startMs: 1000, endMs: 2000 }, '区间应由首末采样点界定');

  // 区间外：alpha 全为 0，且输出画布真的全透明（不是「画了但看不见」）。
  for (const frame of [0, 5, 9, 21, 30]) {
    const result = renderer.renderFrame(frame);
    assert.equal(result.active, false, `第 ${frame} 帧（t=${result.timeMs}）应在区间外`);
    assert.equal(result.alpha, 0, `第 ${frame} 帧 alpha 应为 0`);
    const data = Buffer.from(result.canvas.data());
    assert.ok(data.every((byte) => byte === 0), `第 ${frame} 帧画布必须全 0（RGBA 全透明）`);
  }

  // 首点（t=1000）与末点（t=2000）对称：都在区间内且确实画出了内容。
  for (const frame of [10, 20]) {
    const result = renderer.renderFrame(frame);
    assert.equal(result.active, true, `第 ${frame} 帧（t=${result.timeMs}）应落在区间内`);
    assert.equal(result.alpha, 1);
    const data = Buffer.from(result.canvas.data());
    assert.ok(data.some((byte) => byte !== 0), `第 ${frame} 帧应当画出 HUD`);
  }
});

// 无时间轴的浏览器预览（renderMetrics）没有运动区间可依：区间恒为 null。
test('metrics 模式没有 HUD 有效区间：interval 为 null 且合成帧 alpha 为 1', () => {
  const preset = resolvePreset('douyin-portrait');
  const renderer = createHudRenderer({
    preset,
    components: [metricsComponent()],
    metrics: SAMPLE.samples[0].metrics,
    createCanvas,
  });

  assert.equal(renderer.interval, null);
  assert.equal(renderer.renderMetrics(SAMPLE.samples[0].metrics).alpha, 1);
});

// 浏览器编辑预览没有播放时间轴：区间与淡入淡出属于时间驱动路径，文档必须写清这条分工，
// 否则下一张票容易在编辑器里再实现一遍区间规则（ADR-0007：规则只有一处定义）。
test('适配器契约写明区间 / 淡入淡出只属于时间驱动路径', () => {
  const doc = readFileSync(path.join(REPO_ROOT, 'shared/adapter-contract.md'), 'utf8');
  assert.match(doc, /时间驱动路径/);
  assert.match(doc, /不判断 HUD 有效区间/);
  assert.match(doc, /当前示意指标/);
});

// 区间判断单点化：核心的 `active` 必须就是 `isWithinHudInterval` 的返回值。
// 若核心自己再写一次比较，两处口径分叉时这条用例（配合区间边界对称性用例）会先失败。
test('active 与 isWithinHudInterval 对每个时刻一致（区间只判一处）', () => {
  const renderer = createHudRenderer({
    preset: resolvePreset('douyin-portrait'),
    components: [metricsComponent()],
    motion: CHANGING_MOTION,
    fps: 10,
    fade: { in: { enabled: true, ms: 400 }, out: { enabled: true, ms: 400 } },
    createCanvas,
  });

  // 0–3000 ms（fps=10 → 第 0–30 帧）逐个时刻核对，包含区间两端与端外一帧。
  for (let frame = 0; frame <= 30; frame += 1) {
    const result = renderer.renderFrame(frame);
    assert.equal(
      result.active,
      isWithinHudInterval({ timeMs: result.timeMs, interval: renderer.interval }),
      `第 ${frame} 帧（t=${result.timeMs}）active 与唯一区间谓词不一致`,
    );
  }

  // 区间起点启用淡入：active 为 true，但 alpha 为 0（渐显第一刻），两者不矛盾。
  const first = renderer.renderFrame(0);
  assert.equal(first.timeMs, 0);
  assert.equal(first.active, true);
  assert.equal(first.alpha, 0);
});

// 恒等路径：没有区间就没有淡入淡出，alpha 恒 1；区间外 alpha 为 0。
test('fadeAlphaAt：未启用淡入淡出时恒为 1，区间外为 0', () => {
  const resolvedFade = resolveFade({ fade: null, interval: null });
  assert.equal(fadeAlphaAt({ timeMs: 0, interval: null, resolvedFade }), 1);
  assert.equal(
    fadeAlphaAt({ timeMs: 5000, interval: { startMs: 1000, endMs: 2000 }, resolvedFade }),
    0,
  );
});
