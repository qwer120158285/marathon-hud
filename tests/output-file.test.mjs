/**
 * 临时成片落定的三步契约（issue #34 / ADR-0006 修订 2）：
 * 命名与落点、输出检查、原子替换与清理。
 *
 * 这里用真实文件与真实 ffprobe 验证：不 stub 探针，期望值来自「我确实用 ffmpeg 生成了
 * 320×240 / 10 帧的小视频」这个独立事实，而不是被测代码算出来的数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  commitRenderedOutput,
  discardTempOutput,
  OutputCheckError,
  tempOutputPath,
  verifyRenderedOutput,
} from '../cli/output-file.mjs';

const SENTINEL = 'SENTINEL：上一版成片\n';

/** 临时目录 + 一段真实的 320×240 / 10 帧 mp4。 */
function makeFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-output-file-'));
  const videoPath = path.join(dir, 'small.mp4');
  const result = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x240:r=10',
    '-t', '1',
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast',
    videoPath,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  mkdirSync(path.join(dir, 'out'), { recursive: true });
  return { dir, videoPath, outDir: path.join(dir, 'out') };
}

test('临时成片与目标成片同目录、名字带 pid', () => {
  const target = '/tmp/marathon-hud/out/final.mp4';
  const tempPath = tempOutputPath(target, 4321);

  assert.equal(tempPath, '/tmp/marathon-hud/out/.final.mp4.partial-4321');
  // 同目录 = 同文件系统：rename 才可能是原子替换。
  assert.equal(path.dirname(tempPath), path.dirname(target));
});

test('输出检查通过：宽高 / 帧数 / 时长都与本次预期一致时返回实测结果', () => {
  const { dir, videoPath } = makeFixture();
  try {
    const actual = verifyRenderedOutput({
      tempPath: videoPath,
      preset: { id: 'douyin-portrait', width: 320, height: 240 },
      fps: 10,
      totalFrames: 10,
    });

    assert.equal(actual.width, 320);
    assert.equal(actual.height, 240);
    assert.equal(actual.frames, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('输出检查拦住尺寸不符的成片（FFmpeg 退出码 0 也不放过）', () => {
  const { dir, videoPath } = makeFixture();
  try {
    assert.throws(
      () => verifyRenderedOutput({
        tempPath: videoPath,
        preset: { id: 'douyin-portrait', width: 1080, height: 1920 },
        fps: 10,
        totalFrames: 10,
      }),
      (error) => error instanceof OutputCheckError
        && /320×240，期望 1080×1920/.test(error.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('输出检查拦住帧数不符与空文件', () => {
  const { dir, videoPath } = makeFixture();
  const emptyPath = path.join(dir, 'empty.mp4');
  writeFileSync(emptyPath, '');
  try {
    assert.throws(
      () => verifyRenderedOutput({
        tempPath: videoPath,
        preset: { id: 'douyin-portrait', width: 320, height: 240 },
        fps: 10,
        totalFrames: 30,
      }),
      (error) => error instanceof OutputCheckError && /10 帧，期望 30 帧/.test(error.message),
    );
    assert.throws(
      () => verifyRenderedOutput({
        tempPath: emptyPath,
        preset: { id: 'douyin-portrait', width: 320, height: 240 },
        fps: 10,
        totalFrames: 10,
      }),
      (error) => error instanceof OutputCheckError && /空文件/.test(error.message),
    );
    assert.throws(
      () => verifyRenderedOutput({
        tempPath: path.join(dir, 'no-such.mp4'),
        preset: { id: 'douyin-portrait', width: 320, height: 240 },
        fps: 10,
        totalFrames: 10,
      }),
      (error) => error instanceof OutputCheckError && /不存在/.test(error.message),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('原子替换：目标是已存在的成片时被换掉，临时文件消失', () => {
  const { dir, videoPath, outDir } = makeFixture();
  const target = path.join(outDir, 'final.mp4');
  const tempPath = tempOutputPath(target, 1);
  writeFileSync(target, SENTINEL);
  writeFileSync(tempPath, readFileSync(videoPath));
  try {
    commitRenderedOutput({ tempPath, outputPath: target });

    assert.equal(existsSync(tempPath), false);
    assert.deepEqual(readFileSync(target), readFileSync(videoPath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('清理临时文件：删掉自己、不碰目标成片；路径与目标相同时拒绝删除', () => {
  const { dir, outDir } = makeFixture();
  const target = path.join(outDir, 'final.mp4');
  const tempPath = tempOutputPath(target, 2);
  writeFileSync(target, SENTINEL);
  writeFileSync(tempPath, 'half-written');
  try {
    assert.deepEqual(discardTempOutput({ tempPath, outputPath: target }), { removed: true, error: null });
    assert.equal(existsSync(tempPath), false);
    assert.equal(readFileSync(target, 'utf8'), SENTINEL);

    // 没有残留物不算失败：临时文件本来就没写出来。
    assert.deepEqual(discardTempOutput({ tempPath, outputPath: target }), { removed: false, error: null });

    // 异常输入：宁可留残留物，也绝不动目标成片。
    const refused = discardTempOutput({ tempPath: target, outputPath: target });
    assert.equal(refused.removed, false);
    assert.match(refused.error.message, /拒绝删除/);
    assert.equal(readFileSync(target, 'utf8'), SENTINEL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
