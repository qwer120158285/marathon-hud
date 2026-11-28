/**
 * 受监管子进程的公共骨架（#35）：行缓冲与终态字段拼装。
 *
 * 期望值来源：协议只承诺「每行一个 JSON 事件」，因此跨 chunk 的半个事件必须等换行才消费；
 * 终态字段口径见 ADR-0009「任务状态与字段」「取消」两节——这里验证的是「共用骨架」本身，
 * 服务端行为仍由 HTTP 接缝测试（`tests/render-task.test.mjs`、`tests/render-cancel.test.mjs`）守着。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  absorbFailureOutput,
  applyProgressToTask,
  captureExitFacts,
  createLineBuffer,
  settleFailure,
  snapshotLastProgress,
  STDERR_TAIL_CHARS,
} from '../editor/supervised-task.mjs';
import { createProgressSnapshot } from '../editor/render-progress.mjs';

/** 与 serve.mjs 里任务初始化同形的快照（渲染任务带 paused，预览任务不带）。 */
function renderTask() {
  const snapshot = createProgressSnapshot();
  return {
    status: 'running',
    stage: snapshot.stage,
    progress: snapshot.progress,
    report: snapshot.report,
    paused: false,
  };
}

test('行缓冲：跨 chunk 的半行等换行才消费，flush 消费没有换行的最后一行', () => {
  const seen = [];
  const lines = createLineBuffer((line) => seen.push(line));

  lines.push('{"type":"stage","stage":"pre');
  assert.deepEqual(seen, [], '没有换行时不得把半行当成完整事件');
  lines.push('paring"}\n{"type":"progress","frame":0,"totalFrames":10}\n{"type":"rep');
  assert.deepEqual(seen, [
    '{"type":"stage","stage":"preparing"}',
    '{"type":"progress","frame":0,"totalFrames":10}',
  ]);

  // 进程结束时最后一行可能没有换行：flush 把它交出去（合法 JSON 会被应用，否则被忽略）。
  lines.flush();
  assert.deepEqual(seen[2], '{"type":"rep');
  assert.equal(seen.length, 3);

  // flush 是幂等的：缓冲区已空时不再产生空行。
  lines.flush();
  assert.equal(seen.length, 3);
});

test('applyProgressToTask：只覆盖阶段、进度、报告三个字段，不碰 status', () => {
  const task = renderTask();
  applyProgressToTask(task, '{"version":1,"type":"stage","stage":"rendering"}');
  applyProgressToTask(task, '{"version":1,"type":"progress","frame":3,"totalFrames":12}');
  applyProgressToTask(task, '{"version":1,"type":"report","text":"报告正文"}');
  applyProgressToTask(task, '不是 JSON');

  assert.equal(task.stage, 'rendering');
  assert.deepEqual(task.progress, { frame: 3, totalFrames: 12, percent: 25 });
  assert.equal(task.report, '报告正文');
  assert.equal(task.status, 'running', '解析层不得改任务状态');
});

test('captureExitFacts：写退出码、结束时刻、日志尾部并复位 paused，不凭空新增字段', () => {
  const task = renderTask();
  task.paused = true;
  const finishedAt = captureExitFacts(task, { exitCode: 1, stderr: 'FFmpeg 报错\n' });
  assert.equal(task.exitCode, 1);
  assert.equal(task.finishedAt, finishedAt);
  assert.equal(task.logs, 'FFmpeg 报错');
  assert.equal(task.paused, false, '进程结束就不可能还在暂停态');
  assert.equal(task.status, 'running', '终态不在这里落定');

  // 预览任务快照没有 paused / lastProgress：共用骨架不得把它们加上去。
  const preview = renderTask();
  delete preview.paused;
  captureExitFacts(preview, { exitCode: 0, stderr: '', finishedAt: '2026-11-28T00:00:00.000Z' });
  assert.equal(Object.hasOwn(preview, 'paused'), false);
  assert.equal(Object.hasOwn(preview, 'lastProgress'), false);
});

test('captureExitFacts：stderr 只留尾部，够诊断又不撑爆响应', () => {
  const task = renderTask();
  const long = `${'x'.repeat(STDERR_TAIL_CHARS + 500)}关键错误`;
  captureExitFacts(task, { exitCode: 3, stderr: long });
  assert.equal(task.logs.length, STDERR_TAIL_CHARS);
  assert.match(task.logs, /关键错误$/);
});

test('snapshotLastProgress：只有显式调用才写最后进度副本', () => {
  const task = renderTask();
  task.progress = { frame: 42, totalFrames: 100, percent: 42 };
  snapshotLastProgress(task);
  assert.deepEqual(task.lastProgress, { frame: 42, totalFrames: 100, percent: 42 });
  // 副本不是同一个对象：后续 progress 变化不应改写历史快照。
  task.progress.frame = 43;
  assert.equal(task.lastProgress.frame, 42);
});

test('settleFailure：报告吸收 stderr、百分比不补到 100、错误文案按优先级取', () => {
  const withStderr = renderTask();
  withStderr.progress = { frame: 50, totalFrames: 100, percent: 50 };
  withStderr.report = '半份报告';
  settleFailure(withStderr, { stderr: 'FFmpeg 退出码 1', exitCode: 3, cliLabel: '渲染 CLI' });
  assert.equal(withStderr.status, 'failure');
  assert.equal(withStderr.progress.percent, 50, '失败不得把百分比补到 100');
  assert.equal(withStderr.report, '半份报告\nFFmpeg 退出码 1');
  assert.equal(withStderr.error, 'FFmpeg 退出码 1');

  // 调用方自述优先于 stderr；都没有才用退出码兜底。
  const withFallback = renderTask();
  settleFailure(withFallback, {
    stderr: '详细日志', fallbackError: '渲染 CLI 启动失败：ENOENT', exitCode: null, cliLabel: '渲染 CLI',
  });
  assert.equal(withFallback.error, '渲染 CLI 启动失败：ENOENT');

  const bare = renderTask();
  settleFailure(bare, { stderr: '   ', exitCode: 9, cliLabel: '预览 CLI' });
  assert.equal(bare.error, '预览 CLI 以退出码 9 结束');
});

test('absorbFailureOutput：只吸收进度与报告，绝不改 status / error（取消进行中专用）', () => {
  const task = renderTask();
  task.progress = { frame: 7, totalFrames: 100, percent: 7 };
  task.report = '';
  absorbFailureOutput(task, '收到 SIGTERM');
  assert.equal(task.status, 'running', '取消终态只能由取消流程落定');
  assert.equal(task.error, undefined);
  assert.equal(task.report, '收到 SIGTERM');
  assert.equal(task.progress.percent, 7);
});
