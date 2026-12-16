/**
 * Phase 1 / ADR-0025 决策 1：领域模型与 Three.js 解耦。
 *
 * 接缝：geoJsonToNormalized(collection, options) 的公共输出，以及规范化模型的
 * 工厂函数。断言只观察输出结构与拒绝行为，不触碰内部实现。独立性来自手写的
 * GeoJSON 样本与手算的米制期望值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createGeoOrigin, geodesicDistanceMeters } from '../modules/race-3d/geo/coordinate.mjs';
import {
  createRoadFeature,
  createBuildingFootprint,
  createLandmark,
  validateNormalizedModel,
} from '../modules/race-3d/geo/model.mjs';
import { geoJsonToNormalized } from '../modules/race-3d/geo/adapter.mjs';

const ORIGIN = createGeoOrigin({ lon: 113.323, lat: 23.133, h: 12 });

test('规范化模型是冻结的纯数据对象，不含 Three.js 对象或引用', async () => {
  const road = createRoadFeature({
    id: 'road-1', name: '天河路', roadClass: 'primary', widthMeters: 32,
    centerline: [{ e: 0, n: 0, u: 0 }, { e: 100, n: 0, u: 0 }],
    source: { sourceId: 'self-authored', licenseId: 'SELF-AUTHORED' },
  });
  assert.equal(road.kind, 'RoadFeature');
  assert.ok(Object.isFrozen(road));
  assert.ok(Object.isFrozen(road.centerline));
  assert.deepEqual(road.centerline[1], { e: 100, n: 0, u: 0 });
  assert.equal(road.centerline[0].isVector3, undefined);

  for (const file of ['model.mjs', 'adapter.mjs']) {
    const source = await readFile(new URL(`../modules/race-3d/geo/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /from\s+['"]three['"]/, `${file} 不得导入 Three.js`);
    assert.doesNotMatch(source, /\bTHREE\./, `${file} 不得引用 THREE 命名空间`);
  }
});

test('工厂拒绝非法几何：道路至少两点、建筑闭合环至少三边、id 不能为空', () => {
  assert.throws(
    () => createRoadFeature({
      id: 'r', widthMeters: 10, centerline: [{ e: 0, n: 0, u: 0 }], source: {},
    }),
    /至少需要 2 个点/,
  );
  assert.throws(
    () => createBuildingFootprint({
      id: 'b', footprint: [{ e: 0, n: 0, u: 0 }, { e: 1, n: 0, u: 0 }],
      heightMeters: 10, heightSource: 'reported', source: {},
    }),
    /至少需要 3 个点/,
  );
  assert.throws(
    () => createLandmark({ id: '', name: 'x', category: 'poi', position: { e: 0, n: 0, u: 0 }, source: {} }),
    /id/,
  );
});

test('GeoJSON 适配器：道路/建筑/地标转换为 ENU，缺失高度标记为 inferred', () => {
  const featureCollection = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { id: 'tianhe-road', name: '天河路', kind: 'road', roadClass: 'primary', width: 30 },
        geometry: {
          type: 'LineString',
          coordinates: [[113.323, 23.133, 12], [113.3235, 23.133, 12]],
        },
      },
      {
        type: 'Feature',
        properties: { id: 'block-a', name: 'A 座', kind: 'building' },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [113.3231, 23.1331], [113.3232, 23.1331],
            [113.3232, 23.1332], [113.3231, 23.1332], [113.3231, 23.1331],
          ]],
        },
      },
      {
        type: 'Feature',
        properties: { id: 'start', name: '天河体育中心南广场', kind: 'landmark', category: 'start' },
        geometry: { type: 'Point', coordinates: [113.3234, 23.1333, 15] },
      },
    ],
  };

  const model = geoJsonToNormalized(featureCollection, {
    origin: ORIGIN,
    defaultHeightMeters: 24,
    source: { sourceId: 'self-authored', licenseId: 'SELF-AUTHORED' },
  });

  assert.equal(model.roads.length, 1);
  assert.equal(model.buildings.length, 1);
  assert.equal(model.landmarks.length, 1);
  assert.deepEqual(model.origin, ORIGIN);

  const road = model.roads[0];
  assert.equal(road.widthMeters, 30);
  assert.equal(road.centerline.length, 2);
  // 独立真值：端点的 ENU 水平距离应等于测地距离（两种不同算法）。
  const chord = Math.hypot(road.centerline[1].e - road.centerline[0].e, road.centerline[1].n - road.centerline[0].n);
  const geodesic = geodesicDistanceMeters({ lon: 113.323, lat: 23.133 }, { lon: 113.3235, lat: 23.133 });
  assert.ok(Math.abs(chord - geodesic) < 1, `ENU 距离 ${chord} 应接近测地距离 ${geodesic}`);

  const building = model.buildings[0];
  assert.equal(building.heightMeters, 24, '缺失高度使用配置默认值');
  assert.equal(building.heightSource, 'inferred', '推断高度必须标记');
  assert.equal(building.footprint[0].e !== undefined, true);
  assert.equal(building.footprint.at(-1).e, building.footprint[0].e, '闭合环保留闭合点');

  const landmark = model.landmarks[0];
  assert.equal(landmark.category, 'start');
  // 椭球高差 3 m；切平面在 50 m 水平距离上有约 2e-4 m 的曲率差，留 1 cm 容差。
  assert.ok(Math.abs(landmark.position.u - 3) < 0.01, '地标高度减去原点椭球高');
  assert.doesNotThrow(() => validateNormalizedModel(model));
});

test('GeoJSON 适配器：显式高度来自 source 时标记 reported，不伪造来源', () => {
  const fc = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { id: 'tower', kind: 'building', height: 88.5 },
      geometry: { type: 'Polygon', coordinates: [[
        [113.323, 23.133], [113.3231, 23.133], [113.3231, 23.1331], [113.323, 23.133],
      ]] },
    }],
  };
  const model = geoJsonToNormalized(fc, {
    origin: ORIGIN,
    defaultHeightMeters: 20,
    source: { sourceId: 'cmab', licenseId: 'CC-BY-4.0' },
  });
  assert.equal(model.buildings[0].heightMeters, 88.5);
  assert.equal(model.buildings[0].heightSource, 'reported');
});

test('GeoJSON 适配器：未知 kind 与无几何的 feature 被明确拒绝', () => {
  assert.throws(
    () => geoJsonToNormalized({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: { id: 'x', kind: 'tree' }, geometry: { type: 'Point', coordinates: [113.3, 23.1] } }],
    }, { origin: ORIGIN }),
    /不支持的 feature kind|unknown kind/,
  );
  assert.throws(
    () => geoJsonToNormalized({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: { id: 'x', kind: 'road' }, geometry: null }],
    }, { origin: ORIGIN }),
    /缺少 geometry/,
  );
});
