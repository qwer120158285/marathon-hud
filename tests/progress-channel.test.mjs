/**
 * 进度通道（spec #19 / ticket #24）：NDJSON 文件内容是机器可读接缝。
 *
 * 只断言文件里的可观测行为：每条事件都是完整快照（三百分比 + 带单位计数恒不缺）、
 * 权重公式、未启动阶段为 0、单调不减与 0–99 钳制、「HUD 已满而 FFmpeg 未完成」不提前报 100、
 * 只有显式 complete() 才产生 done，以及文件创建策略（截断、递归建父目录、不可写即失败）。
 *
 * 期望值来源：spec #19「渲染进度协议」原文与其中的 45.54 示例；
 * 45.54 = 0.3 × 100 + 0.7 × 22.2，示例里的三个数字是独立于实现的书面期望。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  HUD_WEIGHT,
  FFMPEG_WEIGHT,
  createProgressReporter,
  openProgressChannel,
  parseProgressEvents,
} from '../cli/progress-file.mjs';

/** 新建临时目录下的进度文件路径。 */
function tempFile(name = 'progress.ndjson') {
  return path.join(mkdtempSync(path.join(tmpdir(), 'marathon-hud-progress-')), name);
}

/** 逐行解析 NDJSON；空文件返回空数组。 */
function readEvents(filePath) {
  return parseProgressEvents(readFileSync(filePath, 'utf8'));
}

/** 打开通道 + 建 reporter 的常用组合。 */
function makeReporter(filePath, { totalFrames = 1000, totalTimeMs = 5_000_000 } = {}) {
  const channel = openProgressChannel(filePath);
  return createProgressReporter({ channel, totalFrames, totalTimeMs });
}

test('权重常量：HUD 0.3 / FFmpeg 0.7（spec 原文加权公式）', () => {
  assert.equal(HUD_WEIGHT, 0.3);
  assert.equal(FFMPEG_WEIGHT, 0.7);
});

test('每条事件都是完整快照：未启动阶段百分比与计数为 0，字段恒不缺', () => {
  const file = tempFile();
  const reporter = makeReporter(file);

  reporter.hudFrame(0);
  reporter.hudFrame(500);
  reporter.ffmpegTime(1_110_000);
  reporter.complete();
  reporter.close();

  const events = readEvents(file);
  assert.ok(events.length >= 3, `事件太少：${events.length}`);

  for (const event of events) {
    assert.equal(event.type, 'progress');
    assert.ok(['hud-frame', 'ffmpeg-encode', 'done'].includes(event.stage), event.stage);
    for (const key of ['currentFrame', 'totalFrames', 'pct']) {
      assert.ok(Number.isFinite(event.hud[key]), `hud.${key} 缺失：${JSON.stringify(event)}`);
    }
    for (const key of ['processedTimeMs', 'totalTimeMs', 'pct']) {
      assert.ok(Number.isFinite(event.ffmpeg[key]), `ffmpeg.${key} 缺失：${JSON.stringify(event)}`);
    }
    assert.ok(Number.isFinite(event.overallPct), `overallPct 缺失：${JSON.stringify(event)}`);
    // 旧版跨阶段通用字段不得残留：单位必须写在字段名里。
    assert.equal('current' in event, false);
    assert.equal('total' in event, false);
    assert.equal('pct' in event, false);
    assert.equal(event.hud.totalFrames, 1000);
    assert.equal(event.ffmpeg.totalTimeMs, 5_000_000);
  }

  // 第一条事件：FFmpeg 未启动 → 它的百分比与计数都是 0。
  const first = events[0];
  assert.equal(first.stage, 'hud-frame');
  assert.deepEqual(first.hud, { currentFrame: 0, totalFrames: 1000, pct: 0 });
  assert.deepEqual(first.ffmpeg, { processedTimeMs: 0, totalTimeMs: 5_000_000, pct: 0 });
  assert.equal(first.overallPct, 0);
});

test('FFmpeg 首次报告前退回帧比例', () => {
  const file = tempFile();
  const reporter = makeReporter(file);
  reporter.hudFrame(500);
  reporter.close();

  const events = readEvents(file);
  const halfway = events.find((event) => event.hud.currentFrame === 500);
  assert.equal(halfway.stage, 'hud-frame');
  assert.equal(halfway.ffmpeg.pct, 0);
  assert.equal(halfway.overallPct, 50, 'FFmpeg 未报告时总体进度就是帧比例');
});

test('FFmpeg 首次报告后按 0.3/0.7 加权（spec 示例 45.54）', () => {
  const file = tempFile();
  const reporter = makeReporter(file);

  // 真实管线里 FFmpeg 在 HUD 还在出帧时就开始汇报（RGBA 管道边写边编码）。
  reporter.hudFrame(100);
  reporter.ffmpegTime(1_110_000);
  reporter.hudFrame(1000);
  const events = readEvents(file);

  const weighted = events.find((event) => event.hud.currentFrame === 1000);
  assert.ok(weighted !== undefined, '缺少 HUD 100% 的加权事件');
  assert.equal(weighted.hud.pct, 100);
  assert.equal(weighted.ffmpeg.pct, 22.2);
  assert.equal(weighted.overallPct, 45.54);
  assert.equal(weighted.stage, 'ffmpeg-encode');
});

test('HUD 已生成 100% 帧而 FFmpeg 仍在编码：总体进度 < 100 且 stage 不是 done', () => {
  const file = tempFile();
  const reporter = makeReporter(file);

  reporter.hudFrame(1000);
  reporter.ffmpegTime(2_500_000);
  const events = readEvents(file);

  const boundary = events[events.length - 1];
  assert.equal(boundary.hud.pct, 100);
  assert.equal(boundary.stage, 'ffmpeg-encode');
  assert.ok(boundary.overallPct < 100, `不得提前报完成：${boundary.overallPct}`);
  assert.ok(boundary.overallPct > 0);
});

test('总体进度单调不减、恒在 0–99：已发布值作为下限，回退输入不倒退', () => {
  const file = tempFile();
  const reporter = makeReporter(file);

  reporter.hudFrame(1000);
  reporter.ffmpegTime(4_000_000);
  reporter.hudFrame(200); // 乱序/回退输入不得让已发布进度倒退
  reporter.ffmpegTime(0);
  reporter.ffmpegTime(9_000_000); // 超过总时长也不得越过 99
  const events = readEvents(file);

  let previous = -1;
  for (const event of events) {
    assert.ok(event.overallPct >= previous, `回退：${previous} → ${event.overallPct}`);
    assert.ok(event.overallPct >= 0 && event.overallPct <= 99, `越界：${event.overallPct}`);
    assert.ok(event.hud.pct >= 0 && event.hud.pct <= 100);
    assert.ok(event.ffmpeg.pct >= 0 && event.ffmpeg.pct <= 100);
    previous = event.overallPct;
  }
  assert.ok(events.some((event) => event.overallPct === 99), '长时间编码应钳制在 99');
});

test('只有显式 complete() 才产生 done/100，且 done 是最后一条事件', () => {
  const file = tempFile();
  const reporter = makeReporter(file);

  reporter.hudFrame(1000);
  reporter.ffmpegTime(5_000_000);
  const beforeDone = readEvents(file);
  assert.equal(beforeDone.some((event) => event.stage === 'done'), false);
  assert.equal(beforeDone.some((event) => event.overallPct === 100), false);

  reporter.complete();
  reporter.close();

  const events = readEvents(file);
  const last = events[events.length - 1];
  assert.equal(last.stage, 'done');
  assert.equal(last.overallPct, 100);
  assert.equal(last.hud.pct, 100);
  assert.equal(events.filter((event) => event.stage === 'done').length, 1);
});

test('文件创建策略：打开即截断旧内容，父目录递归创建', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-progress-'));
  const file = path.join(dir, 'nested', 'deeper', 'progress.ndjson');

  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{"type":"progress","stage":"done","overallPct":100}\n旧任务残留\n');

  const reporter = makeReporter(file);
  reporter.hudFrame(1);
  reporter.close();

  assert.equal(readFileSync(file, 'utf8').includes('旧任务残留'), false, '旧行必须被截断');

  // 父目录不存在时也允许打开（服务临时目录可能还没建）。
  const fresh = path.join(dir, 'another', 'missing', 'progress.ndjson');
  const second = makeReporter(fresh);
  second.hudFrame(1);
  second.close();
  assert.equal(readEvents(fresh).length >= 1, true);
});

test('不可写路径在打开时立即失败，错误类型可被 CLI 识别为配置错误', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-progress-'));
  const fileAsDir = path.join(dir, 'not-a-dir');
  writeFileSync(fileAsDir, 'occupied');

  assert.throws(
    () => openProgressChannel(path.join(fileAsDir, 'progress.ndjson')),
    (error) => {
      assert.equal(error.name, 'ProgressFileError');
      assert.match(error.message, /无法创建进度文件/);
      return true;
    },
  );
});

test('关闭后迟到的进度被静默丢弃：不抛未捕获异常，也不再改写文件', () => {
  const file = tempFile();
  const reporter = makeReporter(file);
  reporter.hudFrame(10);
  const before = readFileSync(file, 'utf8');

  reporter.close();
  assert.doesNotThrow(() => {
    reporter.ffmpegTime(2_500_000);
    reporter.hudFrame(20);
    reporter.complete();
  });
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('parseProgressEvents 只接受完整行：被截断的尾行不破坏已写事件', () => {
  const file = tempFile();
  const reporter = makeReporter(file);
  reporter.hudFrame(10);
  reporter.close();

  const complete = readFileSync(file, 'utf8');
  const whole = parseProgressEvents(complete);
  const events = parseProgressEvents(`${complete}{"type":"progress","stage":"hud-frame","hud":{"curr`);
  assert.equal(events.length, whole.length);
  assert.equal(events[events.length - 1].hud.currentFrame, 10);
});
