// 产品形态暂停验证比对：ffprobe 元数据 + 同帧号抽帧 + ADR-0001 口径像素比对 + 报告比对。
// 用法：node tests/spikes/pause-product/compare.mjs（先跑 run.mjs control 与 run.mjs paused）
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHash } from 'node:crypto';
import { readFileSync as readBytes } from 'node:fs';

import {
  CRITICAL_MAX_DIFF_RATIO, FULL_MAX_DIFF_RATIO, compareRgba, criticalRegionsFor, decodePng,
} from '../../golden-compare.mjs';

const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = process.env.SPIKE_RESULTS || path.join(SPIKE_DIR, 'results');
const SAMPLE_FRAMES = [0, 99, 100, 101, 149, 150, 151, 249, 250, 251, 299];

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function probe(file) {
  const json = JSON.parse(run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_frames,sample_aspect_ratio,display_aspect_ratio,duration',
    '-show_entries', 'format=duration,size',
    '-of', 'json', file,
  ]));
  return { stream: json.streams[0], format: json.format };
}

// 抽帧 PNG 体积大（每张约 2 MB），只作中间产物放在成片旁边的临时目录，不入库。
function extractFrames(file, tag) {
  const dir = path.join(path.dirname(file), 'compare-frames', tag);
  mkdirSync(dir, { recursive: true });
  const filter = `select=${SAMPLE_FRAMES.map((n) => `eq(n\\,${n})`).join('+')}`;
  run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', file,
    '-vf', filter, '-vsync', '0', '-start_number', '0',
    path.join(dir, 'f-%03d.png'),
  ]);
  return readdirSync(dir).filter((name) => name.endsWith('.png')).sort()
    .map((name) => path.join(dir, name));
}

/** 全像素最大通道偏差：ADR-0001 只按 >8 计差异像素，这里额外给出连续值便于复核。 */
function rawDiff(a, b) {
  let max = 0;
  let differing = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    let pixel = 0;
    for (let channel = 0; channel < 4; channel += 1) {
      const delta = Math.abs(a.data[i + channel] - b.data[i + channel]);
      if (delta > pixel) pixel = delta;
    }
    if (pixel > max) max = pixel;
    if (pixel > 8) differing += 1;
  }
  return { maxChannelDiff: max, differingPixels: differing, ratio: differing / (a.width * a.height) };
}

const normalizeReport = (text, result) => String(text ?? '')
  .replaceAll(result.workspace, '<WORK>')
  .replace(/control\.mp4/g, 'OUTPUT.mp4')
  .replace(/paused\.mp4/g, 'OUTPUT.mp4')
  .replace(/\d+(\.\d+)?\s*(s|ms)\b/g, 'T');

const sha256Of = (file) => createHash('sha256').update(readBytes(file)).digest('hex');

const controlResult = JSON.parse(readFileSync(path.join(RESULTS_DIR, 'control.json'), 'utf8'));
const pausedResult = JSON.parse(readFileSync(path.join(RESULTS_DIR, 'paused.json'), 'utf8'));
const controlFile = controlResult.output.path;
const pausedFile = pausedResult.output.path;
if (!existsSync(controlFile) || !existsSync(pausedFile)) {
  throw new Error(`成片缺失：${controlFile} / ${pausedFile}`);
}

const controlProbe = probe(controlFile);
const pausedProbe = probe(pausedFile);

const regions = criticalRegionsFor({ presetId: 'douyin-portrait' });
const controlFrames = extractFrames(controlFile, 'control');
const pausedFrames = extractFrames(pausedFile, 'paused');
if (controlFrames.length !== SAMPLE_FRAMES.length || pausedFrames.length !== SAMPLE_FRAMES.length) {
  throw new Error(`抽帧数量不符：control=${controlFrames.length} paused=${pausedFrames.length} 期望=${SAMPLE_FRAMES.length}`);
}

const frameComparisons = [];
for (let i = 0; i < SAMPLE_FRAMES.length; i += 1) {
  const actual = decodePng(readFileSync(pausedFrames[i]));
  const expected = decodePng(readFileSync(controlFrames[i]));
  const report = compareRgba(actual, expected, regions);
  frameComparisons.push({
    frame: SAMPLE_FRAMES[i],
    raw: rawDiff(actual, expected),
    fullRatio: report.full.ratio,
    criticalRatio: report.critical.ratio,
    // 文字结构判据是为「跨光栅器」标定的；本验证两端是同一 CLI、同一字体、同一份输入，
    // 且 criticalRegionsFor 用的是基准样本的布局（与本次临时工程不同），
    // 区域可能落空导致 centroid=null。这里只记录参考值，判定用像素比率与整文件哈希。
    textChecksReferenceOnly: report.textChecks,
    pixelPassing: report.full.ratio <= FULL_MAX_DIFF_RATIO
      && report.critical.ratio <= CRITICAL_MAX_DIFF_RATIO,
  });
}

const controlSha = sha256Of(controlFile);
const pausedSha = sha256Of(pausedFile);

const report = {
  control: { file: controlFile, sha256: controlSha, probe: controlProbe },
  paused: { file: pausedFile, sha256: pausedSha, probe: pausedProbe },
  sampleFrames: SAMPLE_FRAMES,
  extractedCounts: { control: controlFrames.length, paused: pausedFrames.length },
  metadata: {
    sameCodec: controlProbe.stream.codec_name === pausedProbe.stream.codec_name,
    sameSize: controlProbe.stream.width === pausedProbe.stream.width
      && controlProbe.stream.height === pausedProbe.stream.height,
    sameFrameCount: controlProbe.stream.nb_frames === pausedProbe.stream.nb_frames,
    sameDuration: controlProbe.format.duration === pausedProbe.format.duration,
    sameFileSize: controlProbe.format.size === pausedProbe.format.size,
    identicalFile: controlSha === pausedSha,
  },
  frameComparisons,
  maxFullRatio: Math.max(...frameComparisons.map((f) => f.fullRatio)),
  maxCriticalRatio: Math.max(...frameComparisons.map((f) => f.criticalRatio)),
  maxChannelDiff: Math.max(...frameComparisons.map((f) => f.raw.maxChannelDiff)),
  allFramesPixelPassing: frameComparisons.every((f) => f.pixelPassing),
  thresholds: { FULL_MAX_DIFF_RATIO, CRITICAL_MAX_DIFF_RATIO, MAX_CHANNEL_DELTA: 8 },
  reportsEqualAfterNormalize: normalizeReport(controlResult.terminal?.report, controlResult)
    === normalizeReport(pausedResult.terminal?.report, pausedResult),
  controlReport: controlResult.terminal?.report ?? null,
  pausedReport: pausedResult.terminal?.report ?? null,
};
writeFileSync(path.join(RESULTS_DIR, 'comparison.json'), `${JSON.stringify(report, null, 2)}\n`);

console.log(JSON.stringify({
  control: {
    duration: controlProbe.format.duration,
    frames: controlProbe.stream.nb_frames,
    size: `${controlProbe.stream.width}x${controlProbe.stream.height}`,
    bytes: controlProbe.format.size,
  },
  paused: {
    duration: pausedProbe.format.duration,
    frames: pausedProbe.stream.nb_frames,
    size: `${pausedProbe.stream.width}x${pausedProbe.stream.height}`,
    bytes: pausedProbe.format.size,
  },
  metadata: report.metadata,
  maxFullRatio: report.maxFullRatio,
  maxCriticalRatio: report.maxCriticalRatio,
  maxChannelDiff: report.maxChannelDiff,
  allFramesPixelPassing: report.allFramesPixelPassing,
  reportsEqualAfterNormalize: report.reportsEqualAfterNormalize,
}, null, 2));
