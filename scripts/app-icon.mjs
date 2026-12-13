/**
 * 应用图标：用仓库已有的 @napi-rs/canvas 画，不引入任何图形工具。
 *
 * 视觉概念：深色底 + 极淡网格（编辑器的网格画布）+ 一条海拔曲线（马拉松路线），
 * 曲线末端一个亮点（当前指针）。全部按尺寸归一化重绘，因此 16 px 下也是矢量而非缩放位图。
 *
 * 单独跑：node scripts/app-icon.mjs [输出路径] —— 生成一张 1024×1024 PNG 供预览。
 */
import { writeFile } from 'node:fs/promises';
import { createCanvas } from '@napi-rs/canvas';

/** macOS 应用图标的圆角比例（Big Sur 之后的 squircle 近似值）。 */
const CORNER_RATIO = 0.2237;

/** 图标内容相对画布的内缩比例：留一圈透明边，和系统图标并列时不显得胖。 */
const INSET_RATIO = 0.055;

/** 海拔曲线的归一化控制点：x 与 y 都在 0–1，y 越小越高。 */
const PROFILE = [
  [0.0, 0.62],
  [0.14, 0.44],
  [0.26, 0.55],
  [0.4, 0.3],
  [0.54, 0.46],
  [0.68, 0.22],
  [0.82, 0.5],
  [1.0, 0.38],
];

/** 圆角矩形路径：不依赖 ctx.roundRect（旧版 canvas 包不一定有）。 */
function squirclePath(ctx, x, y, size, radius) {
  const r = Math.min(radius, size / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + size - r, y);
  ctx.arcTo(x + size, y, x + size, y + r, r);
  ctx.lineTo(x + size, y + size - r);
  ctx.arcTo(x + size, y + size, x + size - r, y + size, r);
  ctx.lineTo(x + r, y + size);
  ctx.arcTo(x, y + size, x, y + size - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/** 沿控制点画平滑曲线：用相邻点的中点做二次贝塞尔，避免折角。 */
function traceProfile(ctx, points) {
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let index = 1; index < points.length - 1; index += 1) {
    const [cx, cy] = points[index];
    const [nx, ny] = points[index + 1];
    ctx.quadraticCurveTo(cx, cy, (cx + nx) / 2, (cy + ny) / 2);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last[0], last[1]);
}

/**
 * 渲染指定边长的图标。
 * @param {number} size 边长（像素）
 * @returns {import('@napi-rs/canvas').Canvas}
 */
export function renderIcon(size) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');

  const inset = size * INSET_RATIO;
  const tile = size - inset * 2;
  const radius = tile * CORNER_RATIO;

  // 底板：左上偏亮的深色渐变，和编辑器面板同色系。
  squirclePath(ctx, inset, inset, tile, radius);
  const base = ctx.createLinearGradient(inset, inset, inset + tile, inset + tile);
  base.addColorStop(0, '#1b2836');
  base.addColorStop(0.55, '#121b26');
  base.addColorStop(1, '#0b1119');
  ctx.fillStyle = base;
  ctx.fill();

  // 细边高光：让图标在浅色桌面上也有轮廓。
  ctx.lineWidth = Math.max(1, size * 0.004);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.stroke();

  // 网格：编辑器画布的语言，极淡到只在 128 px 以上可见。
  ctx.save();
  squirclePath(ctx, inset, inset, tile, radius);
  ctx.clip();
  ctx.lineWidth = Math.max(0.5, size * 0.0018);
  ctx.strokeStyle = 'rgba(110, 200, 255, 0.07)';
  const step = tile / 6;
  for (let i = 1; i < 6; i += 1) {
    ctx.beginPath();
    ctx.moveTo(inset + step * i, inset);
    ctx.lineTo(inset + step * i, inset + tile);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(inset, inset + step * i);
    ctx.lineTo(inset + tile, inset + step * i);
    ctx.stroke();
  }
  ctx.restore();

  // 曲线坐标：把归一化点映射到内容区，留出左右与上下边距。
  const padX = tile * 0.16;
  const top = inset + tile * 0.2;
  const plotW = tile - padX * 2;
  const plotH = tile * 0.54;
  const points = PROFILE.map(([x, y]) => [inset + padX + x * plotW, top + y * plotH]);

  // 背后的柔和光晕：给曲线一点纵深，不用填充多边形（会在两端留下直边接缝）。
  const glow = ctx.createRadialGradient(
    inset + tile * 0.55, top + plotH * 0.62, tile * 0.02,
    inset + tile * 0.55, top + plotH * 0.62, tile * 0.46,
  );
  glow.addColorStop(0, 'rgba(110, 200, 255, 0.20)');
  glow.addColorStop(1, 'rgba(110, 200, 255, 0)');
  ctx.save();
  squirclePath(ctx, inset, inset, tile, radius);
  ctx.clip();
  ctx.fillStyle = glow;
  ctx.fillRect(inset, inset, tile, tile);
  ctx.restore();

  // 曲线本体：青 → 绿的渐变描边，圆头圆角。
  ctx.save();
  traceProfile(ctx, points);
  const line = ctx.createLinearGradient(points[0][0], 0, points[points.length - 1][0], 0);
  line.addColorStop(0, '#6ec8ff');
  line.addColorStop(1, '#9bd8b4');
  ctx.strokeStyle = line;
  ctx.lineWidth = Math.max(1.5, size * 0.042);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(110, 200, 255, 0.55)';
  ctx.shadowBlur = size * 0.05;
  ctx.stroke();
  ctx.restore();

  // 末端指针点：白色实心 + 青色光晕，暗示「当前帧」。
  const [endX, endY] = points[points.length - 1];
  ctx.save();
  ctx.beginPath();
  ctx.arc(endX, endY, size * 0.055, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(110, 200, 255, 0.28)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(endX, endY, size * 0.026, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();

  return canvas;
}

/** 生成一张 PNG Buffer（`toBuffer` 是同步的，`encode` 会返回 Promise）。 */
export function renderIconPng(size) {
  return renderIcon(size).toBuffer('image/png');
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const target = process.argv[2] ?? 'icon-preview.png';
  await writeFile(target, renderIconPng(1024));
  console.log(`已生成 ${target}（1024×1024）`);
}
