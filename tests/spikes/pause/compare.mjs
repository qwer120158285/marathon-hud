// 独立验证对比脚本：逐帧精确 select + ffprobe 元数据 + ADR-0001 容差比较。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const SPIKE = process.env.SPIKE_DIR || path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_FRAMES = [0, 150, 299, 300, 301, 449, 450, 451, 749, 750, 751, 899, 900];

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
}

function probe(file) {
  const out = run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,nb_frames,sample_aspect_ratio,display_aspect_ratio',
    '-show_entries', 'format=duration,size',
    '-of', 'json', path.join(SPIKE, 'out', file),
  ]);
  const json = JSON.parse(out);
  return { stream: json.streams[0], format: json.format };
}

function extractFrames(file, tag) {
  const dir = path.join(SPIKE, 'results', `${tag}-frames`);
  mkdirSync(dir, { recursive: true });
  const filter = `select=${SAMPLE_FRAMES.map((n) => `eq(n\\,${n})`).join('+')}`;
  run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', path.join(SPIKE, 'out', file),
    '-vf', filter, '-vsync', '0', '-start_number', '0',
    path.join(dir, 'f-%03d.png'),
  ]);
  return readdirSync(dir).filter((name) => name.endsWith('.png')).sort()
    .map((name) => path.join(dir, name));
}

async function pixels(file) {
  const image = await loadImage(file);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  return { width: image.width, height: image.height, data: ctx.getImageData(0, 0, image.width, image.height).data };
}

function comparePixels(a, b) {
  let differing = 0;
  let maxDiff = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    let pixelDiff = 0;
    for (let channel = 0; channel < 4; channel += 1) {
      const delta = Math.abs(a.data[i + channel] - b.data[i + channel]);
      if (delta > pixelDiff) pixelDiff = delta;
    }
    if (pixelDiff > maxDiff) maxDiff = pixelDiff;
    if (pixelDiff > 8) differing += 1;
  }
  return { differingPixels: differing, totalPixels: a.width * a.height, ratio: differing / (a.width * a.height), maxChannelDiff: maxDiff };
}

const controlProbe = probe('control.mp4');
const pausedProbe = probe('paused.mp4');
const controlFrames = extractFrames('control.mp4', 'control');
const pausedFrames = extractFrames('paused.mp4', 'paused');

const frameComparisons = [];
for (let i = 0; i < Math.min(controlFrames.length, pausedFrames.length); i += 1) {
  const a = await pixels(controlFrames[i]);
  const b = await pixels(pausedFrames[i]);
  frameComparisons.push({ frameIndex: SAMPLE_FRAMES[i], ...comparePixels(a, b) });
}

const controlResult = JSON.parse(readFileSync(path.join(SPIKE, 'results/control.json'), 'utf8'));
const pausedResult = JSON.parse(readFileSync(path.join(SPIKE, 'results/paused.json'), 'utf8'));
const reportsEqual = JSON.stringify(controlResult.plainLogs) === JSON.stringify(pausedResult.plainLogs);

const report = {
  sampleFrames: SAMPLE_FRAMES,
  extractedCounts: { control: controlFrames.length, paused: pausedFrames.length },
  controlProbe,
  pausedProbe,
  frameComparisons,
  reportsEqual,
  controlPlainLogs: controlResult.plainLogs,
  pausedPlainLogs: pausedResult.plainLogs,
};
writeFileSync(path.join(SPIKE, 'results/comparison.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({
  extractedCounts: report.extractedCounts,
  control: { duration: controlProbe.format.duration, nb_frames: controlProbe.stream.nb_frames, width: controlProbe.stream.width, height: controlProbe.stream.height },
  paused: { duration: pausedProbe.format.duration, nb_frames: pausedProbe.stream.nb_frames, width: pausedProbe.stream.width, height: pausedProbe.stream.height },
  maxDiffRatio: Math.max(...frameComparisons.map((f) => f.ratio)),
  maxChannelDiff: Math.max(...frameComparisons.map((f) => f.maxChannelDiff)),
  reportsEqual,
}, null, 2));
