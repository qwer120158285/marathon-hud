// 一次性脚本：把候选样式直接渲成静态拼图（不进产品代码，用完即删）。
import { createCanvas, GlobalFonts, loadImage, Path2D } from '@napi-rs/canvas';
import fs from 'node:fs/promises';
import { readTcx } from './data/tcx.mjs';
import { buildMotion, motionAt } from './data/interpolate.mjs';
import { resolvePreset } from './shared/presets.js';
import { prepareStatic, drawFrame } from './shared/hud.js';

const OUT = 'docs/prototypes/assets';
await fs.mkdir(OUT, { recursive: true });

// ---------- 字体 ----------
for (const [face, alias] of [
  ['Regular', 'Inter'], ['Medium', 'Inter Medium'],
  ['SemiBold', 'Inter SemiBold'], ['Bold', 'Inter Bold'],
]) GlobalFonts.registerFromPath(`shared/fonts/Inter-${face}.ttf`, alias);
GlobalFonts.registerFromPath('/tmp/noto-sc-mock.ttf', 'Noto SC');

const F = { r: 'Inter', m: 'Inter Medium', s: 'Inter SemiBold', b: 'Inter Bold' };
const C = {
  fill: 'rgba(8,14,24,0.76)', stroke: 'rgba(255,255,255,0.20)',
  value: '#FFFFFF', label: '#A8B7C9',
};

// ---------- 数据与底图 ----------
const project = JSON.parse(await fs.readFile('project.json', 'utf8'));
const activity = await readTcx(project.tcx.path);
const motion = buildMotion(activity.samples, { kmMarkers: [] });
const preset = resolvePreset('douyin-portrait');
const T_MS = 900000;
const metrics = { ...motionAt(motion, T_MS), availability: motion.availability };

const overlay = createCanvas(1080, 1920);
const layer = createCanvas(1080, 1920);
const plan = prepareStatic(layer.getContext('2d'), {
  preset,
  components: project.layout.components.filter((c) => c.id !== 'weather'),
  metrics,
  activity,
  weatherSnapshot: project.weatherSnapshot,
  timezone: project.timezone,
});
drawFrame(overlay.getContext('2d'), { preset, metrics, static: plan });
await fs.writeFile('/tmp/hud-overlay.png', overlay.toBuffer('image/png'));

const frameImg = await loadImage('/tmp/mock-frame.jpg');
const overlayImg = await loadImage('/tmp/hud-overlay.png');

// ---------- 画布工具 ----------
const scene = createCanvas(1080, 1920);
const cx = scene.getContext('2d');

function rounded(x, y, w, h, r) {
  cx.beginPath();
  cx.moveTo(x + r, y);
  cx.arcTo(x + w, y, x + w, y + h, r);
  cx.arcTo(x + w, y + h, x, y + h, r);
  cx.arcTo(x, y + h, x, y, r);
  cx.arcTo(x, y, x + w, y, r);
  cx.closePath();
}
function card(x, y, w, h, padX, padY) {
  cx.save();
  rounded(x, y, w, h, 20);
  cx.fillStyle = C.fill;
  cx.fill();
  cx.lineWidth = 2;
  cx.strokeStyle = C.stroke;
  cx.stroke();
  cx.restore();
}
function text(str, x, y, font, color, align = 'left') {
  cx.save();
  cx.font = font;
  cx.fillStyle = color;
  cx.textAlign = align;
  cx.textBaseline = 'top';
  cx.fillText(str, x, y);
  cx.restore();
}

// 图标：SVG path 直接交给 Path2D，和最终实现同一套轮廓
const P = {
  cloud: 'M7.2 18.2h9.9a3.55 3.55 0 0 0 .35-7.08A5.05 5.05 0 0 0 7.35 10.4 3.95 3.95 0 0 0 7.2 18.2Z',
  cloudTight: 'M7.2 15.2h9.9a3.55 3.55 0 0 0 .35-7.08A5.05 5.05 0 0 0 7.35 7.4 3.95 3.95 0 0 0 7.2 15.2Z',
  drops1: 'M9.2 18.4l-.8 1.6M13 18.4l-.8 1.6M16.8 18.4l-.8 1.6',
  drops2: 'M9.4 18l-1.2 2.6M13.2 18l-1.2 2.6M17 18l-1.2 2.6',
  drops3: 'M8.6 17.2l-1.6 3.4M12.4 17.2l-1.6 3.4M16.2 17.2l-1.6 3.4M19.6 17.2l-1.6 3.4',
  fogLines: 'M4 17h16M6.5 20.4h11',
  snow: 'M9.4 18.2v2.4M8.2 19.4h2.4M13.2 18.2v2.4M12 19.4h2.4M17 18.2v2.4M15.8 19.4h2.4',
  bolt: 'M13.4 16.6l-2.2 3.4h2.6l-1.4 3',
  sun: 'M12 7.9a4.1 4.1 0 1 1 0 8.2 4.1 4.1 0 0 1 0-8.2M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4L17 7M7 17l-1.6 1.6',
  sunSmall: 'M8.6 5.1a3.1 3.1 0 1 1 0 6.2 3.1 3.1 0 0 1 0-6.2M8.6 2.6v1.7M3 8.2H1.4M4.6 4.2L3.4 3M12.6 4.2l1.2-1.2',
  cloudShift: 'M10.4 19.4h8.2a3.05 3.05 0 0 0 .3-6.08A4.34 4.34 0 0 0 10.7 12.6 3.4 3.4 0 0 0 10.4 19.4Z',
  cloudUpper: 'M9.6 14.6h8.1a2.95 2.95 0 0 0 .28-5.88A4.25 4.25 0 0 0 9.9 8.3 3.3 3.3 0 0 0 9.6 14.6Z',
  cloudLower: 'M6.4 19.6h9.3a3.15 3.15 0 0 0 .3-6.28 4.55 4.55 0 0 0-8.65-1.1A3.55 3.55 0 0 0 6.4 19.6Z',
};

function iconBox(kind, x, y, size, color = '#FFFFFF', style = 'line') {
  const k = size / 24;
  cx.save();
  cx.translate(x, y);
  cx.scale(k, k);
  cx.strokeStyle = color;
  cx.fillStyle = color;
  cx.lineWidth = 1.75;
  cx.lineCap = 'round';
  cx.lineJoin = 'round';
  const stroke = (d) => cx.stroke(new Path2D(d));
  const fill = (d) => cx.fill(new Path2D(d));
  switch (kind) {
    case 'clear':
      if (style === 'fill') { fill(P.sun); cx.fillStyle = color; } else stroke(P.sun);
      break;
    case 'partly':
      if (style === 'fill') { fill(P.sunSmall); fill(P.cloudShift); } else { stroke(P.sunSmall); stroke(P.cloudShift); }
      break;
    case 'overcast':
      if (style === 'fill') { cx.globalAlpha = 0.45; fill(P.cloudUpper); cx.globalAlpha = 1; fill(P.cloudLower); }
      else { stroke(P.cloudUpper); stroke(P.cloudLower); }
      break;
    case 'fog':
      if (style === 'fill') { fill(P.cloudUpper); } else stroke(P.cloudUpper);
      cx.lineWidth = 2.1; stroke(P.fogLines);
      break;
    case 'drizzle':
      if (style === 'fill') fill(P.cloudTight); else stroke(P.cloudTight);
      cx.lineWidth = 2.1; stroke(P.drops1);
      break;
    case 'rain':
      if (style === 'fill') fill(P.cloudTight); else stroke(P.cloudTight);
      cx.lineWidth = 2.1; stroke(P.drops2);
      break;
    case 'heavy':
      if (style === 'fill') fill(P.cloudTight); else stroke(P.cloudTight);
      cx.lineWidth = 2.3; stroke(P.drops3);
      break;
    case 'snow':
      if (style === 'fill') fill(P.cloudTight); else stroke(P.cloudTight);
      cx.lineWidth = 1.9; stroke(P.snow);
      break;
    case 'thunder':
      if (style === 'fill') { fill(P.cloudTight); cx.lineWidth = 2.1; } else stroke(P.cloudTight);
      stroke(P.bolt);
      break;
    default: break;
  }
  cx.restore();
}

// ---------- 卡片内容 ----------
const DATE = '2026-11-24';
const TIME = '15:16:46';
const ELAPSED = '00:15:00';
const PLACE_ZH = '扬州';
const PLACE_EN = 'YANGZHOU';

function weatherCard(variant) {
  const x = 80; const y = 960; const w = 280; const h = 200;
  card(x, y, w, h, 22, 18);
  const left = x + 22;
  const right = x + w - 22;
  const top = y + 18;

  if (variant === 'W3') {
    iconBox('drizzle', left, top + 1, 24);
    text('WEATHER', left + 30, top + 4, `600 17px ${F.s}`, C.label);
  } else {
    text('WEATHER', left, top + 4, `600 17px ${F.s}`, C.label);
  }
  text(PLACE_ZH, right, top + 6, `500 16px Noto SC`, C.label, 'right');

  if (variant === 'W1') {
    iconBox('drizzle', left, top + 36, 34);
    text('22', left + 44, top + 30, `700 46px ${F.b}`, C.value);
    text('°C', left + 44 + 58, top + 56, `500 15px ${F.m}`, C.label);
    text('DRIZZLE · 89% · 0.1 MM', left, top + 92, `500 15px ${F.m}`, C.label);
  } else if (variant === 'W2') {
    text('22', left, top + 30, `700 46px ${F.b}`, C.value);
    text('°C', left + 58, top + 56, `500 15px ${F.m}`, C.label);
    text('DRIZZLE', left + 94, top + 56, `500 15px ${F.m}`, C.label);
    iconBox('drizzle', right - 44, top + 32, 44, C.label);
    text('89% · 0.1 MM', left, top + 100, `500 15px ${F.m}`, C.label);
  } else if (variant === 'W3') {
    text('22', left, top + 32, `700 46px ${F.b}`, C.value);
    text('°C', left + 58, top + 58, `500 15px ${F.m}`, C.label);
    text('DRIZZLE', left + 94, top + 58, `500 15px ${F.m}`, C.label);
    text('89% · 0.1 MM', left, top + 100, `500 15px ${F.m}`, C.label);
  } else if (variant === 'W4') {
    text('22', left, top + 30, `700 46px ${F.b}`, C.value);
    text('°C', left + 58, top + 56, `500 15px ${F.m}`, C.label);
    text('DRIZZLE', left + 94, top + 56, `500 15px ${F.m}`, C.label);
    text('89% · 0.1 MM', left, top + 100, `500 15px ${F.m}`, C.label);
  } else if (variant === 'L1' || variant === 'L2') {
    iconBox('drizzle', left, top + 36, 34);
    text('22', left + 44, top + 30, `700 46px ${F.b}`, C.value);
    text('°C', left + 44 + 58, top + 56, `500 15px ${F.m}`, C.label);
    text('DRIZZLE · 89% · 0.1 MM', left, top + 92, `500 15px ${F.m}`, C.label);
  }
}

function weatherCardEn() {
  const x = 80; const y = 960; const w = 280; const h = 200;
  card(x, y, w, h, 22, 18);
  const left = x + 22; const right = x + w - 22; const top = y + 18;
  text('WEATHER', left, top + 4, `600 17px ${F.s}`, C.label);
  text(PLACE_EN, right, top + 6, `600 15px ${F.s}`, C.label, 'right');
  iconBox('drizzle', left, top + 36, 34);
  text('22', left + 44, top + 30, `700 46px ${F.b}`, C.value);
  text('°C', left + 44 + 58, top + 56, `500 15px ${F.m}`, C.label);
  text('DRIZZLE · 89% · 0.1 MM', left, top + 92, `500 15px ${F.m}`, C.label);
}

function timeCard(variant) {
  const right = 1016;
  if (variant === 'V1') {
    const x = right - 400; const y = 280; const w = 400; const h = 120;
    card(x, y, w, h, 22, 12);
    const l = x + 22; const r = x + w - 22; const t = y + 12;
    text('CLOCK', l, t + 6, `600 15px ${F.s}`, C.label);
    text(`${DATE} ${TIME}`, r, t + 4, `600 22px ${F.s}`, C.value, 'right');
    text('ELAPSED', l, t + 51, `600 15px ${F.s}`, C.label);
    text(ELAPSED, r, t + 49, `600 22px ${F.s}`, C.value, 'right');
  } else if (variant === 'V2') {
    const x = right - 400; const y = 280; const w = 400; const h = 176;
    card(x, y, w, h, 22, 12);
    const l = x + 22; const r = x + w - 22; const t = y + 12;
    const rows = [['DATE', DATE], ['CLOCK', TIME], ['ELAPSED', ELAPSED]];
    rows.forEach(([label, value], i) => {
      text(label, l, t + 10 + i * 54, `600 15px ${F.s}`, C.label);
      text(value, r, t + 6 + i * 54, `700 34px ${F.b}`, C.value, 'right');
    });
  } else if (variant === 'V3') {
    const x = right - 480; const y = 280; const w = 480; const h = 108;
    card(x, y, w, h, 22, 12);
    const l = x + 22; const r = x + w - 22; const t = y + 12;
    text(`${DATE}    ${TIME}`, l, t + 8, `700 34px ${F.b}`, C.value);
    text('ELAPSED', l, t + 62, `600 15px ${F.s}`, C.label);
    text(ELAPSED, r, t + 60, `600 17px ${F.s}`, C.value, 'right');
  } else if (variant === 'V4') {
    const x = right - 400; const y = 280; const w = 400; const h = 148;
    card(x, y, w, h, 22, 12);
    const l = x + 22; const r = x + w - 22; const t = y + 12;
    text(DATE, l, t + 8, `600 17px ${F.s}`, C.label);
    text(TIME, l, t + 32, `700 46px ${F.b}`, C.value);
    text('ELAPSED', l, t + 100, `600 15px ${F.s}`, C.label);
    text(ELAPSED, r, t + 98, `600 17px ${F.s}`, C.value, 'right');
  }
}

function base() {
  cx.clearRect(0, 0, 1080, 1920);
  cx.drawImage(frameImg, 0, 0, 1080, 1920);
  cx.drawImage(overlayImg, 0, 0, 1080, 1920);
}

// ---------- 拼图 A：时间卡 ----------
function sheetA() {
  const PW = 340; const PH = 604; const GAP = 20; const M = 24; const LABEL = 30;
  const sheet = createCanvas(M * 2 + PW * 4 + GAP * 3, M * 2 + LABEL + PH);
  const s = sheet.getContext('2d');
  s.fillStyle = '#0d1117';
  s.fillRect(0, 0, sheet.width, sheet.height);
  const names = ['V1', 'V2', 'V3', 'V4'];
  names.forEach((name, i) => {
    base();
    timeCard(name);
    weatherCard('W1');
    const dx = M + i * (PW + GAP);
    s.drawImage(scene, 0, 0, 1080, 1920, dx, M + LABEL, PW, PH);
    s.font = `700 15px ${F.b}`;
    s.fillStyle = '#e6edf3';
    s.textBaseline = 'top';
    s.fillText(name, dx, M);
  });
  return sheet;
}

// ---------- 拼图 B：天气卡放大 ----------
function sheetB() {
  const CW = 560; const CH = 400; const GAP = 20; const M = 24; const LABEL = 30;
  const cols = 2; const rows = 3;
  const sheet = createCanvas(M * 2 + CW * cols + GAP, M * 2 + rows * (CH + LABEL) + GAP * 2);
  const s = sheet.getContext('2d');
  s.fillStyle = '#0d1117';
  s.fillRect(0, 0, sheet.width, sheet.height);
  const cells = ['W1', 'W2', 'W3', 'W4', 'L1', 'L2'];
  cells.forEach((name, i) => {
    base();
    if (name === 'L2') weatherCardEn(); else weatherCard(name);
    const col = i % cols; const row = Math.floor(i / cols);
    const dx = M + col * (CW + GAP);
    const dy = M + row * (CH + LABEL + GAP);
    s.drawImage(scene, 80, 960, 280, 200, dx, dy + LABEL, CW, CH);
    s.font = `700 15px ${F.b}`;
    s.fillStyle = '#e6edf3';
    s.textBaseline = 'top';
    s.fillText(name === 'L1' ? 'L1  汉字' : name === 'L2' ? 'L2  拉丁' : name, dx, dy);
  });
  return sheet;
}

// ---------- 拼图 C：图标库 ----------
function sheetC() {
  const CW = 150; const CH = 116; const M = 24;
  const items = [
    ['CLEAR', 'clear', '0'], ['PARTLY', 'partly', '1-2'], ['OVERCAST', 'overcast', '3'],
    ['FOG', 'fog', '45/48'], ['DRIZZLE', 'drizzle', '51-57'], ['RAIN', 'rain', '61-67'],
    ['HEAVY', 'heavy', '65/82'], ['SNOW', 'snow', '71-86'], ['THUNDER', 'thunder', '95-99'],
  ];
  const sheet = createCanvas(M * 2 + CW * 5, M * 2 + CH * 2);
  const s = sheet.getContext('2d');
  s.fillStyle = '#0d1117';
  s.fillRect(0, 0, sheet.width, sheet.height);
  items.forEach(([name, kind, code], i) => {
    const col = i % 5; const row = Math.floor(i / 5);
    const bx = M + col * CW; const by = M + row * CH;
    s.save(); s.translate(bx, by);
    rounded(4, 4, CW - 12, CH - 12, 10);
    s.fillStyle = '#161b22'; s.fill();
    s.strokeStyle = '#262d38'; s.lineWidth = 1; s.stroke();
    s.restore();
    const k = scene.getContext('2d');
    // 直接在 sheet 上画图标：临时借用 cx 的绘制函数不可行，这里内联重绘
    drawIconOn(s, kind, bx + 30, by + 22, 38, '#FFFFFF', 'line');
    drawIconOn(s, kind, bx + 82, by + 22, 38, '#A8B7C9', 'fill');
    s.font = `700 12px ${F.b}`; s.fillStyle = '#e6edf3'; s.textAlign = 'center'; s.textBaseline = 'top';
    s.fillText(name, bx + (CW - 12) / 2, by + 76);
    s.font = `500 11px ${F.m}`; s.fillStyle = '#8b949e';
    s.fillText(code, bx + (CW - 12) / 2, by + 92);
  });
  return sheet;
}

// 图标绘制与 iconBox 同源，只是目标上下文不同
function drawIconOn(ctx, kind, x, y, size, color, style) {
  const k = size / 24;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(k, k);
  ctx.strokeStyle = color; ctx.fillStyle = color;
  ctx.lineWidth = 1.75; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const stroke = (d) => ctx.stroke(new Path2D(d));
  const fill = (d) => ctx.fill(new Path2D(d));
  switch (kind) {
    case 'clear': style === 'fill' ? fill(P.sun) : stroke(P.sun); break;
    case 'partly': style === 'fill' ? (fill(P.sunSmall), fill(P.cloudShift)) : (stroke(P.sunSmall), stroke(P.cloudShift)); break;
    case 'overcast': style === 'fill' ? (ctx.globalAlpha = 0.45, fill(P.cloudUpper), ctx.globalAlpha = 1, fill(P.cloudLower)) : (stroke(P.cloudUpper), stroke(P.cloudLower)); break;
    case 'fog': style === 'fill' ? fill(P.cloudUpper) : stroke(P.cloudUpper); ctx.lineWidth = 2.1; stroke(P.fogLines); break;
    case 'drizzle': style === 'fill' ? fill(P.cloudTight) : stroke(P.cloudTight); ctx.lineWidth = 2.1; stroke(P.drops1); break;
    case 'rain': style === 'fill' ? fill(P.cloudTight) : stroke(P.cloudTight); ctx.lineWidth = 2.1; stroke(P.drops2); break;
    case 'heavy': style === 'fill' ? fill(P.cloudTight) : stroke(P.cloudTight); ctx.lineWidth = 2.3; stroke(P.drops3); break;
    case 'snow': style === 'fill' ? fill(P.cloudTight) : stroke(P.cloudTight); ctx.lineWidth = 1.9; stroke(P.snow); break;
    case 'thunder': style === 'fill' ? (fill(P.cloudTight), ctx.lineWidth = 2.1) : stroke(P.cloudTight); stroke(P.bolt); break;
    default: break;
  }
  ctx.restore();
}

const a = sheetA();
const b = sheetB();
const c = sheetC();
await fs.writeFile(`${OUT}/time-styles.jpg`, a.toBuffer('image/jpeg', 88));
await fs.writeFile(`${OUT}/weather-styles.jpg`, b.toBuffer('image/jpeg', 90));
await fs.writeFile(`${OUT}/weather-icons.jpg`, c.toBuffer('image/jpeg', 92));
console.log('ok', [a.width, b.width, c.width]);
