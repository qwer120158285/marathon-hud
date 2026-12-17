#!/usr/bin/env node
/**
 * Phase 3 个人回放 CLI：TCX 活动 → 3D 场景路线回放 + 既有 HUD Canvas 帧 → FFmpeg 成片。
 *
 * 默认行为与 `cli/render.mjs`（HUD-only）完全隔离：只有显式调用本入口才走 3D 合成。
 * 帧规格在任务启动前由 createCompositionPlan 固定；NDJSON 进度复用 cli/progress.mjs；
 * 取消/异常清理与原子输出由 runComposition 负责（ADR-0026/0009/0008）。
 *
 *   node cli/race-3d-replay.mjs --project project.json --replay data/replay-packages/guangzhou-start/replay.json \
 *     --scene data/scene-packages/guangzhou-start --camera data/camera-timelines/guangzhou-start/camera.json \
 *     --frames 30 --out out/race3d/replay.mp4 --progress
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadProject, loadSchema, validateProject } from './project.mjs';
import { loadDataSource } from './data.mjs';
import { createCanvas, registerFonts, verifyFontResources } from './adapter.mjs';
import { createHudRenderer } from '../core/hud-core.mjs';
import { createProgressEmitter, emitReport } from './progress.mjs';
import { startFfmpeg, outputFormatOf } from './ffmpeg.mjs';
import { probeVideo } from './ffprobe.mjs';
import { readFrameRgba } from './frame-loop.mjs';
import { readFile } from 'node:fs/promises';
import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';
import { createFakeRenderer } from '../modules/race-3d/adapters/fake-renderer.mjs';
import { createCompositionPlan } from '../modules/race-3d/compose/composite.mjs';
import { runComposition, CompositionError } from '../modules/race-3d/compose/orchestrator.mjs';
import { buildEncodeArgs } from '../modules/race-3d/ffmpeg-sink.mjs';

/** 与 Phase 0 CLI 一致的简单参数解析（--key value / --flag）。 */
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

function fail(message, exitCode = 2) {
  process.stderr.write(`${message}\n`);
  return exitCode;
}

/**
 * 执行一次 Phase 3 回放合成（测试可直接调用）。
 * @returns {Promise<{ok, frames, outputPath, meta, durationMs}>}
 */
export async function renderReplay({
  projectPath,
  replayPath,
  sceneDir,
  cameraPath = null,
  frames = 30,
  width = 320,
  height = 180,
  fps = 30,
  output = 'out/race3d/replay.mp4',
  adapter = 'chromium',
  progress = false,
  signal,
} = {}) {
  const emitter = createProgressEmitter({ enabled: progress });
  emitter.stage('preparing');

  if (projectPath === undefined) throw new Error('缺少 --project');
  if (replayPath === undefined) throw new Error('缺少 --replay');
  if (sceneDir === undefined) throw new Error('缺少 --scene');
  if (!Number.isInteger(frames) || frames <= 0) {
    throw new RangeError(`帧数必须是正整数，实际为 ${frames}`);
  }

  const loaded = loadProject(path.resolve(projectPath));
  const issues = validateProject(loaded.project, loadSchema());
  if (issues.length > 0) throw new Error(`工程配置非法：${JSON.stringify(issues)}`);
  verifyFontResources();
  await registerFonts();

  const preset = {
    ...loaded.project,
    width: Number(width),
    height: Number(height),
    id: loaded.project.preset,
  };
  // 回放包必须与工程共用同一份 TCX：否则 HUD 指标与 3D 里程来自不同活动，
  // 指定帧的里程/配速/心率会不一致，违反 Phase 3 验收。
  const replayBundle = JSON.parse(await readFile(path.resolve(replayPath), 'utf8'));
  const projectTcx = typeof loaded.project.tcx?.path === 'string'
    ? path.resolve(loaded.dir, loaded.project.tcx.path) : null;
  // 回放包 tcxPath 以仓库根为基准（构建器口径，保证可移植）。
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const replayTcx = typeof replayBundle.source?.tcxPath === 'string'
    ? path.resolve(repoRoot, replayBundle.source.tcxPath) : null;
  if (projectTcx === null || projectTcx !== replayTcx) {
    throw new Error(
      `回放包数据源与工程不一致：回放 ${replayBundle.source?.tcxPath ?? '（无）'}，工程 ${loaded.project.tcx?.path ?? '（无）'}`,
    );
  }

  const data = loadDataSource(loaded.project, loaded.dir);
  const alignmentOffsetMs = loaded.project.alignmentOffsetMs ?? 0;
  if (replayBundle.fps !== fps || replayBundle.alignmentOffsetMs !== alignmentOffsetMs) {
    throw new Error(
      `回放包与工程时间基准不一致：回放 ${replayBundle.fps} fps/offset ${replayBundle.alignmentOffsetMs} ms，`
      + `工程 ${fps} fps/offset ${alignmentOffsetMs} ms`,
    );
  }
  const hudRenderer = createHudRenderer({
    preset,
    components: loaded.project.layout.components,
    motion: data.motion,
    activity: data.activity,
    weatherSnapshot: loaded.project.weatherSnapshot,
    timezone: loaded.project.timezone,
    fps,
    alignmentOffsetMs,
    fade: loaded.project.fade ?? null,
    createCanvas,
  });

  const plan = createCompositionPlan({
    width, height, fps, totalFrames: frames,
    streams: {
      scene: { width, height, fps, pixelFormat: 'rgba' },
      hud: { width, height, fps, pixelFormat: 'rgba' },
    },
  });
  const spec = createFrameSpec({ width, height, fps, totalFrames: frames });

  let lastRenderer = null;
  const sceneFactory = async () => {
    const renderer = adapter === 'fake'
      ? createFakeRenderer(spec)
      : await createChromiumRenderer(spec, {
        packageDir: path.resolve(sceneDir),
        timelinePath: cameraPath === null ? null : path.resolve(cameraPath),
        replayPath: path.resolve(replayPath),
      });
    lastRenderer = renderer;
    return renderer;
  };
  const hudFactory = () => ({
    renderFrame(frame) {
      const rendered = hudRenderer.renderFrame(frame);
      return Buffer.from(readFrameRgba(rendered.canvas));
    },
    close: async () => {},
  });

  const resolvedOutput = path.resolve(output);
  fs.mkdirSync(path.dirname(resolvedOutput), { recursive: true });
  const startedAt = Date.now();
  emitter.stage('rendering');

  const result = await runComposition({
    plan,
    outputPath: resolvedOutput,
    sceneFactory,
    hudFactory,
    encoderFactory: (tempPath) => {
      const args = buildEncodeArgs({
        outputPath: tempPath,
        width, height, fps, totalFrames: frames,
        outputFormat: outputFormatOf(resolvedOutput),
      });
      const enc = startFfmpeg({ args });
      return { sink: enc.sink, finish: () => enc.finish(), abort: () => enc.abort() };
    },
    probe: (p, opts) => probeVideo(p, opts),
    signal,
    onFrame: (frame, total) => emitter.frame(frame, total),
  });

  emitter.stage('finalizing');
  const report = `回放成片      ${resolvedOutput}\n帧数          ${result.frames}\n规格          ${width}×${height} @ ${fps} fps\n耗时          ${Date.now() - startedAt} ms`;
  emitReport(emitter, report);
  return {
    ...result,
    meta: lastRenderer?.meta ?? { adapter },
    durationMs: Date.now() - startedAt,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help === true || args.h === true) {
    process.stdout.write('用法：node cli/race-3d-replay.mjs --project <path> --replay <path> --scene <dir> [--camera <path>] [--frames 30] [--out <path>] [--progress]\n');
    return;
  }
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    await renderReplay({
      projectPath: args.project,
      replayPath: args.replay,
      sceneDir: args.scene,
      cameraPath: typeof args.camera === 'string' ? args.camera : null,
      frames: args.frames === undefined ? 30 : Number(args.frames),
      width: args.width === undefined ? 320 : Number(args.width),
      height: args.height === undefined ? 180 : Number(args.height),
      fps: args.fps === undefined ? 30 : Number(args.fps),
      output: args.out ?? 'out/race3d/replay.mp4',
      adapter: args.adapter ?? 'chromium',
      progress: args.progress === true,
      signal: controller.signal,
    });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (error instanceof CompositionError && error.cancelled) {
      process.stderr.write('渲染已取消\n');
      process.exitCode = 130;
      return;
    }
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
