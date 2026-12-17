/**
 * Phase 3 回放视觉与确定性基线：断网加载 Scene Package + 镜头包 + 回放包，
 * 逐帧渲染并核对三层路线可见、Golden Frame 确定、帧间有变化。输出 JSON 到 stdout。
 *
 *   node scripts/race-3d-replay-benchmark.mjs --frames 12 --screenshot docs/images/phase3-replay-scene.png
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
const DEFAULT_REPLAY = path.join(REPO_ROOT, 'data', 'replay-packages', 'guangzhou-start', 'replay.json');

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const fps = Number(args.fps) || 30;
  const width = Number(args.width) || 1280;
  const height = Number(args.height) || 720;
  const frames = Number(args.frames) || 12;
  const spec = createFrameSpec({ width, height, fps, totalFrames: frames });
  const renderer = await createChromiumRenderer(spec, {
    scenePage: 'package-scene.html',
    packageDir: path.resolve(args.package ?? DEFAULT_PACKAGE_DIR),
    timelinePath: path.resolve(args.timeline ?? DEFAULT_TIMELINE),
    replayPath: path.resolve(args.replay ?? DEFAULT_REPLAY),
  });
  try {
    const timings = [];
    const hashes = [];
    for (let i = 0; i < frames; i += 1) {
      const start = performance.now();
      const frame = await renderer.renderFrame(i);
      timings.push(performance.now() - start);
      hashes.push(createHash('sha256').update(frame).digest('hex'));
    }
    const repeat = await renderer.renderFrame(0);
    const repeatHash = createHash('sha256').update(repeat).digest('hex');
    const sorted = [...timings].sort((a, b) => a - b);
    const meta = renderer.meta;
    if (typeof args.screenshot === 'string') await renderer.screenshot(path.resolve(args.screenshot));
    const scene = await renderer.sceneStats();
    process.stdout.write(`${JSON.stringify({
      config: { width, height, fps, frames, adapter: 'chromium-webgl' },
      replay: { id: meta.replayId, routeLayers: meta.routeLayers, mode: meta.cameraMode },
      goldenFrame: {
        frame0Sha256: hashes[0],
        repeatSha256: repeatHash,
        deterministic: hashes[0] === repeatHash,
        distinctFrames: new Set(hashes).size,
      },
      frameTimeMs: {
        avg: timings.reduce((a, b) => a + b, 0) / timings.length,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
      },
      scene,
    }, null, 2)}\n`);
  } finally {
    await renderer.close();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
