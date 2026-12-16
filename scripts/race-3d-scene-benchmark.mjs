/**
 * Phase 1 场景包性能与规模基线（可复核）。
 *
 * 对每个分辨率：从本机 Scene Package 断网加载场景，逐帧渲染并统计耗时、
 * 进程 RSS、场景对象/三角形/分块数，并验证同一 frameIndex 重复渲染逐字节一致。
 * 输出 JSON 到 stdout，供 docs/race-3d-phase1-report.md 引用。
 *
 *   node scripts/race-3d-scene-benchmark.mjs --width 1280 --height 720 --frames 30
 *   node scripts/race-3d-scene-benchmark.mjs --width 1920 --height 1080 --frames 20 \
 *     --screenshot docs/images/phase1-guangzhou-scene.png
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { mkdir } from 'node:fs/promises';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';
import { formatVerificationIssues, verifyPackageDir } from '../modules/race-3d/package/scene-package.mjs';
import { parseArgs } from '../cli/race-3d-render.mjs';
import { DEFAULT_PACKAGE_DIR } from './race-3d-scene-build.mjs';

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function diffBytes(a, b) {
  if (a.length !== b.length) return { identical: false, differentLength: true };
  let differing = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) differing += 1;
  return { identical: differing === 0, differingBytes: differing, bytes: a.length };
}

async function measure({ packageDir, width, height, frames, screenshot }) {
  const spec = createFrameSpec({ width, height, fps: 30, totalFrames: frames });
  const rss = [];
  const sampleRss = () => rss.push(process.memoryUsage().rss);
  const verification = await verifyPackageDir(packageDir);
  if (!verification.ok) throw new Error(`场景包校验失败:\n${formatVerificationIssues(verification)}`);

  const renderer = await createChromiumRenderer(spec, {
    scenePage: 'package-scene.html',
    packageDir,
  });
  try {
    const scene = await renderer.sceneStats();
    const timings = [];
    sampleRss();
    for (let i = 0; i < frames; i += 1) {
      const t0 = performance.now();
      await renderer.renderFrame(i);
      timings.push(performance.now() - t0);
      if (i % 5 === 0) sampleRss();
    }
    sampleRss();

    const first = Buffer.from(await renderer.renderFrame(0));
    const repeat = Buffer.from(await renderer.renderFrame(0));
    const repeatDiff = diffBytes(first, repeat);
    let screenshotPath = null;
    if (screenshot) {
      screenshotPath = path.resolve(screenshot);
      await mkdir(path.dirname(screenshotPath), { recursive: true });
      await renderer.screenshot(screenshotPath);
    }

    const sorted = [...timings].sort((a, b) => a - b);
    return {
      config: { width, height, fps: spec.fps, frames, adapter: 'chromium-webgl', packageDir },
      package: {
        packageId: renderer.meta.packageId,
        packageVersion: renderer.meta.packageVersion,
        schemaVersion: renderer.meta.schemaVersion,
        resources: verification.resourceCount,
        totalBytes: verification.totalBytes,
      },
      scene,
      frameTimeMs: {
        avg: timings.reduce((a, b) => a + b, 0) / timings.length,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        min: sorted[0],
        max: sorted[sorted.length - 1],
      },
      rssBytes: { start: rss[0], peak: Math.max(...rss), end: rss[rss.length - 1] },
      stability: {
        renderedFrames: renderer.stats().framesRendered,
        noCrash: renderer.stats().framesRendered === frames + 2,
      },
      repeatFrameDiff: repeatDiff,
      screenshot: screenshotPath,
    };
  } finally {
    await renderer.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const packageDir = path.resolve(args.package ?? DEFAULT_PACKAGE_DIR);
  const width = Number(args.width) || 1280;
  const height = Number(args.height) || 720;
  const frames = Number(args.frames) || 30;
  const report = await measure({
    packageDir, width, height, frames,
    screenshot: typeof args.screenshot === 'string' ? args.screenshot : null,
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
