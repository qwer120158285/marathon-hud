/**
 * 抽帧预览活动流（ADR-0013）：preview-frame 事件的纯投影。
 *
 * 期望值来源：CLI 在每张预览图写完后发一条 `preview-frame`，服务端把它投影成
 * 活动流条目 + 可立刻展示的图片；它与 `progress` 严格分离，不参与百分比。
 * 这里只测纯模块，HTTP 接缝由 preview-task.test.mjs 覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  appendActivityEvent,
  applyPreviewActivityToTask,
  PREVIEW_ACTIVITY_LIMIT,
} from '../editor/preview-activity.mjs';
import { applyProgressLine, createProgressSnapshot } from '../editor/render-progress.mjs';
import { WARNING_EVENT } from '../shared/progress-protocol.js';

const AT = () => '2026-11-28T20:22:15.000Z';
const urlFor = (frame) => `/api/preview/image?path=out/preview/x/frame-${String(frame).padStart(6, '0')}.png`;

function task() {
  return { events: [], images: [] };
}

const frameEvent = (index, total, frameIndex, timeSec = frameIndex / 30) =>
  JSON.stringify({ version: 1, type: 'preview-frame', index, total, frameIndex, timeSec });
const warningEvent = (text) => JSON.stringify({ version: 1, type: WARNING_EVENT, text });

test('warning 投影成一条提示活动，不改图片与帧进度', () => {
  const warningText = '源视频色深 10 bit（hevc yuv420p10le）：出片前需准备 8 bit 副本';
  const target = { ...task(), progress: { frame: null, totalFrames: null, percent: null } };
  applyPreviewActivityToTask(target, warningEvent(warningText), { at: AT, toImageUrl: urlFor });

  assert.equal(target.events.length, 1);
  assert.equal(target.events[0].kind, 'warning');
  assert.equal(target.events[0].text, warningText);
  assert.equal(target.events[0].at, AT());
  assert.deepEqual(target.images, [], '提示不产生预览图');
  assert.deepEqual(target.progress, { frame: null, totalFrames: null, percent: null });

  const snapshot = createProgressSnapshot();
  assert.equal(applyProgressLine(snapshot, warningEvent(warningText)), snapshot, '提示不进入进度消费者');
  assert.equal(snapshot.progress.percent, null);
  assert.equal(snapshot.progress.frame, null);
});

test('preview-frame 投影成一条活动流条目与一张可展示图片', () => {
  const target = task();
  applyPreviewActivityToTask(target, frameEvent(1, 7, 0, 0), { at: AT, toImageUrl: urlFor });

  assert.equal(target.events.length, 1);
  assert.equal(target.events[0].kind, 'frame');
  assert.equal(target.events[0].index, 1);
  assert.equal(target.events[0].total, 7);
  assert.equal(target.events[0].frameIndex, 0);
  assert.equal(target.events[0].text, '第 1/7 张完成 · 帧 0 · 0.000 s');
  assert.deepEqual(target.images, [{
    index: 1, total: 7, frameIndex: 0, timeSec: 0, url: urlFor(0),
  }]);
});

test('阶段事件只记一次，重复阶段不刷屏', () => {
  const target = task();
  const line = JSON.stringify({ version: 1, type: 'stage', stage: 'rendering', at: 1 });
  applyPreviewActivityToTask(target, line, { at: AT });
  applyPreviewActivityToTask(target, line, { at: AT });

  assert.equal(target.events.length, 1);
  assert.equal(target.events[0].kind, 'stage');
  assert.equal(target.events[0].stage, 'rendering');
  assert.match(target.events[0].text, /抽帧/);
});

test('非法与不相关行只忽略：非法 JSON / 未知 type / 缺字段 / 重复帧号', () => {
  const target = task();
  const lines = [
    'not json',
    '',
    JSON.stringify({ version: 1, type: 'unknown' }),
    JSON.stringify({ version: 1, type: 'preview-frame', index: 1 }),
    frameEvent(1, 7, 0),
    frameEvent(2, 7, 0), // 同一帧号不重复追加图片
    JSON.stringify({ version: 2, type: 'preview-frame', index: 3, total: 7, frameIndex: 100, timeSec: 3 }),
  ];
  for (const line of lines) applyPreviewActivityToTask(target, line, { at: AT, toImageUrl: urlFor });

  assert.equal(target.events.length, 1, '只有第一条合法事件被记下');
  assert.equal(target.images.length, 1, '重复帧号不追加第二张图');
});

test('preview-frame 绝不进入 progress 消费者，不产生百分比', () => {
  const snapshot = createProgressSnapshot();
  const next = applyProgressLine(snapshot, frameEvent(3, 7, 1800, 60));

  assert.equal(next, snapshot, '未知 type 应原样返回，不改任何进度字段');
  assert.equal(next.progress.percent, null);
  assert.equal(next.progress.frame, null);
});

test('活动流保留上限：超过 100 条只留最近 100 条', () => {
  const target = task();
  for (let i = 1; i <= PREVIEW_ACTIVITY_LIMIT + 20; i += 1) {
    appendActivityEvent(target, { at: AT(), kind: 'frame', text: `第 ${i} 张` });
  }

  assert.equal(target.events.length, PREVIEW_ACTIVITY_LIMIT);
  assert.equal(target.events[0].text, '第 21 张');
  assert.equal(target.events.at(-1).text, `第 ${PREVIEW_ACTIVITY_LIMIT + 20} 张`);
});

test('warning 投影同样守住 100 条上限，且不追加图片', () => {
  const target = task();
  for (let i = 1; i <= PREVIEW_ACTIVITY_LIMIT + 20; i += 1) {
    applyPreviewActivityToTask(target, warningEvent(`规格提示 ${i}`), { at: AT, toImageUrl: urlFor });
  }

  assert.equal(target.events.length, PREVIEW_ACTIVITY_LIMIT);
  assert.equal(target.events[0].text, '规格提示 21');
  assert.equal(target.events.at(-1).text, `规格提示 ${PREVIEW_ACTIVITY_LIMIT + 20}`);
  assert.ok(target.events.every((event) => event.kind === 'warning'));
  assert.deepEqual(target.images, []);
});
