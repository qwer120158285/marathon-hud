/**
 * 成片完成判定（spec #19「100% 完成判定」、ticket #24）。
 *
 * 期望值来源：
 * - 时长容差固定为 `durationToleranceMs = 1000`（spec 明确定值），
 *   边界三档由 spec 要求：|差值| = 1000 通过、1001 失败、缺时长失败；
 * - 分辨率 / 帧率 / 视频流来自画布预设与 `output.fps`，是工程配置里写死的期望；
 * - 真实文件用 ffmpeg 现场生成，不手写假 JSON 冒充 ffprobe。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DURATION_TOLERANCE_MS,
  evaluateOutputVideo,
  parseFrameRate,
  probeFormatDurationMs,
  verifyFinalVideo,
} from '../cli/ffprobe.mjs';
import { makeVideo } from './helpers/video.mjs';

const EXPECT = {
  width: 1080,
  height: 1920,
  fps: 30,
  expectedDurationMs: 2000,
};

/** 与 `ffprobe -show_streams -show_format -of json` 同形的探针结果。 */
function probeJson({
  width = 1080,
  height = 1920,
  frameRate = '30/1',
  duration = '2.000000',
} = {}) {
  const stream = { codec_type: 'video', width, height, avg_frame_rate: frameRate };
  const format = {};
  if (duration !== null) {
    stream.duration = duration;
    format.duration = duration;
  }
  return { streams: [stream], format };
}

test('时长容差固定为 1000 ms', () => {
  assert.equal(DURATION_TOLERANCE_MS, 1000);
});

test('规格与时长都在期望内：没有任何问题', () => {
  assert.deepEqual(evaluateOutputVideo(probeJson(), EXPECT), []);
});

test('时长边界：|差值| = 1000 ms 通过，1001 ms 失败', () => {
  // 期望 2000 ms：2.999999 s → 999.999 ms 偏差；3.001 s → 1001 ms 偏差。
  const pass = evaluateOutputVideo(probeJson({ duration: '2.999999' }), EXPECT);
  assert.deepEqual(pass, [], `1000 ms 偏差应通过，实际：${pass.join('；')}`);

  const fail = evaluateOutputVideo(probeJson({ duration: '3.001000' }), EXPECT);
  assert.equal(fail.length, 1);
  assert.match(fail[0], /时长 3001 ms，期望 2000 ms（容差 1000 ms）/);
});

test('缺时长视为失败，不能拿「读不出来」冒充合格', () => {
  const issues = evaluateOutputVideo(probeJson({ duration: null }), EXPECT);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /没有可用的时长/);
});

test('时长接受源容器时长或帧数换算的输出时长，容差仍是 1000 ms', () => {
  // 容器 4.5 s、视频流 3 s：成片被截断到 3 s（90 帧 @30 fps）时不能算失败。
  const json = {
    streams: [{
      codec_type: 'video', width: 1080, height: 1920, avg_frame_rate: '30/1', duration: '3.000000',
    }],
    format: { duration: '4.500000' },
  };
  const settings = { ...EXPECT, expectedDurationMs: 4500, intendedDurationMs: 3000 };
  assert.deepEqual(evaluateOutputVideo(json, settings), []);

  // 容差没有放宽：5.6 s 与两个来源都相差超过 1000 ms。
  json.streams[0].duration = '5.600000';
  json.format.duration = '5.600000';
  const issues = evaluateOutputVideo(json, settings);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /成片时长 5600 ms，期望 4500 或 3000 ms（容差 1000 ms）/);
});

test('源容器时长长于视频流：帧数换算的输出时长让正确成片不被误判', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-duration-'));
  const file = path.join(dir, 'long-container.mp4');
  try {
    // 视频流 1 s、音轨 3 s：容器时长由最长流决定，比视频流长 2 s。
    const made = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=108x192:r=30:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3',
      '-map', '0:v', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-t', '3', file,
    ], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);

    const sourceMs = probeFormatDurationMs(file);
    assert.ok(sourceMs !== null && sourceMs >= 2500, `源容器时长应约 3 s，实际 ${sourceMs}`);
    const settings = {
      filePath: file, width: 108, height: 192, fps: 30, expectedDurationMs: sourceMs,
    };

    // 只认同源容器时长会假失败：视频流只有 1 s。
    assert.equal(verifyFinalVideo(settings).ok, false);
    const fixed = verifyFinalVideo({ ...settings, intendedDurationMs: 1000 });
    assert.equal(fixed.ok, true, fixed.issues.join('；'));

    // 容差仍是 1000 ms：帧数换算期望改成 2.1 s 后两个来源都超出容差。
    const tooFar = verifyFinalVideo({ ...settings, intendedDurationMs: 2100 });
    assert.equal(tooFar.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('没有视频流、分辨率不符、帧率不符都失败', () => {
  const noStream = evaluateOutputVideo({ streams: [{ codec_type: 'audio' }], format: {} }, EXPECT);
  assert.equal(noStream.length, 1);
  assert.match(noStream[0], /没有视频流/);

  const wrongSize = evaluateOutputVideo(probeJson({ width: 1920, height: 1080 }), EXPECT);
  assert.equal(wrongSize.length, 1);
  assert.match(wrongSize[0], /成片 1920×1080，期望 1080×1920/);

  const wrongFps = evaluateOutputVideo(probeJson({ frameRate: '25/1' }), EXPECT);
  assert.equal(wrongFps.length, 1);
  assert.match(wrongFps[0], /成片帧率 25，期望 30/);
});

test('帧率解析：分数形式与整数形式都按数值比较', () => {
  assert.equal(parseFrameRate('30000/1001'), 30000 / 1001);
  assert.equal(parseFrameRate('30/1'), 30);
  assert.equal(parseFrameRate('0/0'), null);
  assert.equal(parseFrameRate('N/A'), null);
});

test('probeFormatDurationMs 只读容器时长；缺失文件返回 null', () => {
  const file = makeVideo({ key: 'format-duration', width: 108, height: 192, seconds: 1, fps: 30 });
  const ms = probeFormatDurationMs(file);
  assert.ok(ms !== null && Math.abs(ms - 1000) <= 50, `期望约 1000 ms，实际 ${ms}`);

  assert.equal(probeFormatDurationMs(path.join(tmpdir(), 'no-such-source.mp4')), null);
});

test('verifyFinalVideo：真实成片通过，缺失文件 / 空文件失败', () => {
  const file = makeVideo({ key: 'output-check', width: 108, height: 192, seconds: 1, fps: 30 });
  const settings = {
    width: 108,
    height: 192,
    fps: 30,
    expectedDurationMs: 1000,
  };

  const ok = verifyFinalVideo({ filePath: file, ...settings });
  assert.equal(ok.ok, true, ok.issues.join('；'));

  const missing = verifyFinalVideo({ filePath: path.join(tmpdir(), 'no-such-output.mp4'), ...settings });
  assert.equal(missing.ok, false);
  assert.match(missing.issues[0], /成片文件不可读|不存在/);

  const emptyFile = path.join(mkdtempSync(path.join(tmpdir(), 'marathon-hud-output-')), 'empty.mp4');
  writeFileSync(emptyFile, '');
  const empty = verifyFinalVideo({ filePath: emptyFile, ...settings });
  assert.equal(empty.ok, false);
  assert.match(empty.issues.join('\n'), /大小为 0|没有视频流|无法解析/);
});
