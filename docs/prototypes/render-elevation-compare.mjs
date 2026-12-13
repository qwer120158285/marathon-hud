/**
 * 3 行 / 4 行对比图：把同一帧的进度卡按 1:1 叠在深色底上，高度差直接可见。
 * 只读渲染，不改 shared/。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, encodePng, registerFonts } from '../../cli/adapter.mjs';
import { GlobalFonts } from '@napi-rs/canvas';import { createHudRenderer } from '../../core/hud-core.mjs';
import { loadDataSource } from '../../cli/data.mjs';
import { PROGRESS_CARD } from '../../shared/theme.js';
import { resolvePreset } from '../../shared/presets.js';
import { resolveComponentRect } from '../../shared/layout.js';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const OUT = path.join(ROOT, 'docs', 'prototypes', 'assets', 'elevation-compare.png');

const project = JSON.parse(readFileSync(path.join(ROOT, 'project.json'), 'utf8'));
const preset = resolvePreset('douyin-portrait');
const data = loadDataSource(project, ROOT);
const fps = project.output?.fps ?? 30;
const alignmentOffsetMs = project.alignmentOffsetMs ?? 0;

let target = data.motion.samples[0];
for (const sample of data.motion.samples) {
  if (Math.abs(sample.distanceM - 3100) < Math.abs(target.distanceM - 3100)) target = sample;
}
const frame = Math.max(0, Math.round(((target.tMs - alignmentOffsetMs) * fps) / 1000));

/** 渲染单个变体并裁出卡片本体（不加 padding，避免把路线带进来）。 */
function renderVariant(rowSpan, profileHeight) {
  const components = project.layout.components.map((component) => (component.id === 'progress'
    ? { ...component, rowSpan, subcomponents: { ...component.subcomponents, elevationProfile: true } }
    : component));

  const original = PROGRESS_CARD.profileHeight;
  PROGRESS_CARD.profileHeight = profileHeight;
  let renderer;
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
  } finally {
    PROGRESS_CARD.profileHeight = original;
  }

  const output = renderer.renderFrame(frame);
  const rect = resolveComponentRect(components.find((item) => item.id === 'progress'), preset);
  const { canvas, ctx } = createCanvas({ width: Math.round(rect.width), height: Math.round(rect.height) });
  ctx.drawImage(output.canvas, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
  return { canvas, rect };
}

await registerFonts();
// 对比图的中文标注用系统字体；HUD 本身的字体不受影响（渲染用它自带的家族）。
GlobalFonts.registerFromPath('/System/Library/Fonts/PingFang.ttc', 'CompareLabel');
const LABEL_FONT = 'CompareLabel';

const three = renderVariant(3, 33);
const four = renderVariant(4, 56);

const pad = 28;
const labelHeight = 26;
const gap = 34;
const width = Math.round(three.rect.width) + pad * 2;
const height = pad + labelHeight + three.rect.height + gap + labelHeight + four.rect.height + pad;

const { canvas, ctx } = createCanvas({ width, height });
ctx.fillStyle = '#0d1522';
ctx.fillRect(0, 0, width, height);

function label(text, x, y) {
  ctx.font = `500 15px ${LABEL_FONT}`;
  ctx.fillStyle = '#8fa1bb';
  ctx.fillText(text, x, y);
}

let cursor = pad;
label('3 行 · 剖面 33 px · 卡片实高 120 px · 不碰路线', pad, cursor + 14);
cursor += labelHeight;
ctx.drawImage(three.canvas, pad, cursor);
cursor += three.rect.height + gap;

label('4 行 · 剖面 56 px · 卡片实高 143 px · 竖屏下沿压路线 40 px', pad, cursor + 14);
cursor += labelHeight;
ctx.drawImage(four.canvas, pad, cursor);

mkdirSync(path.dirname(OUT), { recursive: true });
writeFileSync(OUT, encodePng(canvas));
console.log(`已写出 ${path.relative(ROOT, OUT)}（${width} × ${Math.round(height)}）`);
