/**
 * Phase 2 镜头时间轴性能与 Golden Frame 基线（可复核）。
 *
 * 从本机 Scene Package + 项目级镜头包断网加载，按指定帧逐帧渲染：验证跨镜头
 * （城市全景/起点俯冲/路线巡航/地标环绕/低空掠过/终点拉升）画面可变、同帧
 * 逐字节确定，并输出帧耗时与场景规模。输出 JSON 到 stdout。
 *
 *   node scripts/race-3d-camera-build.mjs
 *   node scripts/race-3d-camera-benchmark.mjs --screenshot docs/images/phase2-camera-scene.png
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';
import { parseArgs } from '../cli/race-3d-render.mjs';
import { DEFAULT_PACKAGE_DIR } from './race-3d-scene-build.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TIMELINE = path.join(REPO_ROOT, 'data', 'camera-timelines', 'guangzhou-start', 'camera.json');

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const packageDir = path.resolve(args.package ?? DEFAULT_PACKAGE_DIR);
  const timelinePath = path.resolve(args.timeline ?? DEFAULT_TIMELINE);
  const fps = Number(args.fps) || 30;
  const width = Number(args.width) || 1280;
  const height = Number(args.height) || 720;
  const frames = Number(args.frames) || 30;
  const spec = createFrameSpec({ width, height, fps, totalFrames: frames });

  const renderer = await createChromiumRenderer(spec, {
    scenePage: 'package-scene.html',
    packageDir,
    timelinePath,
  });
  try {
    const meta = renderer.meta;
    const timings = [];
    const hashes = [];
    for (let i = 0; i < frames; i += 1) {
      const t0 = performance.now();
      const frame = await renderer.renderFrame(i);
      timings.push(performance.now() - t0);
      hashes.push(createHash('sha256').update(frame).digest('hex'));
    }
    const repeat = await renderer.renderFrame(0);
    const repeatHash = createHash('sha256').update(repeat).digest('hex');
    const sorted = [...timings].sort((a, b) => a - b);
    const screenshotPath = typeof args.screenshot === 'string'
      ? path.resolve(args.screenshot) : null;
    if (screenshotPath !== null) await renderer.screenshot(screenshotPath);

    process.stdout.write(`${JSON.stringify({
      config: { width, height, fps, frames, adapter: 'chromium-webgl' },
      camera: { mode: meta.cameraMode, timelineId: meta.cameraTimelineId },
      goldenFrame: { frame0Sha256: hashes[0], repeatSha256: repeatHash,
        deterministic: hashes[0] === repeatHash, distinctFrames: new Set(hashes).size },
      frameTimeMs: {
        avg: timings.reduce((a, b) => a + b, 0) / timings.length,
        p50: percentile(sorted, 50), p95: percentile(sorted, 95),
        min: sorted[0], max: sorted[sorted.length - 1],
      },
      scene: await renderer.sceneStats(),
      screenshot: screenshotPath,
    }, null, 2)}\n`);
  } finally {
    await renderer.close();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
