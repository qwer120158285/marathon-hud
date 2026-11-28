/**
 * HUD 有效区间（#39）真实出片：区间外只有源视频画面，区间内正常叠 HUD。
 *
 * 期望值来源：
 * - 区间由运动记录首个与末个采样点界定，首末点本身在区间内（GLOSSARY「HUD 有效区间」、Q21）；
 * - 本期没有淡入淡出配置，区间内 alpha 恒 1，所以区间内帧的 HUD 像素与今天逐像素同源；
 * - 成片帧数 = round(源视频实测时长 × fps)，与区间规则无关（ADR 0006：帧号是唯一时钟）；
 * - 抽帧用 `select=eq(n\,N)` 精确取第 N 帧，不用 `-ss` 近似 seek，避免取到邻帧；
 *   源视频是纯色，任何一帧画面都相同，因此 `fps` 滤镜的取帧相位不影响像素比对。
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
const VIDEO_FPS = 30;
const OUTPUT_FPS = 10;
const SECONDS = 2;
/** 帧数只由源视频实测时长与 fps 决定：round(2 × 10) = 20。 */
const TOTAL_FRAMES = 20;

/** 异步跑 CLI：`spawnSync` 会卡住事件循环，超时杀不掉子进程。 */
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

const TCX_BASE_MS = Date.parse('2026-11-15T11:44:02.000Z');

/**
 * 写一份可控时长的 TCX：`count` 个采样点、间隔 `stepMs`，速度恒定 4 m/s。
 *
 * 采样点的相对时间由解析器按「首点 = 0」换算，所以这里只用绝对时间戳表达区间。
 */
function writeTcx(dir, name, { count, stepMs }) {
  const points = Array.from({ length: count }, (_, index) => {
    const time = new Date(TCX_BASE_MS + index * stepMs).toISOString();
    const distance = (4 * index * stepMs) / 1000;
    return [
      '          <Trackpoint>',
      `            <Time>${time}</Time>`,
      '            <AltitudeMeters>20.0</AltitudeMeters>',
      `            <DistanceMeters>${distance.toFixed(1)}</DistanceMeters>`,
      `            <HeartRateBpm><Value>${140 + (index % 5)}</Value></HeartRateBpm>`,
      '            <RunCadence>88</RunCadence>',
      '            <Extensions><ns3:TPX><ns3:Speed>4.0</ns3:Speed></ns3:TPX></Extensions>',
      '          </Trackpoint>',
    ].join('\n');
  }).join('\n');

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"',
    '  xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">',
    '  <Activities>',
    '    <Activity Sport="Running">',
    `      <Id>${new Date(TCX_BASE_MS).toISOString()}</Id>`,
    `      <Lap StartTime="${new Date(TCX_BASE_MS).toISOString()}">`,
    `        <TotalTimeSeconds>${(count * stepMs) / 1000}</TotalTimeSeconds>`,
    `        <DistanceMeters>${(4 * count * stepMs) / 1000}</DistanceMeters>`,
    '        <Track>',
    points,
    '        </Track>',
    '      </Lap>',
    '    </Activity>',
    '  </Activities>',
    '</TrainingCenterDatabase>',
    '',
  ].join('\n');

  const file = path.join(dir, name);
  writeFileSync(file, xml);
  return file;
}

/** 临时工程：源视频 + TCX + project.json，`out/` 预先建好（CLI 不自动建目录）。 */
function makeProject({ videoPath, tcxPath, alignmentOffsetMs }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-interval-'));
  mkdirSync(path.join(dir, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = ['douyin-portrait'];
  // 实测时长才是出片依据；记录值只影响一条「已过期」提示，这里删掉保持输出干净。
  project.sourceVideo = { path: path.relative(dir, videoPath) };
  project.tcx = { path: path.relative(dir, tcxPath) };
  project.output = { path: './out/final.mp4', fps: OUTPUT_FPS, codec: 'libx264', pixFmt: 'yuv420p' };
  project.alignmentOffsetMs = alignmentOffsetMs;

  const projectPath = path.join(dir, 'project.json');
  writeFileSync(projectPath, JSON.stringify(project, null, 2));
  return { dir, projectPath, outputPath: path.join(dir, 'out/final.mp4') };
}

/** 精确抽第 `frame` 帧（按解码后的帧序号，不是按时间）。 */
function extractFrame(videoPath, frame, pngPath) {
  const result = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-i', videoPath,
    '-vf', `select=eq(n\\,${frame})`,
    '-frames:v', '1',
    pngPath,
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

/** 会落笔的组件矩形（布局由 shared/layout.js 决定，这里只用来判断「墨迹落在 HUD 里」）。 */
const HUD_RECTS = ['metrics', 'progress', 'route', 'weather'].map((id) => resolveComponentRect(
  readValidProject().layout.components.find((component) => component.id === id),
  PRESET,
));
const INFLATE = 8;

function withinHud(x, y) {
  return HUD_RECTS.some((rect) => x >= rect.x - INFLATE && x < rect.x + rect.width + INFLATE
    && y >= rect.y - INFLATE && y < rect.y + rect.height + INFLATE);
}

/**
 * 成片帧 vs 同位置的源视频帧：统计「被 HUD 改过的像素」。
 *
 * 纯色源视频 + 一次 H.264 往返，没有 HUD 的帧差异只有编码噪声；
 * 阈值 32/255 足以区分「叠了 HUD」与「只是重编码」（与 e2e-render.test.mjs 同一口径）。
 */
async function hudInk(finalPng, sourcePng) {
  const final = await readPixels(finalPng);
  const source = await readPixels(sourcePng);
  assert.equal(final.width, PRESET.width);
  assert.equal(final.height, PRESET.height);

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

/** 区间外帧必须与源视频画面一致：没有 HUD 墨迹，也没有整体偏移造成的差异。 */
async function assertSameAsSource(finalPng, sourcePng, label) {
  const { ink, inkOutsideHud, meanDelta } = await hudInk(finalPng, sourcePng);
  assert.equal(ink, 0, `${label}：区间外不该有 HUD 像素（${ink} px）`);
  assert.equal(inkOutsideHud, 0);
  assert.ok(meanDelta < 3, `${label}：与源视频平均差 ${meanDelta.toFixed(2)}/255，超出编码噪声`);
}

/** 区间内帧必须真的叠了 HUD，且不越出组件矩形。 */
async function assertHasHud(finalPng, sourcePng, label) {
  const { ink, inkOutsideHud } = await hudInk(finalPng, sourcePng);
  assert.ok(ink > 20000, `${label}：HUD 像素太少（${ink}），区间内应当正常合成`);
  assert.equal(inkOutsideHud, 0, `${label}：组件矩形外出现 ${inkOutsideHud} 个 HUD 像素`);
}

/** 逐帧抽图并比对：`checks` 是 `{ frame, hasHud, label }`。 */
async function checkFrames({ dir, outputPath, videoPath, checks }) {
  for (const { frame, hasHud, label } of checks) {
    const finalPng = path.join(dir, `final-${frame}.png`);
    const sourcePng = path.join(dir, `source-${frame}.png`);
    extractFrame(outputPath, frame, finalPng);
    // 源视频 30 fps、成片 10 fps：成片第 N 帧对应源视频约第 3N 帧；画面纯色，取哪帧都一样。
    extractFrame(videoPath, Math.min(frame * (VIDEO_FPS / OUTPUT_FPS), VIDEO_FPS * SECONDS - 1), sourcePng);
    if (hasHud) await assertHasHud(finalPng, sourcePng, label);
    else await assertSameAsSource(finalPng, sourcePng, label);
  }
}

/** 成片规格与区间规则无关：宽高 / 帧率 / 帧数 / 时长都与不启用区间时一致。 */
function assertFixedSpec(outputPath) {
  const probeResult = probe(outputPath);
  const video = probeResult.streams.find((stream) => stream.codec_type === 'video');
  assert.equal(video.width, PRESET.width);
  assert.equal(video.height, PRESET.height);
  assert.equal(video.pix_fmt, 'yuv420p');
  assert.equal(video.r_frame_rate, `${OUTPUT_FPS}/1`);
  assert.equal(Number(video.nb_read_frames), TOTAL_FRAMES, '帧数必须等于 round(时长 × fps)');
  assert.ok(
    Math.abs(Number(probeResult.format.duration) - SECONDS) < 0.15,
    `时长应为 ${SECONDS} s，实际 ${probeResult.format.duration}`,
  );
}

test('运动记录短于视频：首尾帧只有源视频画面，区间内正常叠 HUD', { timeout: 180000 }, async () => {
  const videoPath = makeVideo({
    key: 'interval-green',
    width: PRESET.width,
    height: PRESET.height,
    seconds: SECONDS,
    fps: VIDEO_FPS,
    color: '0x2E8B57',
  });

  // 区间 [0, 1000] ms；对齐偏移 -500 ms 让视频首尾都落在区间外：
  // 第 N 帧的 t = N/10 × 1000 − 500，所以 0–4 帧在区间前、5–15 帧在区间内、16–19 帧在区间后。
  const tcxDir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-interval-'));
  const shortTcx = writeTcx(tcxDir, 'short.tcx', { count: 11, stepMs: 100 });
  const { dir, projectPath, outputPath } = makeProject({
    videoPath,
    tcxPath: shortTcx,
    alignmentOffsetMs: -500,
  });

  try {
    const { code, stdout, stderr } = await runCliAsync(['--project', projectPath, '--preset', 'douyin-portrait']);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /帧数\s+20（/, '成片帧数只由时长与 fps 决定，与区间无关');

    assertFixedSpec(outputPath);

    await checkFrames({
      dir,
      outputPath,
      videoPath,
      checks: [
        { frame: 0, hasHud: false, label: '首帧（t=-500 ms，区间前）' },
        { frame: 4, hasHud: false, label: '首点前一帧（t=-100 ms）' },
        { frame: 5, hasHud: true, label: '首点（t=0 ms）' },
        { frame: 10, hasHud: true, label: '区间中段（t=500 ms）' },
        { frame: 15, hasHud: true, label: '末点（t=1000 ms）' },
        { frame: 16, hasHud: false, label: '末点后一帧（t=1100 ms）' },
        { frame: 19, hasHud: false, label: '尾帧（t=1400 ms，区间后）' },
      ],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tcxDir, { recursive: true, force: true });
  }
});

test('运动记录长于视频：整段视频都在区间内，每帧都有 HUD', { timeout: 180000 }, async () => {
  const videoPath = makeVideo({
    key: 'interval-green',
    width: PRESET.width,
    height: PRESET.height,
    seconds: SECONDS,
    fps: VIDEO_FPS,
    color: '0x2E8B57',
  });

  // 区间 [0, 5000] ms，对齐偏移 +2000 ms：视频落在 2000–3900 ms，整段在区间内。
  const tcxDir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-interval-'));
  const longTcx = writeTcx(tcxDir, 'long.tcx', { count: 51, stepMs: 100 });
  const { dir, projectPath, outputPath } = makeProject({
    videoPath,
    tcxPath: longTcx,
    alignmentOffsetMs: 2000,
  });

  try {
    const { code, stderr } = await runCliAsync(['--project', projectPath, '--preset', 'douyin-portrait']);
    assert.equal(code, 0, stderr);

    assertFixedSpec(outputPath);

    await checkFrames({
      dir,
      outputPath,
      videoPath,
      checks: [
        { frame: 0, hasHud: true, label: '首帧（t=2000 ms）' },
        { frame: 10, hasHud: true, label: '中间帧（t=3000 ms）' },
        { frame: 19, hasHud: true, label: '尾帧（t=3900 ms）' },
      ],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tcxDir, { recursive: true, force: true });
  }
});
