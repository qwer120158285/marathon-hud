/**
 * Phase 0 / ADR-0026：单路 3D RGBA 帧流 → FFmpeg 编码。
 *
 * 期望值来源：
 * - pipe:0 的 rawvideo rgba 输入规格来自帧规格；H.264 / yuv420p 与现有出片基线一致；
 * - 成片帧数/尺寸/像素格式用 ffprobe 独立核对（不信任 sink 自报）；
 * - 提前退出 / 管道断开复用 cli/ffmpeg.mjs 已验证的 sink 语义。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildEncodeArgs } from '../modules/race-3d/ffmpeg-sink.mjs';
import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createFakeRenderer } from '../modules/race-3d/adapters/fake-renderer.mjs';
import { runFrameStream } from '../modules/race-3d/frame-stream.mjs';
import { startFfmpeg } from '../cli/ffmpeg.mjs';
import { probeVideo } from '../cli/ffprobe.mjs';

function valueOf(args, flag) {
  const i = args.indexOf(flag);
  assert.notEqual(i, -1, `缺少 ${flag}`);
  return args[i + 1];
}

test('编码参数是单路 rawvideo rgba（无 overlay / 无源视频），规格来自帧规格', () => {
  const args = buildEncodeArgs({
    outputPath: '/tmp/3d.mp4', width: 1280, height: 720, fps: 30, totalFrames: 90,
  });
  assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
  assert.equal(valueOf(args, '-f'), 'rawvideo');
  assert.equal(valueOf(args, '-pixel_format'), 'rgba');
  assert.equal(valueOf(args, '-video_size'), '1280x720');
  assert.equal(valueOf(args, '-framerate'), '30');
  assert.equal(valueOf(args, '-c:v'), 'libx264');
  assert.equal(valueOf(args, '-pix_fmt'), 'yuv420p');
  assert.ok(!args.includes('-filter_complex'), '3D 底层片段没有叠加层，不需要 filter_complex');
  assert.ok(args.includes('pipe:0'), '帧来自 stdin');
});

test('tessus FFmpeg 4.4.1 认得住这些参数：真编码 + ffprobe 核对帧数/尺寸/像素格式', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'race3d-ffmpeg-'));
  try {
    const out = path.join(dir, 'clip.mp4');
    const spec = createFrameSpec({ width: 128, height: 72, fps: 30, totalFrames: 30 });
    const args = buildEncodeArgs({ outputPath: out, width: spec.width, height: spec.height, fps: spec.fps, totalFrames: spec.totalFrames });
    const enc = startFfmpeg({ args });
    const result = await runFrameStream({ spec, renderer: createFakeRenderer(spec), sink: enc.sink });
    await enc.finish();

    assert.equal(result.frames, 30);
    const probe = probeVideo(out, { countFrames: true });
    assert.equal(probe.width, 128);
    assert.equal(probe.height, 72);
    assert.equal(probe.pixFmt, 'yuv420p');
    assert.equal(probe.frames, 30, '成片帧数必须等于送入的帧数，无丢帧/重复帧');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg 提前退出时，帧流收到 sink 报错并停止', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');
  const events = new EventEmitter();
  const child = {
    stdin: new Writable({ highWaterMark: 1, write(_c, _e, cb) { /* 永不回调：制造挂起 */ } }),
    stderr: new PassThrough(),
    stdout: new PassThrough(),
    on: events.on.bind(events),
    once: events.once.bind(events),
    emit: events.emit.bind(events),
    kill() {},
  };
  const enc = startFfmpeg({ args: ['-version'], spawnImpl: () => child });
  const spec = createFrameSpec({ width: 8, height: 8, fps: 30, totalFrames: 5 });
  // 触发退出后再写：sink 应报错，帧流中止。
  child.emit('close', 1, null);
  await new Promise((r) => setImmediate(r));
  await assert.rejects(
    runFrameStream({ spec, renderer: createFakeRenderer(spec), sink: enc.sink }),
    /FFmpeg/,
  );
});
