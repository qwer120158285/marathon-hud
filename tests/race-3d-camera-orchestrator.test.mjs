/**
 * Phase 2 / ADR-0027 决策 3、5：自动编排器生成可编辑初稿；赛事预览不依赖 TCX。
 *
 * 独立真值：ADR 列出的六种基础镜头类型、显式给出的时间预算、里程节点顺序。
 * 断言只看公共产物（CameraTimeline）与确定性，不读取内部实现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SHOT_KINDS, validateCameraTimelineSchema } from '../modules/race-3d/camera/model.mjs';
import { composePreviewTimeline } from '../modules/race-3d/camera/orchestrator.mjs';

const previewInput = {
  id: 'guangzhou-preview',
  name: '广州起点赛事预览',
  start: { e: 0, n: 0, u: 5 },
  finish: { e: 900, n: 400, u: 6 },
  landmarks: [
    { id: 'tianhe-south-square', position: { e: 0, n: 0, u: 5 }, category: 'start' },
    { id: 'tianhe-sports-center', position: { e: 180, n: 60, u: 12 }, category: 'stadium' },
    { id: 'victoria-plaza', position: { e: 310, n: 290, u: 10 }, category: 'plaza' },
  ],
  routeSegments: [
    { startMileageMeters: 0, endMileageMeters: 300 },
    { startMileageMeters: 300, endMileageMeters: 950 },
  ],
  milestones: [{ mileageMeters: 300 }, { mileageMeters: 950 }],
  fps: 30,
  shotBudgetMs: {
    cityPanorama: 3000, startDive: 2000, routeCruise: 4000,
    landmarkOrbit: 2000, lowFlyby: 3000, finishRise: 2000,
  },
};

test('赛事预览编排覆盖六种基础镜头，按绝对时间连续排列且不重叠', () => {
  const timeline = composePreviewTimeline(previewInput);
  assert.deepEqual(validateCameraTimelineSchema(timeline), []);
  assert.equal(timeline.shots.length, 7, '两段路 → 两次巡航，其余镜头各一次');

  const kinds = timeline.shots.map((shot) => shot.kind);
  assert.equal(kinds[0], 'cityPanorama');
  assert.equal(kinds[1], 'startDive');
  assert.ok(kinds.includes('routeCruise'));
  assert.ok(kinds.includes('landmarkOrbit'));
  assert.ok(kinds.includes('lowFlyby'));
  assert.equal(kinds[kinds.length - 1], 'finishRise');
  for (const kind of kinds) assert.ok(SHOT_KINDS.includes(kind));

  for (let i = 1; i < timeline.shots.length; i += 1) {
    const previous = timeline.shots[i - 1];
    assert.equal(
      timeline.shots[i].startMs,
      previous.startMs + previous.durationMs,
      `${timeline.shots[i].id} 必须紧接上一镜头`,
    );
  }
  assert.equal(timeline.shots[0].startMs, 0);
});

test('巡航镜头引用路线里程锚点，地标镜头引用地标 id；均不内联 TCX 数据', () => {
  const timeline = composePreviewTimeline(previewInput);
  const cruise = timeline.shots.filter((shot) => shot.kind === 'routeCruise');
  assert.equal(cruise.length, 2);
  assert.equal(cruise[0].keyframes[0].position.type, 'route');
  assert.equal(cruise[0].keyframes[0].position.mileageMeters, 0);
  assert.equal(cruise[1].keyframes[0].position.mileageMeters, 300);
  assert.equal(cruise[1].keyframes[1].position.mileageMeters, 950);

  const orbit = timeline.shots.find((shot) => shot.kind === 'landmarkOrbit');
  assert.equal(orbit.keyframes[0].target.type, 'landmark');
  assert.equal(orbit.keyframes[0].target.landmarkId, 'tianhe-sports-center');

  const serialized = JSON.stringify(timeline);
  for (const forbidden of ['trackpoint', 'TCX', 'heartRate', 'cadence']) {
    assert.ok(!serialized.toLowerCase().includes(forbidden.toLowerCase()), `预览初稿不应含 ${forbidden}`);
  }
});

test('里程节点在无路段表时派生巡航段；fps 将镜头时长对齐整帧', () => {
  const fromMilestones = composePreviewTimeline({
    id: 'from-milestones',
    start: { e: 0, n: 0, u: 5 },
    finish: { e: 600, n: 0, u: 5 },
    milestones: [{ mileageMeters: 0 }, { mileageMeters: 250 }, { mileageMeters: 600 }],
    fps: 25,
    shotBudgetMs: {
      cityPanorama: 400, startDive: 250, routeCruise: 1000,
      landmarkOrbit: 250, lowFlyby: 250, finishRise: 250,
    },
  });
  const cruise = fromMilestones.shots.filter((shot) => shot.kind === 'routeCruise');
  assert.equal(cruise.length, 2, '三段里程节点 → 两段巡航');
  assert.equal(cruise[0].keyframes[0].position.mileageMeters, 0);
  assert.equal(cruise[0].keyframes[1].position.mileageMeters, 250);
  assert.equal(cruise[1].keyframes[1].position.mileageMeters, 600);
  for (const shot of fromMilestones.shots) {
    assert.equal(shot.durationMs % 40, 0, '25 fps 下时长必须是 40 ms 整帧');
  }
});

test('编排确定性：相同输入字节一致，可变参数驱动不同产物', () => {
  const a = composePreviewTimeline(previewInput);
  const b = composePreviewTimeline(structuredClone(previewInput));
  assert.equal(JSON.stringify(a), JSON.stringify(b));

  const shorter = composePreviewTimeline({
    ...previewInput,
    shotBudgetMs: { ...previewInput.shotBudgetMs, cityPanorama: 1500 },
  });
  assert.notEqual(JSON.stringify(a), JSON.stringify(shorter));
  assert.equal(shorter.shots[0].durationMs, 1500);
});

test('缺少里程节点或地标时回退到显式起终点，仍可生成合法初稿', () => {
  const minimal = composePreviewTimeline({
    id: 'minimal',
    start: { e: 0, n: 0, u: 5 },
    finish: { e: 500, n: 0, u: 5 },
    fps: 30,
  });
  assert.deepEqual(validateCameraTimelineSchema(minimal), []);
  assert.equal(minimal.shots.length, 4, '无路段/地标时保留全景、俯冲、掠过、拉升');
  const last = minimal.shots[minimal.shots.length - 1];
  assert.equal(last.kind, 'finishRise');
  assert.deepEqual(last.keyframes[last.keyframes.length - 1].position, { type: 'point', e: 500, n: 0, u: 55 });
});
