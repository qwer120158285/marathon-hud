/**
 * 渲染进度事件解析（#35）：一行文本 → 任务状态快照。
 *
 * 只断言模块的公开输出，不读内部变量。协议见 cli/progress.mjs 与 CONTEXT §4.4：
 * 非法 JSON、未知 type、重复帧、乱序帧、缺字段都只忽略该行，不改状态、不抛错。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyProgressLine,
  createProgressSnapshot,
  PROGRESS_VERSION,
  RENDER_STAGES,
  settleProgress,
} from '../editor/render-progress.mjs';
import { PROGRESS_VERSION as CLI_PROGRESS_VERSION } from '../cli/progress.mjs';

const event = (value) => JSON.stringify(value);

// 协议版本与阶段枚举只有一处定义：发射端与消费端必须拿到同一份共享常量。
test('版本号与阶段枚举在发射端与消费端同源（shared/progress-protocol.js）', () => {
  assert.equal(PROGRESS_VERSION, 1, '协议版本变化必须同步升级 shared/progress-protocol.js');
  assert.equal(CLI_PROGRESS_VERSION, PROGRESS_VERSION, '发射端与消费端版本号不得分叉');
  assert.deepEqual([...RENDER_STAGES], ['preparing', 'rendering', 'finalizing'], '阶段枚举与顺序固定');
  assert.ok(Object.isFrozen(RENDER_STAGES), '阶段枚举必须冻结，防止消费端就地改写');
});

test('正常序列：阶段推进、逐帧百分比封顶 99、报告独立保留、成功终态才到 100', () => {
  let snapshot = createProgressSnapshot();
  assert.deepEqual(snapshot, {
    stage: 'preparing',
    progress: { frame: null, totalFrames: null, percent: null },
    report: '',
  });

  snapshot = applyProgressLine(snapshot, event({ version: 1, type: 'stage', stage: 'preparing' }));
  assert.equal(snapshot.stage, 'preparing');
  assert.equal(snapshot.progress.percent, null);

  snapshot = applyProgressLine(snapshot, event({ version: 1, type: 'stage', stage: 'rendering' }));
  assert.equal(snapshot.stage, 'rendering');

  snapshot = applyProgressLine(snapshot, event({ version: 1, type: 'progress', frame: 0, totalFrames: 150 }));
  assert.deepEqual(snapshot.progress, { frame: 0, totalFrames: 150, percent: 0 });

  snapshot = applyProgressLine(snapshot, event({ version: 1, type: 'progress', frame: 74, totalFrames: 150 }));
  assert.deepEqual(snapshot.progress, { frame: 74, totalFrames: 150, percent: 49 });

  snapshot = applyProgressLine(snapshot, event({ version: 1, type: 'progress', frame: 149, totalFrames: 150 }));
  assert.deepEqual(snapshot.progress, { frame: 149, totalFrames: 150, percent: 99 });

  snapshot = applyProgressLine(snapshot, event({ version: 1, type: 'stage', stage: 'finalizing' }));
  assert.equal(snapshot.stage, 'finalizing');
  assert.equal(snapshot.progress.frame, 149);
  assert.equal(snapshot.progress.percent, 99);

  snapshot = applyProgressLine(snapshot, event({ version: 1, type: 'report', text: '成片 out/final.mp4' }));
  assert.equal(snapshot.report, '成片 out/final.mp4');

  snapshot = settleProgress(snapshot, 'success');
  assert.equal(snapshot.progress.percent, 100);
  assert.equal(snapshot.stage, 'finalizing');
  assert.equal(snapshot.report, '成片 out/final.mp4');
});

test('百分比取整：floor 且封顶 99，不靠阶段编造', () => {
  let snapshot = applyProgressLine(createProgressSnapshot(), event({ type: 'stage', stage: 'rendering' }));
  snapshot = applyProgressLine(snapshot, event({ type: 'progress', frame: 1, totalFrames: 3 }));
  assert.equal(snapshot.progress.percent, 33);
  snapshot = applyProgressLine(snapshot, event({ type: 'progress', frame: 2, totalFrames: 2 }));
  assert.equal(snapshot.progress.percent, 99);
});

test('非法 JSON 只忽略该行，不抛错也不改状态', () => {
  const before = createProgressSnapshot();
  assert.doesNotThrow(() => applyProgressLine(before, '{not json'));
  assert.deepEqual(applyProgressLine(before, '{not json'), before);
});

test('未知 type 忽略', () => {
  const before = applyProgressLine(
    createProgressSnapshot(),
    event({ type: 'stage', stage: 'rendering' }),
  );
  assert.deepEqual(applyProgressLine(before, event({ version: 1, type: 'telemetry', frame: 3 })), before);
});

test('未知阶段与回退阶段都忽略', () => {
  const rendering = applyProgressLine(createProgressSnapshot(), event({ type: 'stage', stage: 'rendering' }));
  assert.deepEqual(applyProgressLine(rendering, event({ type: 'stage', stage: 'done' })), rendering);
  assert.deepEqual(applyProgressLine(rendering, event({ type: 'stage', stage: 'preparing' })), rendering);
});

test('重复帧忽略：同一帧号不重复计入', () => {
  let snapshot = createProgressSnapshot();
  snapshot = applyProgressLine(snapshot, event({ type: 'progress', frame: 10, totalFrames: 150 }));
  const after = applyProgressLine(snapshot, event({ type: 'progress', frame: 10, totalFrames: 150 }));
  assert.deepEqual(after, snapshot);
});

test('乱序帧忽略，百分比不倒退', () => {
  let snapshot = createProgressSnapshot();
  snapshot = applyProgressLine(snapshot, event({ type: 'progress', frame: 10, totalFrames: 150 }));
  const before = snapshot.progress.percent;
  snapshot = applyProgressLine(snapshot, event({ type: 'progress', frame: 5, totalFrames: 150 }));
  assert.equal(snapshot.progress.frame, 10);
  assert.equal(snapshot.progress.percent, before);
});

test('缺字段或非法字段忽略', () => {
  const before = createProgressSnapshot();
  assert.deepEqual(applyProgressLine(before, event({ type: 'progress', frame: 10 })), before);
  assert.deepEqual(applyProgressLine(before, event({ type: 'progress', totalFrames: 10 })), before);
  assert.deepEqual(applyProgressLine(before, event({ type: 'progress', frame: 1.5, totalFrames: 10 })), before);
  assert.deepEqual(applyProgressLine(before, event({ type: 'progress', frame: -1, totalFrames: 10 })), before);
  assert.deepEqual(applyProgressLine(before, event({ type: 'progress', frame: 1, totalFrames: 0 })), before);
  assert.deepEqual(applyProgressLine(before, event({ type: 'report' })), before);
  assert.deepEqual(applyProgressLine(before, event({ type: 'report', text: 42 })), before);
});

test('空行与空白行忽略', () => {
  const before = createProgressSnapshot();
  assert.deepEqual(applyProgressLine(before, ''), before);
  assert.deepEqual(applyProgressLine(before, '   \r'), before);
});

test('totalFrames 变化以最后一次合法值为准，但百分比不回退', () => {
  let snapshot = createProgressSnapshot();
  snapshot = applyProgressLine(snapshot, event({ type: 'progress', frame: 10, totalFrames: 100 }));
  assert.equal(snapshot.progress.percent, 10);

  snapshot = applyProgressLine(snapshot, event({ type: 'progress', frame: 11, totalFrames: 200 }));
  assert.equal(snapshot.progress.frame, 11);
  assert.equal(snapshot.progress.totalFrames, 200);
  assert.equal(snapshot.progress.percent, 10, '按新总数算出的 5% 不得覆盖已记录的 10%');
});

test('失败终态保持最后已知百分比，绝不置 100', () => {
  let snapshot = applyProgressLine(createProgressSnapshot(), event({ type: 'progress', frame: 99, totalFrames: 100 }));
  snapshot = settleProgress(snapshot, 'failure');
  assert.equal(snapshot.progress.percent, 99);
});

test('快照不可被外部修改后复用（每次返回新对象）', () => {
  const before = createProgressSnapshot();
  const after = applyProgressLine(before, event({ type: 'progress', frame: 1, totalFrames: 10 }));
  assert.notEqual(after, before);
  assert.deepEqual(before.progress, { frame: null, totalFrames: null, percent: null });
});
