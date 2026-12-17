/**
 * 接缝 1：路线领域模型 + 距离→顶点索引（先红后绿）。
 *
 * 独立真值全部手算：折线 (0,0)→(100,0)→(100,100) 的段长为 100/100，
 * 里程 50 与 150 的中点分别是 (50,0) 与 (100,50)。测试不复用被测代码里的公式。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRaceRoute,
  positionAtMileage,
  validateRaceRouteSchema,
  ROUTE_SOURCES,
} from '../modules/race-3d/route/model.mjs';

function point(e, n, u = 0, extra = {}) {
  return { position: { e, n, u }, ...extra };
}

function rightAngle(overrides = {}) {
  return createRaceRoute({
    id: 'r1',
    source: 'official',
    points: [point(0, 0), point(100, 0), point(100, 100)],
    ...overrides,
  });
}

test('路线点按 ENU 折线累计里程，索引命中手算中点', () => {
  const route = rightAngle();
  assert.equal(route.totalMeters, 200);
  assert.deepEqual(route.segmentLengths, [100, 100]);
  assert.deepEqual(route.cumulativeMeters, [0, 100, 200]);

  const at50 = positionAtMileage(route, 50);
  assert.deepEqual(at50.position, { e: 50, n: 0, u: 0 });
  assert.equal(at50.segmentIndex, 0);
  assert.equal(at50.ratio, 0.5);

  const at150 = positionAtMileage(route, 150);
  assert.deepEqual(at150.position, { e: 100, n: 50, u: 0 });
  assert.equal(at150.segmentIndex, 1);
  assert.equal(at150.ratio, 0.5);
});

test('里程越界钳制到端点，端点落在顶点上不产生浮点误差', () => {
  const route = rightAngle();
  assert.deepEqual(positionAtMileage(route, -20).position, { e: 0, n: 0, u: 0 });
  assert.deepEqual(positionAtMileage(route, 9999).position, { e: 100, n: 100, u: 0 });
  assert.deepEqual(positionAtMileage(route, 100).position, { e: 100, n: 0, u: 0 });
  assert.equal(positionAtMileage(route, 100).segmentIndex, 1);
  assert.equal(positionAtMileage(route, 100).ratio, 0);
});

test('两种来源语义并存：官方里程与 TCX 时间都是点上的独立字段', () => {
  const route = createRaceRoute({
    id: 'r2',
    source: 'tcx',
    points: [
      { position: { e: 0, n: 0, u: 0 }, mileageMeters: 12, timeMs: 0 },
      { position: { e: 60, n: 80, u: 2 }, mileageMeters: 75, timeMs: 20_000 },
    ],
  });
  assert.equal(route.totalMeters, 100); // 几何累计，与设备里程 75 不混用
  assert.equal(route.points[0].mileageMeters, 12);
  assert.equal(route.points[1].timeMs, 20_000);
  assert.deepEqual(positionAtMileage(route, 50).position, { e: 30, n: 40, u: 1 });
});

test('断笔段不插值：gapBefore 的点与上一点之间不产生虚构位置', () => {
  const route = createRaceRoute({
    id: 'r3',
    source: 'tcx',
    points: [point(0, 0), point(100, 0), point(100, 100, 0, { gapBefore: true })],
  });
  const inside = positionAtMileage(route, 150);
  assert.equal(inside.gap, true);
  assert.equal(inside.position, null);
  assert.equal(inside.segmentIndex, 1);
  assert.deepEqual(positionAtMileage(route, 50).position, { e: 50, n: 0, u: 0 });
});

test('领域对象是冻结纯数据，不含 Three.js 对象或运行时引用', () => {
  const route = rightAngle();
  assert.ok(Object.isFrozen(route));
  assert.ok(Object.isFrozen(route.points));
  assert.ok(Object.isFrozen(route.points[0]));
  assert.ok(Object.isFrozen(route.points[0].position));
  const json = JSON.stringify(route);
  for (const forbidden of ['Object3D', 'Vector3', 'uuid', 'matrixWorld']) {
    assert.ok(!json.includes(forbidden), `序列化结果不应含 ${forbidden}`);
  }
});

test('schema 闸门：来源枚举、点数量、坐标与里程语义', () => {
  assert.deepEqual(ROUTE_SOURCES, ['official', 'tcx']);
  const valid = validateRaceRouteSchema(rightAngle());
  assert.deepEqual(valid, []);

  assert.ok(validateRaceRouteSchema({ ...rightAngle(), source: 'gpx' }).length > 0);
  assert.ok(validateRaceRouteSchema({ ...rightAngle(), points: [point(0, 0)] }).length > 0);
  assert.ok(validateRaceRouteSchema({
    ...rightAngle(),
    points: [{ position: { e: Number.NaN, n: 0, u: 0 } }, point(100, 0), point(100, 100)],
  }).length > 0);
  assert.ok(validateRaceRouteSchema({
    ...rightAngle(),
    points: [point(0, 0, 0, { mileageMeters: -1 }), point(100, 0), point(100, 100)],
  }).length > 0);
});
