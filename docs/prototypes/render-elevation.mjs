/**
 * 海拔剖面开关原型：只读渲染，不改仓库里的任何共享代码。
 *
 * 目标是把「进度卡开海拔」的三种状态画成真实位图，供原型页面展示：
 *   关闭 / 3 行（剖面压到 33 px）/ 4 行（剖面 56 px 原设计高度）。
 *
 * 只做两件"临时"的事：改布局里的 rowSpan，以及在渲染前改写 PROGRESS_CARD 的
 * profileHeight；两者都不落盘到 shared/。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, encodePng, registerFonts } from '../../cli/adapter.mjs';
import { createHudRenderer } from '../../core/hud-core.mjs';
import { loadDataSource } from '../../cli/data.mjs';
import { PROGRESS_CARD } from '../../shared/theme.js';
import { resolvePreset } from '../../shared/presets.js';
import { resolveComponentRect } from '../../shared/layout.js';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'docs', 'prototypes', 'assets');

const CASES = [
  {
    id: 'portrait',
    project: 'project.json',
    presetId: 'douyin-portrait',
    targetDistanceM: 3100,
    rowSpanWithoutProfile: 2,
  },
  {
    id: 'landscape',
    project: 'project.landscape.json',
    presetId: 'bilibili-landscape',
    targetDistanceM: 11200,
    rowSpanWithoutProfile: 2,
  },
];

/** 找到累计距离最接近目标值的采样点时刻，再换算成帧号。 */
function frameAtDistance(motion, targetDistanceM, { fps, alignmentOffsetMs }) {
  let best = motion.samples[0];
  for (const sample of motion.samples) {
    if (Math.abs(sample.distanceM - targetDistanceM) < Math.abs(best.distanceM - targetDistanceM)) {
      best = sample;
    }
  }
  const frame = Math.round(((best.tMs - alignmentOffsetMs) * fps) / 1000);
  return Math.max(0, frame);
}

function variants() {
  return [
    { id: 'off', rowSpan: null, profileHeight: null, label: '关闭' },
    { id: 'row3', rowSpan: 3, profileHeight: 33, label: '3 行' },
    { id: 'row4', rowSpan: 4, profileHeight: 56, label: '4 行' },
  ];
}

function renderCase(item) {
  const projectPath = path.join(ROOT, item.project);
  const project = JSON.parse(readFileSync(projectPath, 'utf8'));
  const preset = resolvePreset(item.presetId);
  const data = loadDataSource(project, ROOT);
  const fps = project.output?.fps ?? 30;
  const alignmentOffsetMs = project.alignmentOffsetMs ?? 0;
  const frame = frameAtDistance(data.motion, item.targetDistanceM, { fps, alignmentOffsetMs });

  const results = [];
  for (const variant of variants()) {
    const components = project.layout.components.map((component) => {
      if (component.id !== 'progress') return component;
      const rowSpan = variant.rowSpan === null ? item.rowSpanWithoutProfile : variant.rowSpan;
      const subcomponents = variant.id === 'off'
        ? { ...component.subcomponents }
        : { ...component.subcomponents, elevationProfile: true };
      return { ...component, rowSpan, subcomponents };
    });

    const originalProfileHeight = PROGRESS_CARD.profileHeight;
    if (variant.profileHeight !== null) PROGRESS_CARD.profileHeight = variant.profileHeight;

    let renderer;
    let error = null;
    try {
      renderer = createHudRenderer({
        preset,
        components,
        motion: data.motion,
        activity: data.activity,
        weatherSnapshot: project.weatherSnapshot,
        timezone: project.timezone,
        fps,
        alignmentOffsetMs,
        fade: project.fade,
        createCanvas,
      });
    } catch (caught) {
      error = caught.message;
    } finally {
      PROGRESS_CARD.profileHeight = originalProfileHeight;
    }

    if (error !== null) {
      results.push({ ...variant, error });
      continue;
    }

    const output = renderer.renderFrame(frame);
    const progress = components.find((component) => component.id === 'progress');
    const rect = resolveComponentRect(progress, preset);
    const pad = 12;
    const source = output.canvas;
    const crop = {
      x: Math.max(0, Math.round(rect.x - pad)),
      y: Math.max(0, Math.round(rect.y - pad)),
      width: Math.min(preset.width, Math.round(rect.width + pad * 2)),
      height: Math.min(preset.height, Math.round(rect.height + pad * 2)),
    };
    const { canvas: slice, ctx: sliceCtx } = createCanvas({ width: crop.width, height: crop.height });
    sliceCtx.drawImage(source, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);

    const file = path.join(OUT_DIR, `elevation-${item.id}-${variant.id}.png`);
    writeFileSync(file, encodePng(slice));
    results.push({ ...variant, file, rect, crop, frame, error: null });
  }

  return { ...item, preset, results };
}

await registerFonts();
mkdirSync(OUT_DIR, { recursive: true });

for (const item of CASES) {
  const result = renderCase(item);
  console.log(`\n${item.id}（${item.presetId} · 格位 ${result.preset.cellSize}px）`);
  for (const entry of result.results) {
    if (entry.error !== null) {
      console.log(`  ${entry.label}: 渲染失败 — ${entry.error}`);
      continue;
    }
    console.log(
      `  ${entry.label}: rowSpan ${entry.rowSpan} · rect ${Math.round(entry.rect.x)},${Math.round(entry.rect.y)}`
        + ` ${Math.round(entry.rect.width)}×${Math.round(entry.rect.height)} · 帧 ${entry.frame}`
        + ` → ${path.relative(ROOT, entry.file)}`,
    );
  }
}
