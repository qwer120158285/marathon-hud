/**
 * Phase 2 / ADR-0027 决策 1/2：镜头编排是项目级、引擎无关的数据。
 *
 * 独立真值：ADR-0027「模型边界」列举的领域对象；CameraShot 必须能由绝对时间
 * 求值；领域对象不得含 Three.js 运行时类型。这里只测公共构造器与 schema 校验，
 * 不读取内部实现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAMERA_TIMELINE_SCHEMA_VERSION,
  SHOT_KINDS,
  EASING_KINDS,
  TRANSITION_KINDS,
  createCameraPose,
  createCameraShot,
  createCameraTimeline,
  validateCameraTimelineSchema,
} from '../modules/race-3d/camera/model.mjs';

function enu(e, n, u) { return { e, n, u }; }

function poseAt(atMs, e, n, u, options = {}) {
  return createCameraPose({
    atMs,
    position: enu(e, n, u),
    target: enu(0, 0, 0),
    ...options,
  });
}

function minimalShot(overrides = {}) {
  const merged = {
    id: 'shot-1',
    kind: 'cityPanorama',
    startMs: 0,
    durationMs: 2000,
    easing: 'linear',
    transition: { kind: 'cut' },
    ...overrides,
  };
  const endMs = merged.startMs + merged.durationMs;
  return createCameraShot({
    ...merged,
    keyframes: overrides.keyframes ?? [poseAt(merged.startMs, 100, 0, 60), poseAt(endMs, 80, 20, 60)],
  });
}

test('镜头 schema 与枚举版本化，涵盖 ADR-0027 的基础镜头类型与转场', () => {
  assert.equal(CAMERA_TIMELINE_SCHEMA_VERSION, '1.0');
  for (const kind of ['cityPanorama', 'startDive', 'routeCruise', 'landmarkOrbit', 'lowFlyby', 'finishRise']) {
    assert.ok(SHOT_KINDS.includes(kind), `缺少基础镜头类型 ${kind}`);
  }
  for (const easing of ['linear', 'easeInOutCubic', 'easeOutCubic']) {
    assert.ok(EASING_KINDS.includes(easing), `缺少缓动 ${easing}`);
  }
  for (const transition of ['cut', 'dissolve']) {
    assert.ok(TRANSITION_KINDS.includes(transition), `缺少转场 ${transition}`);
  }
});

test('CameraTimeline 是冻结的纯对象，按绝对时间排序且不引用 Three.js 运行时类型', () => {
  const timeline = createCameraTimeline({
    id: 'guangzhou-preview',
    name: '赛事预览初稿',
    shots: [minimalShot({ id: 'second', startMs: 2000 }), minimalShot({ id: 'first', startMs: 0 })],
  });

  assert.equal(timeline.schemaVersion, CAMERA_TIMELINE_SCHEMA_VERSION);
  assert.deepEqual(timeline.shots.map((shot) => shot.id), ['first', 'second']);
  assert.ok(Object.isFrozen(timeline));
  assert.ok(Object.isFrozen(timeline.shots));
  assert.ok(Object.isFrozen(timeline.shots[0].keyframes));

  const serialized = JSON.stringify(timeline);
  for (const forbidden of ['Object3D', 'Vector3', 'Camera', 'isObject3D', 'uuid']) {
    assert.ok(!serialized.includes(forbidden), `领域对象泄漏运行时类型 ${forbidden}`);
  }
  assert.throws(() => { timeline.shots[0].id = 'mutated'; }, TypeError);
});

test('关键帧时间必须落在 Shot 区间内且严格递增，Shot 之间不得重叠', () => {
  assert.throws(
    () => minimalShot({ keyframes: [poseAt(0, 0, 0, 0), poseAt(2500, 0, 0, 0)] }),
    /关键帧.*区间|超出.*区间/,
  );
  assert.throws(
    () => minimalShot({ keyframes: [poseAt(1000, 0, 0, 0), poseAt(1000, 0, 0, 0)] }),
    /严格递增/,
  );
  assert.throws(
    () => createCameraTimeline({
      id: 'overlap',
      shots: [minimalShot({ id: 'a', startMs: 0 }), minimalShot({ id: 'b', startMs: 1000 })],
    }),
    /重叠/,
  );
});

test('锚点可为 ENU 点、地标引用或路线里程引用；未知类型被拒绝', () => {
  const withAnchors = minimalShot({
    keyframes: [
      createCameraPose({
        atMs: 0,
        position: { type: 'landmark', landmarkId: 'tianhe-south-square', offset: enu(20, 0, 40) },
        target: { type: 'route', mileageMeters: 1250, offset: enu(0, 0, 2) },
      }),
      poseAt(2000, 10, 10, 30),
    ],
  });
  const [first] = withAnchors.keyframes;
  assert.equal(first.position.type, 'landmark');
  assert.equal(first.target.type, 'route');
  assert.equal(first.target.mileageMeters, 1250);

  assert.throws(
    () => createCameraPose({
      atMs: 0,
      position: { type: 'gps', coordinates: [113.3, 23.1] },
      target: enu(0, 0, 0),
    }),
    /锚点类型/,
  );
});

test('schema 校验拒绝缺字段、非法枚举与非有限数值，且不改写入参', () => {
  const timeline = createCameraTimeline({ id: 'valid', shots: [minimalShot()] });
  assert.deepEqual(validateCameraTimelineSchema(timeline), []);

  const bad = structuredClone(timeline);
  bad.schemaVersion = '9.9';
  bad.shots[0].kind = 'teleport';
  bad.shots[0].keyframes[0].position.e = Number.NaN;
  delete bad.shots[0].easing;
  const before = JSON.stringify(bad);
  const issues = validateCameraTimelineSchema(bad);
  assert.ok(issues.some((issue) => issue.path.includes('schemaVersion')));
  assert.ok(issues.some((issue) => issue.path.includes('kind')));
  assert.ok(issues.some((issue) => issue.path.includes('position')));
  assert.ok(issues.some((issue) => issue.path.includes('easing')));
  assert.equal(JSON.stringify(bad), before, '校验器不得修改传入对象');
});

test('schema 闸门拦截构造期已拒绝的结构缺陷：关键帧不足/重叠/转场时长', () => {
  const valid = createCameraTimeline({ id: 'valid', shots: [minimalShot()] });
  const withoutFrames = structuredClone(valid);
  withoutFrames.shots[0].keyframes = [withoutFrames.shots[0].keyframes[0]];
  assert.ok(validateCameraTimelineSchema(withoutFrames).some((i) => i.path.includes('keyframes')),
    '只有一个关键帧必须被拒绝');

  const nonMonotonic = structuredClone(valid);
  nonMonotonic.shots[0].keyframes[1].atMs = 0;
  assert.ok(validateCameraTimelineSchema(nonMonotonic).some((i) => i.path.includes('atMs')),
    '关键帧非严格递增必须被拒绝');

  const overlapping = structuredClone(valid);
  overlapping.shots.push(structuredClone(overlapping.shots[0]));
  overlapping.shots[1].id = 'second';
  overlapping.shots[1].startMs = 1000;
  assert.ok(validateCameraTimelineSchema(overlapping).some((i) => i.path.includes('overlap')),
    '重叠 Shot 必须被拒绝');

  const badDissolve = structuredClone(valid);
  badDissolve.shots[0].transition = { kind: 'dissolve', durationMs: -1 };
  assert.ok(validateCameraTimelineSchema(badDissolve).some((i) => i.path.includes('durationMs')),
    'dissolve 负时长必须被拒绝');
});
