/**
 * 淡入淡出（#40）真实出片：两端同时启用、时长 200 ms、fps = 10，逐帧验证 HUD alpha。
 *
 * 场景（时间轴映射 t = 帧号 / fps × 1000 + alignmentOffsetMs，ADR-0006）：
 * - TCX 17 个采样点、间隔 100 ms → HUD 有效区间 [0, 1600] ms；
 * - 对齐偏移 −200 ms，于是第 n 帧的 t = 100n − 200：第 2 帧 t=0（区间起点）、第 16 帧 t=1400、
 *   第 18 帧 t=1600（区间终点）、第 19 帧 t=1700（区间外）；
 * - 淡入 200 ms：t=0 → alpha 0，t=100 → 0.5，t≥200 → 1；
 * - 淡出 200 ms：t=1400 → alpha 1，t=1500 → 0.5，t=1600（区间终点）→ alpha 0；
 * - 区间外（t=−200 / −100 / 1700）alpha 0，与区间端点的透明效果一致。
 *
 * 期望值来源：
 * - GLOSSARY「淡入淡出」：只作用于 HUD alpha，源视频画面不受影响；区间外始终完全透明；
 * - 半透明帧是「HUD 帧按 alpha 与源画面混合」：像素应落在源色与全 HUD 色之间（线性 alpha）；
 * - 抽帧用 `select=eq(n\,N)` 精确取帧，不用近似 seek；源视频纯色，取哪一帧源画面都一样。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadImage, createCanvas } from '@napi-rs/canvas';

import { CLI_PATH, REPO_ROOT, readValidProject } from './helpers/cli.mjs';
import { makeVideo } from './helpers/video.mjs';
import { resolveComponentRect } from '../shared/layout.js';
import { resolvePreset } from '../shared/presets.js';

const PRESET = resolvePreset('douyin-portrait');
const SOURCE_FPS = 30;
const OUTPUT_FPS = 10;
const SECONDS = 2;
/** 帧数只由源视频实测时长与 fps 决定：round(2 × 10) = 20。 */
const TOTAL_FRAMES = 20;
const ALIGNMENT_OFFSET_MS = -200;
/** 两端各 200 ms；区间半长 800 ms，不触发截断。 */
const FADE_MS = 200;

const TCX_BASE_MS = Date.parse('2026-11-15T11:44:02.000Z');

function runCliAsync(args, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI 超过 ${timeoutMs} ms 未结束\n${stderr.slice(-2000)}`));
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 写一份可控时长的 TCX：`count` 个采样点、间隔 `stepMs`，速度恒定 4 m/s。 */
function writeTcx(dir, { count, stepMs }) {
  const points = Array.from({ length: count }, (_, index) => {
    const time = new Date(TCX_BASE_MS + index * stepMs).toISOString();
    const distance = (4 * index * stepMs) / 1000;
    return [
      '          <Trackpoint>',
      `            <Time>${time}</Time>`,
      '            <AltitudeMeters>20.0</AltitudeMeters>',
      `            <DistanceMeters>${distance.toFixed(1)}</DistanceMeters>`,
      '            <HeartRateBpm><Value>140</Value></HeartRateBpm>',
      '            <RunCadence>88</RunCadence>',
      '          </Trackpoint>',
    ].join('\n');
  }).join('\n');

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">',
    '  <Activities>',
    '    <Activity Sport="Running">',
    `      <Id>${new Date(TCX_BASE_MS).toISOString()}</Id>`,
    `      <Lap StartTime="${new Date(TCX_BASE_MS).toISOString()}">`,
    `        <TotalTimeSeconds>${((count - 1) * stepMs) / 1000}</TotalTimeSeconds>`,
    `        <DistanceMeters>${(4 * (count - 1) * stepMs) / 1000}</DistanceMeters>`,
    '        <Track>',
    points,
    '        </Track>',
    '      </Lap>',
    '    </Activity>',
    '  </Activities>',
    '</TrainingCenterDatabase>',
    '',
  ].join('\n');

  const file = path.join(dir, 'fade.tcx');
  writeFileSync(file, xml);
  return file;
}

function makeProject({ videoPath, tcxPath }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-fade-'));
  mkdirSync(path.join(dir, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = ['douyin-portrait'];
  project.sourceVideo = { path: path.relative(dir, videoPath) };
  project.tcx = { path: path.relative(dir, tcxPath) };
  project.output = { path: './out/final.mp4', fps: OUTPUT_FPS, codec: 'libx264', pixFmt: 'yuv420p' };
  project.alignmentOffsetMs = ALIGNMENT_OFFSET_MS;
  project.fade = {
    in: { enabled: true, ms: FADE_MS },
    out: { enabled: true, ms: FADE_MS },
  };

  const projectPath = path.join(dir, 'project.json');
  writeFileSync(projectPath, JSON.stringify(project, null, 2));
  return { dir, projectPath, outputPath: path.join(dir, 'out/final.mp4') };
}

/** 精确抽第 `frame` 帧（按解码后的帧序号，不是按时间）。 */
function extractFrame(videoPath, frame, pngPath) {
  const result = spawnSync('ffmpeg', [
    '-v', 'error', '-y', '-i', videoPath,
    '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', pngPath,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `抽第 ${frame} 帧失败：${result.stderr}`);
}

async function readPixels(pngPath) {
  const image = await loadImage(readFileSync(pngPath));
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  return { width: image.width, height: image.height, data };
}

function probe(filePath) {
  const result = spawnSync('ffprobe', [
    '-v', 'error', '-count_frames',
    '-show_streams', '-show_format', '-print_format', 'json', filePath,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const HUD_RECTS = ['metrics', 'progress', 'route', 'weather'].map((id) => resolveComponentRect(
  readValidProject().layout.components.find((component) => component.id === id),
  PRESET,
));
const INFLATE = 8;

function withinHud(x, y) {
  return HUD_RECTS.some((rect) => x >= rect.x - INFLATE && x < rect.x + rect.width + INFLATE
    && y >= rect.y - INFLATE && y < rect.y + rect.height + INFLATE);
}

/** 成片 vs 源画面的逐像素最大通道差：统计被 HUD 改过的像素（阈值 32/255 = 编码噪声之上）。 */
function compare(final, source) {
  let ink = 0;
  let inkOutsideHud = 0;
  let meanDelta = 0;
  for (let y = 0; y < final.height; y += 1) {
    for (let x = 0; x < final.width; x += 1) {
      const offset = (y * final.width + x) * 4;
      const delta = Math.max(
        Math.abs(final.data[offset] - source.data[offset]),
        Math.abs(final.data[offset + 1] - source.data[offset + 1]),
        Math.abs(final.data[offset + 2] - source.data[offset + 2]),
      );
      meanDelta += delta;
      if (delta > 32) {
        ink += 1;
        if (!withinHud(x, y)) inkOutsideHud += 1;
      }
    }
  }
  return { ink, inkOutsideHud, meanDelta: meanDelta / (final.width * final.height) };
}

/**
 * 半透明帧：HUD 墨迹确实存在，但强度明显低于全不透明帧，且每个像素落在源色与全 HUD 色之间。
 *
 * 判定「全 HUD 像素」用中段帧（alpha 1）与源画面差值 > 80 的像素；
 * 半透明帧的这些像素应位于两者之间（留 10/255 容差覆盖 H.264 往返误差）。
 */
function assertHalfAlpha({ source, semi, full }) {
  // 半透明帧与源画面确有差异：不是「没画」。
  const semiVsSource = compare(semi, source);
  assert.ok(semiVsSource.ink > 20000, `半透明帧 HUD 像素太少（${semiVsSource.ink}）`);
  assert.equal(semiVsSource.inkOutsideHud, 0, 'HUD 像素必须落在组件矩形内');

  let candidates = 0;
  let between = 0;
  for (let offset = 0; offset < full.data.length; offset += 4) {
    const deltaFull = Math.max(
      Math.abs(full.data[offset] - source.data[offset]),
      Math.abs(full.data[offset + 1] - source.data[offset + 1]),
      Math.abs(full.data[offset + 2] - source.data[offset + 2]),
    );
    if (deltaFull <= 80) continue;
    candidates += 1;

    let inside = 0;
    for (let channel = 0; channel < 3; channel += 1) {
      const low = Math.min(source.data[offset + channel], full.data[offset + channel]);
      const high = Math.max(source.data[offset + channel], full.data[offset + channel]);
      if (semi.data[offset + channel] >= low + 10 && semi.data[offset + channel] <= high - 10) {
        inside += 1;
      }
    }
    if (inside >= 2) between += 1;
  }

  assert.ok(candidates > 20000, `中段帧的强 HUD 像素太少（${candidates}），无法判断半透明`);
  const ratio = between / candidates;
  assert.ok(ratio > 0.8, `只有 ${(ratio * 100).toFixed(1)}% 的 HUD 像素落在源色与全 HUD 色之间`);
}

test('两端 200 ms 淡入淡出：起点/终点无 HUD、1/4 段半透明、中段全 HUD', { timeout: 180000 }, async () => {
  const videoPath = makeVideo({
    key: 'fade-green', width: PRESET.width, height: PRESET.height, seconds: SECONDS,
    fps: SOURCE_FPS, color: '0x2E8B57',
  });

  const tcxDir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-fade-tcx-'));
  // 17 个点、间隔 100 ms → 有效区间 [0, 1600] ms；配合 −200 ms 偏移得到 20 帧里 2–18 帧在区间内。
  const tcxPath = writeTcx(tcxDir, { count: 17, stepMs: 100 });
  const { dir, projectPath, outputPath } = makeProject({ videoPath, tcxPath });

  try {
    const { code, stdout, stderr } = await runCliAsync([
      '--project', projectPath, '--preset', 'douyin-portrait',
    ]);
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(stderr, /截断/, '200 ms 未超过半区间，不该有截断提示');
    assert.match(stdout, /帧数\s+20（/, '成片帧数与淡入淡出无关');
    assert.match(stdout, /淡入淡出\s+淡入 200 ms，淡出 200 ms/);

    const video = probe(outputPath).streams.find((stream) => stream.codec_type === 'video');
    assert.equal(video.width, PRESET.width);
    assert.equal(video.height, PRESET.height);
    assert.equal(video.r_frame_rate, `${OUTPUT_FPS}/1`);
    assert.equal(Number(video.nb_read_frames), TOTAL_FRAMES);

    const pixelsOf = async (frame, name, fromOutput) => {
      const png = path.join(dir, `${name}-${frame}.png`);
      if (fromOutput) {
        extractFrame(outputPath, frame, png);
      } else {
        // 源视频纯色：任一帧内容相同，取第 0 帧即可。
        extractFrame(videoPath, 0, png);
      }
      return readPixels(png);
    };

    const source = await pixelsOf(0, 'source', false);

    // 区间起点（t=0）、区间终点（t=1600）与区间外（t=1700）：alpha 0，输出与源画面一致。
    for (const [frame, label] of [[2, '区间起点 t=0'], [18, '区间终点 t=1600'], [19, '区间外 t=1700']]) {
      const final = await pixelsOf(frame, 'final', true);
      const { ink, inkOutsideHud, meanDelta } = compare(final, source);
      assert.equal(ink, 0, `${label}：不该有 HUD 像素（${ink} px）`);
      assert.equal(inkOutsideHud, 0);
      assert.ok(meanDelta < 3, `${label}：与源视频平均差 ${meanDelta.toFixed(2)}/255，超出编码噪声`);
    }

    // 中段（t=600）：alpha 1，全 HUD。
    const mid = await pixelsOf(8, 'final', true);
    const midVsSource = compare(mid, source);
    assert.ok(midVsSource.ink > 20000, `中段 HUD 像素太少（${midVsSource.ink}）`);
    assert.equal(midVsSource.inkOutsideHud, 0);

    // 淡入 1/4 处（t=100，第 3 帧）与淡出 1/4 处（t=1500，第 17 帧）：系数 100/200 = 0.5，与源画面混合。
    const semiIn = await pixelsOf(3, 'final', true);
    assertHalfAlpha({ source, semi: semiIn, full: mid });
    const semiOut = await pixelsOf(17, 'final', true);
    assertHalfAlpha({ source, semi: semiOut, full: mid });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tcxDir, { recursive: true, force: true });
  }
});
