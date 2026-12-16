/**
 * Phase 0 性能与稳定性基线测量（可复核）。
 *
 * 测量内容：
 * - 指定分辨率下逐帧渲染耗时：平均、P95、最小、最大；
 * - 进程峰值 RSS（用 /usr/bin/time -l 或 Node 内 process.memoryUsage 采样）；
 * - 重复渲染同一 frameIndex 的逐字节差异（确定性报告）；
 * - 连续运行稳定性（渲染 N 帧不崩、无异常）。
 *
 * 输出 JSON 到 stdout，供报告引用。用法：
 *   node scripts/race-3d-benchmark.mjs --width 1280 --height 720 --frames 60
 *   node scripts/race-3d-benchmark.mjs --width 1920 --height 1080 --frames 30 --diff
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';
import { parseArgs } from '../cli/race-3d-render.mjs';

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

/** 统计两段等长 RGBA 帧的逐字节差异。 */
function diffBytes(a, b) {
  if (a.length !== b.length) return { sameLength: false, lengthA: a.length, lengthB: b.length };
  let differing = 0;
  let maxDelta = 0;
  for (let i = 0; i < a.length; i += 1) {
    const delta = Math.abs(a[i] - b[i]);
    if (delta !== 0) differing += 1;
    if (delta > maxDelta) maxDelta = delta;
  }
  return {
    sameLength: true,
    bytes: a.length,
    differingBytes: differing,
    differingRatio: differing / a.length,
    maxChannelDelta: maxDelta,
    identical: differing === 0,
  };
}

async function collect() {
  const args = parseArgs(process.argv.slice(2));
  const width = Number(args.width) || 1280;
  const height = Number(args.height) || 720;
  const frames = Number(args.frames) || 30;
  const wantDiff = args.diff === true || args.diff === 'true';
  const spec = createFrameSpec({ width, height, fps: 30, totalFrames: frames });

  const rssSamples = [];
  const sampleRss = () => {
    rssSamples.push(process.memoryUsage().rss);
  };

  const renderer = await createChromiumRenderer(spec);
  const timings = [];
  try {
    sampleRss();
    for (let i = 0; i < frames; i += 1) {
      const t0 = performance.now();
      await renderer.renderFrame(i);
      timings.push(performance.now() - t0);
      if (i % 5 === 0) sampleRss();
    }
    sampleRss();

    const sorted = [...timings].sort((a, b) => a - b);
    const report = {
      at: new Date().toISOString(),
      config: { width, height, fps: spec.fps, frames, adapter: 'chromium-webgl' },
      webgl: renderer.meta,
      frameTimeMs: {
        avg: timings.reduce((a, b) => a + b, 0) / timings.length,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        min: sorted[0],
        max: sorted[sorted.length - 1],
      },
      rssBytes: {
        start: rssSamples[0],
        peak: Math.max(...rssSamples),
        end: rssSamples[rssSamples.length - 1],
      },
      stability: {
        renderedFrames: renderer.stats().framesRendered,
        noCrash: renderer.stats().framesRendered === frames,
      },
    };

    if (wantDiff) {
      // 同一 frameIndex 连续渲染两次：确定性差异报告。
      const a = Buffer.from(await renderer.renderFrame(0));
      const b = Buffer.from(await renderer.renderFrame(0));
      report.repeatFrameDiff = diffBytes(a, b);
      // 跨“会话”对照：间隔渲染其他帧后再回到同一帧，验证相机位姿不依赖上一帧。
      await renderer.renderFrame(Math.min(1, frames - 1));
      const c = Buffer.from(await renderer.renderFrame(0));
      report.repeatFrameDiffAfterInterleave = diffBytes(a, c);
    }

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await renderer.close();
  }
}

collect().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
