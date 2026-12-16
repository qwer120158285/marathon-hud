/**
 * Phase 1 / ADR-0025 决策 4：WGS84 输入 → 局部 ENU（米制）坐标契约。
 *
 * 独立真值来源：WGS84 椭球参数推导的已知 ECEF 点、正交的 ENU 轴向、
 * 平均地球半径下的 1° 弧长。不复用被测模块的公式来拼期望值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WGS84_EQUATORIAL_RADIUS_M,
  wgs84ToEcef,
  ecefToWgs84,
  createGeoOrigin,
  wgs84ToEnu,
  enuToWgs84,
  geodesicDistanceMeters,
  initialBearingDegrees,
  heightToSceneUp,
} from '../modules/race-3d/geo/coordinate.mjs';

test('WGS84 → ECEF 命中椭球定义的已知点，并可反算回经纬度', () => {
  const equator = wgs84ToEcef({ lon: 0, lat: 0, h: 0 });
  assert.ok(Math.abs(equator.x - WGS84_EQUATORIAL_RADIUS_M) < 1e-6);
  assert.ok(Math.abs(equator.y) < 1e-6);
  assert.ok(Math.abs(equator.z) < 1e-6);

  const east = wgs84ToEcef({ lon: 90, lat: 0, h: 0 });
  assert.ok(Math.abs(east.x) < 1e-6 && Math.abs(east.y - WGS84_EQUATORIAL_RADIUS_M) < 1e-6);

  const pole = wgs84ToEcef({ lon: 0, lat: 90, h: 0 });
  const polarRadius = WGS84_EQUATORIAL_RADIUS_M * (1 - 1 / 298.257223563);
  assert.ok(Math.abs(pole.z - polarRadius) < 1e-6);

  const back = ecefToWgs84(equator);
  assert.ok(Math.abs(back.lon) < 1e-9 && Math.abs(back.lat) < 1e-9);
  assert.ok(Math.abs(back.h) < 1e-6);
});

test('ENU 轴向为东(+e)/北(+n)/天(+u)，米制；东向点不产生北/天分量', () => {
  const origin = createGeoOrigin({ lon: 113.323, lat: 23.133, h: 0 });
  const local = wgs84ToEnu({ lon: 113.323, lat: 23.133, h: 25 }, origin);
  assert.ok(Math.abs(local.e) < 1e-6);
  assert.ok(Math.abs(local.n) < 1e-6);
  assert.ok(Math.abs(local.u - 25) < 1e-6, '高度以米计入 up 分量');

  // 从 ENU 反算出的 WGS84 点，其方位应是正东/正北/正南/正西。
  assert.ok(Math.abs(initialBearingDegrees(
    { lon: origin.lon, lat: origin.lat },
    enuToWgs84({ e: 1000, n: 0, u: 0 }, origin),
  ) - 90) < 0.01, '东向 ENU 点的初始方位应为 90°');
  assert.ok(Math.abs(initialBearingDegrees(
    { lon: origin.lon, lat: origin.lat },
    enuToWgs84({ e: 0, n: 1000, u: 0 }, origin),
  ) - 0) < 0.01, '北向 ENU 点的初始方位应为 0°');
});

test('WGS84 → ENU → WGS84 往返误差：水平位置优于 1 mm，高度优于 1 mm', () => {
  const origin = createGeoOrigin({ lon: 113.323, lat: 23.133, h: 12 });
  // 起点周边约 1 km × 1 km 试验区内的若干点（含负经纬度差值）。
  const probes = [
    { lon: 113.3235, lat: 23.1334, h: 18 },
    { lon: 113.3175, lat: 23.1285, h: 0 },
    { lon: 113.3285, lat: 23.1375, h: 64.5 },
  ];
  for (const probe of probes) {
    const back = enuToWgs84(wgs84ToEnu(probe, origin), origin);
    assert.ok(Math.abs(back.lon - probe.lon) * 102000 < 0.001,
      `经度往返误差应 < 1 mm: ${probe.lon} -> ${back.lon}`);
    assert.ok(Math.abs(back.lat - probe.lat) * 111000 < 0.001,
      `纬度往返误差应 < 1 mm: ${probe.lat} -> ${back.lat}`);
    assert.ok(Math.abs(back.h - probe.h) < 0.001,
      `高度往返误差应 < 1 mm: ${probe.h} -> ${back.h}`);
  }
});

test('测地距离与方位：赤道 1° 经度 ≈ 111.19 km，方向对称且自距为零', () => {
  const a = { lon: 0, lat: 0 };
  const b = { lon: 1, lat: 0 };
  // 平均地球半径 6371008.8 m × π/180 ≈ 111194.9 m。
  const expected = 6371008.8 * Math.PI / 180;
  assert.ok(Math.abs(geodesicDistanceMeters(a, b) - expected) < 1,
    '赤道 1° 经度距离应接近平均半径弧长');
  assert.equal(geodesicDistanceMeters(a, a), 0);
  assert.ok(Math.abs(geodesicDistanceMeters(a, b) - geodesicDistanceMeters(b, a)) < 1e-6);
  assert.ok(Math.abs(initialBearingDegrees(a, b) - 90) < 1e-6);
  assert.ok(Math.abs(initialBearingDegrees(b, a) - 270) < 1e-6);
});

test('高程契约：缺失高度用配置默认值，垂直偏移只作用于场景 up，推断值不改变数值', () => {
  assert.equal(heightToSceneUp(undefined, { defaultHeightMeters: 20, verticalOffsetMeters: -10 }), 10);
  assert.equal(heightToSceneUp(35, { defaultHeightMeters: 20, verticalOffsetMeters: -10 }), 25);
  assert.throws(
    () => heightToSceneUp(35, { defaultHeightMeters: 20, verticalOffsetMeters: Number.NaN }),
    /垂直偏移.*必须是有限数值/,
  );
});
