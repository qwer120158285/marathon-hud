/**
 * Phase 2 / ADR-0027 决策 6：编辑器预览与正式渲染共用同一时间轴求值器。
 *
 * 独立真值：手算的缓动值（easeInOutCubic(0.25)=0.0625、easeOutCubic(0.5)=0.875）、
 * 线性插值中点、锚点偏移的代数和、转场中点 50/50 混合。不复用被测公式拼期望值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createCameraPose,
  createCameraShot,
  createCameraTimeline,
} from '../modules/race-3d/camera/model.mjs';
import { evaluateTimeline } from '../modules/race-3d/camera/evaluator.mjs';

function pose(atMs, position, target = { e: 0, n: 0, u: 0 }, extra = {}) {
  return createCameraPose({ atMs, position, target, ...extra });
}

const context = {
  landmarks: {
    'tianhe-south-square': { e: 100, n: 50, u: 10 },
  },
  routePositionAt(mileageMeters) {
    return { e: mileageMeters, n: 0, u: 5 };
  },
};

test('线性插值：关键帧中点得到各分量的算术平均，时间落在 Shot 外时钳制', () => {
  const timeline = createCameraTimeline({
    id: 'linear',
    shots: [createCameraShot({
      id: 'a', kind: 'routeCruise', startMs: 0, durationMs: 2000,
      keyframes: [
        pose(0, { e: 0, n: 0, u: 10 }, { e: 0, n: 0, u: 0 }, { fovDegrees: 60, rollDegrees: 0 }),
        pose(2000, { e: 100, n: 60, u: 30 }, { e: 20, n: 40, u: 8 }, { fovDegrees: 80, rollDegrees: 10 }),
      ],
    })],
  });

  const mid = evaluateTimeline(timeline, 1000, context);
  assert.deepEqual(mid.position, { e: 50, n: 30, u: 20 }, '位置三轴均取中点');
  assert.deepEqual(mid.target, { e: 10, n: 20, u: 4 });
  assert.equal(mid.fovDegrees, 70);
  assert.equal(mid.rollDegrees, 5);
  assert.equal(mid.shotId, 'a');

  assert.deepEqual(evaluateTimeline(timeline, -500, context).position, { e: 0, n: 0, u: 10 });
  assert.deepEqual(evaluateTimeline(timeline, 99999, context).position, { e: 100, n: 60, u: 30 });
});

test('缓动独立真值：easeInOutCubic(0.25)=0.0625，easeOutCubic(0.5)=0.875', () => {
  const make = (easing) => createCameraTimeline({
    id: easing,
    shots: [createCameraShot({
      id: 'eased', kind: 'lowFlyby', startMs: 0, durationMs: 1000, easing,
      keyframes: [pose(0, { e: 0, n: 0, u: 0 }), pose(1000, { e: 100, n: 0, u: 0 })],
    })],
  });

  assert.equal(evaluateTimeline(make('easeInOutCubic'), 250, context).position.e, 6.25);
  assert.equal(evaluateTimeline(make('easeOutCubic'), 500, context).position.e, 87.5);
  assert.equal(evaluateTimeline(make('linear'), 250, context).position.e, 25);
});

test('锚点解析：地标与路线里程按 id/里程解析并叠加偏移，缺引用时明确失败', () => {
  const timeline = createCameraTimeline({
    id: 'anchors',
    shots: [createCameraShot({
      id: 'orbit', kind: 'landmarkOrbit', startMs: 0, durationMs: 1000,
      keyframes: [
        pose(0,
          { type: 'landmark', landmarkId: 'tianhe-south-square', offset: { e: 20, n: 0, u: 30 } },
          { type: 'route', mileageMeters: 800, offset: { e: 0, n: -5, u: 2 } }),
        pose(1000,
          { type: 'route', mileageMeters: 1000 },
          { type: 'landmark', landmarkId: 'tianhe-south-square' }),
      ],
    })],
  });

  const start = evaluateTimeline(timeline, 0, context);
  assert.deepEqual(start.position, { e: 120, n: 50, u: 40 }, '地标位置 + 偏移');
  assert.deepEqual(start.target, { e: 800, n: -5, u: 7 }, '路线里程位置 + 偏移');

  const end = evaluateTimeline(timeline, 1000, context);
  assert.deepEqual(end.position, { e: 1000, n: 0, u: 5 });

  assert.throws(
    () => evaluateTimeline(timeline, 0, { landmarks: {}, routePositionAt: () => null }),
    /地标.*tianhe-south-square|无法解析/,
  );
});

test('转场：cut 在边界直接切换，dissolve 在边界处与前镜头位姿 50/50 混合', () => {
  const first = createCameraShot({
    id: 'first', kind: 'cityPanorama', startMs: 0, durationMs: 1000,
    keyframes: [pose(0, { e: 0, n: 0, u: 100 }), pose(1000, { e: 100, n: 0, u: 100 })],
  });
  const dissolve = createCameraShot({
    id: 'dissolve', kind: 'startDive', startMs: 1000, durationMs: 1000,
    transition: { kind: 'dissolve', durationMs: 400 },
    keyframes: [pose(1000, { e: 300, n: 0, u: 20 }), pose(2000, { e: 300, n: 0, u: 20 })],
  });
  const timeline = createCameraTimeline({ id: 'transitions', shots: [first, dissolve] });

  assert.equal(evaluateTimeline(timeline, 1000, context).shotId, 'dissolve');
  assert.deepEqual(
    evaluateTimeline(timeline, 1200, context).position,
    { e: 200, n: 0, u: 60 },
    '前一镜头末帧 (100,0,100) 与当前镜头 (300,0,20) 的中点',
  );
  assert.deepEqual(
    evaluateTimeline(timeline, 1400, context).position,
    { e: 300, n: 0, u: 20 },
    '转场结束后完全使用当前镜头位姿',
  );

  const cut = createCameraTimeline({
    id: 'cut',
    shots: [first, createCameraShot({
      id: 'cut-shot', kind: 'finishRise', startMs: 1000, durationMs: 1000,
      keyframes: [pose(1000, { e: 300, n: 0, u: 20 }), pose(2000, { e: 300, n: 0, u: 0 })],
    })],
  });
  assert.deepEqual(evaluateTimeline(cut, 1000, context).position, { e: 300, n: 0, u: 20 });
});

test('确定性：相同绝对时间求值结果深相等、冻结，且不泄漏运行时类型', () => {
  const timeline = createCameraTimeline({
    id: 'deterministic',
    shots: [createCameraShot({
      id: 'cruise', kind: 'routeCruise', startMs: 0, durationMs: 1000,
      keyframes: [
        pose(0, { type: 'route', mileageMeters: 0 }, { type: 'landmark', landmarkId: 'tianhe-south-square' }),
        pose(1000, { type: 'route', mileageMeters: 500 }),
      ],
    })],
  });

  const a = evaluateTimeline(timeline, 300, context);
  const b = evaluateTimeline(timeline, 300, context);
  assert.deepEqual(a, b);
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.position));
  assert.ok(!JSON.stringify(a).includes('Vector3'));
  assert.notEqual(a, b, '每次求值返回独立对象，避免调用方相互污染');
});
