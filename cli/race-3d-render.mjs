/**
 * Phase 0 验证 CLI：串起最小 3D 场景 → RGBA 帧流 → FFmpeg 单路编码。
 *
 * 这是独立子系统（架构约束：不让 HUD 核心依赖 Three.js）。默认用真 Chromium/WebGL，
 * --adapter fake 时用确定性假渲染器跑纯管线（无 GPU，快速验证背压/编码/故障）。
 *
 * 目标成片在整条链路通过前始终是上一次成功的成片：写同目录临时文件，校验通过才
 * 原子替换（supervision 负责）。失败/取消清理临时文件、关闭渲染器与 FFmpeg。
 *
 * 用法：
 *   node cli/race-3d-render.mjs \
 *     --width 1920 --height 1080 --fps 30 --frames 900 \
 *     --output out/race3d/sample.mp4 --adapter chromium
 *   node cli/race-3d-render.mjs --width 64 --height 36 --frames 30 --adapter fake --output out/race3d/smoke.mp4
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createFakeRenderer } from '../modules/race-3d/adapters/fake-renderer.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';
import { buildEncodeArgs } from '../modules/race-3d/ffmpeg-sink.mjs';
import { runPhase0Render } from '../modules/race-3d/supervision.mjs';
import { startFfmpeg, outputFormatOf } from './ffmpeg.mjs';
import { probeVideo } from './ffprobe.mjs';

/** 解析 --key value / --flag 形式的参数。 */
export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

/**
 * 执行一次 Phase 0 渲染（可被测试直接调用）。
 * @returns {Promise<{ ok, frames, outputPath, meta, durationMs }>}
 */
export async function renderPhase0({
  width = 320,
  height = 180,
  fps = 30,
  frames = 30,
  output = 'out/race3d/sample.mp4',
  adapter = 'chromium',
  chromePath,
  signal,
} = {}) {
  const spec = createFrameSpec({ width, height, fps, totalFrames: frames });
  const outputPath = path.resolve(output);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  let lastRenderer = null;
  const rendererFactory = async (s) => {
    const r = adapter === 'fake'
      ? createFakeRenderer(s)
      : await createChromiumRenderer(s, chromePath === undefined ? {} : { chromePath });
    lastRenderer = r;
    return r;
  };

  const startedAt = Date.now();
  const result = await runPhase0Render({
    spec,
    outputPath,
    signal,
    probe: (p, opts) => probeVideo(p, opts),
    rendererFactory,
    encoderFactory: (tempPath) => {
      const args = buildEncodeArgs({
        outputPath: tempPath,
        width: spec.width,
        height: spec.height,
        fps: spec.fps,
        totalFrames: spec.totalFrames,
        outputFormat: outputFormatOf(outputPath),
      });
      const enc = startFfmpeg({ args });
      return {
        sink: enc.sink,
        finish: () => enc.finish(),
        abort: () => enc.abort(),
      };
    },
  });

  return {
    ...result,
    meta: lastRenderer?.meta ?? { adapter },
    durationMs: Date.now() - startedAt,
  };
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  renderPhase0({
    width: Number(args.width) || 320,
    height: Number(args.height) || 180,
    fps: Number(args.fps) || 30,
    frames: Number(args.frames) || 30,
    output: typeof args.output === 'string' ? args.output : 'out/race3d/sample.mp4',
    adapter: args.adapter === 'fake' ? 'fake' : 'chromium',
  }).then((result) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
