/**
 * 接缝 3：路线三层表现（先红后绿）。
 * 完整路线 / 已完成路线 / 当前位置标记；断笔段不生成已完成折线。
 * 独立真值：手算中点与已完成的顶点序列，不复用被测函数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createRaceRoute } from '../modules/race-3d/route/model.mjs';
import { buildRouteLayers } from '../modules/race-3d/route/layers.mjs';

const route = createRaceRoute({
  id: 'layers',
  source: 'official',
  points: [
    { position: { e: 0, n: 0, u: 0 } },
    { position: { e: 100, n: 0, u: 0 } },
    { position: { e: 100, n: 100, u: 0 } },
  ],
});

test('完整路线始终是全部顶点；已完成路线按当前里程裁剪', () => {
  const half = buildRouteLayers(route, 50);
  assert.deepEqual(half.full, [
    { e: 0, n: 0, u: 0 }, { e: 100, n: 0, u: 0 }, { e: 100, n: 100, u: 0 },
  ]);
  assert.deepEqual(half.completed, [
    { e: 0, n: 0, u: 0 }, { e: 50, n: 0, u: 0 },
  ]);
  assert.deepEqual(half.marker, { e: 50, n: 0, u: 0 });
  assert.equal(half.mileageMeters, 50);
});

test('起点 0 米：已完成只有起点，标记与起点重合', () => {
  const start = buildRouteLayers(route, 0);
  assert.deepEqual(start.completed, [{ e: 0, n: 0, u: 0 }]);
  assert.deepEqual(start.marker, { e: 0, n: 0, u: 0 });
});

test('终点 200 米：已完成覆盖全部顶点，无重复末端点', () => {
  const done = buildRouteLayers(route, 200);
  assert.deepEqual(done.completed, [
    { e: 0, n: 0, u: 0 }, { e: 100, n: 0, u: 0 }, { e: 100, n: 100, u: 0 },
  ]);
  assert.deepEqual(done.marker, { e: 100, n: 100, u: 0 });
});

test('越界里程钳制到端点，不产生路线外的标记', () => {
  assert.deepEqual(buildRouteLayers(route, -10).marker, { e: 0, n: 0, u: 0 });
  assert.deepEqual(buildRouteLayers(route, 9999).marker, { e: 100, n: 100, u: 0 });
});

test('断笔段：已完成路线止于缺口前，标记为空（不画虚构轨迹）', () => {
  const gapped = createRaceRoute({
    id: 'gapped',
    source: 'tcx',
    points: [
      { position: { e: 0, n: 0, u: 0 } },
      { position: { e: 100, n: 0, u: 0 } },
      { position: { e: 100, n: 100, u: 0 }, gapBefore: true },
    ],
  });
  const state = buildRouteLayers(gapped, 150);
  assert.deepEqual(state.full.length, 3);
  assert.deepEqual(state.completed, [
    { e: 0, n: 0, u: 0 }, { e: 100, n: 0, u: 0 },
  ]);
  assert.equal(state.marker, null);
  assert.equal(state.gap, true);
});

test('越过缺口后已完成路线仍止于缺口前，不重新连线', () => {
  const gapped = createRaceRoute({
    id: 'gapped-after',
    source: 'tcx',
    points: [
      { position: { e: 0, n: 0, u: 0 } },
      { position: { e: 100, n: 0, u: 0 } },
      { position: { e: 100, n: 100, u: 0 }, gapBefore: true },
      { position: { e: 200, n: 100, u: 0 } },
    ],
  });
  const after = buildRouteLayers(gapped, 250);
  assert.equal(after.gap, false);
  assert.ok(after.marker !== null, '越过缺口后当前位置仍应可见');
  assert.deepEqual(after.completed, [
    { e: 0, n: 0, u: 0 }, { e: 100, n: 0, u: 0 },
  ], '已完成段不得跨缺口重连');
});

test('三层状态冻结且逐帧确定性', () => {
  const a = buildRouteLayers(route, 37);
  const b = buildRouteLayers(route, 37);
  assert.deepEqual(a, b);
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.full));
  assert.ok(Object.isFrozen(a.completed));
  assert.ok(Object.isFrozen(a.marker));
});
