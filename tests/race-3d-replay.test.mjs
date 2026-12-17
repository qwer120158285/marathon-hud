/**
 * 接缝 2：TCX 采样 → 回放路线与时间轴（先红后绿）。
 * 独立真值全部手算：水平距离、缺口段判定、时间钳制、里程比例。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cleanGpsTrack,
  buildReplayRoute,
  replayAtFrame,
  DEFAULT_MAX_SPEED_MPS,
} from '../modules/race-3d/route/replay.mjs';
import { buildMotion } from '../data/interpolate.mjs';

/** 测试替身：0.00001 度经度 ≈ 1 m，纬度同理；不复用生产的 WGS84/ECEF 变换。 */
const toEnu = ({ lat, lon }) => ({ e: (lon - 113.323) * 100000, n: (lat - 23.133) * 100000, u: 0 });

function sample(tMs, e, n, extra = {}) {
  return {
    tMs,
    lat: e === null ? null : 23.133 + n / 100000,
    lon: e === null ? null : 113.323 + e / 100000,
    ...extra,
  };
}

function tinyMotion() {
  const samples = [0, 1000, 2000, 3000, 4000, 5000].map((tMs) => ({
    tMs,
    distanceM: tMs / 1000,
    heartRateBpm: 120 + tMs / 1000,
    cadenceSpm: 160,
    altitudeM: 10,
    powerWatts: 200,
    speedMps: 1,
    lat: null,
    lon: null,
  }));
  return buildMotion(samples, { windowMs: 0 });
}

test('GPS 缺失不连线：断点后的首个有效点标记 gapBefore，保留时间语义', () => {
  const cleaned = cleanGpsTrack([
    sample(0, 0, 0),
    sample(1000, null, null),
    sample(2000, 1, 1),
  ], { toEnu });
  assert.equal(cleaned.points.length, 2);
  assert.equal(cleaned.points[1].gapBefore, true);
  assert.equal(cleaned.points[1].timeMs, 2000);
  assert.equal(cleaned.gapCount, 1);
  assert.equal(cleaned.missingGpsCount, 1);
});

test('漂移点被丢弃而非连出折返；正常步幅保留', () => {
  const cleaned = cleanGpsTrack([
    sample(0, 0, 0),
    sample(1000, 500, 500), // 1 s 跳 ~707 m，远超最大可信速度
    sample(2000, 4, 0),
  ], { toEnu, maxSpeedMps: DEFAULT_MAX_SPEED_MPS });
  assert.equal(cleaned.droppedCount, 1);
  assert.equal(cleaned.gapCount, 1);
  assert.equal(cleaned.points.length, 2);
  assert.ok(Math.abs(cleaned.points[1].position.e - 4) < 1e-6);
});

test('重复时间戳去重；不均匀采样按时间比例而非索引插值', () => {
  const cleaned = cleanGpsTrack([
    sample(0, 0, 0),
    sample(0, 0, 0),
    sample(1000, 1, 0),
    sample(3000, 3, 0),
  ], { toEnu });
  assert.equal(cleaned.duplicateTimestamps, 1);
  assert.equal(cleaned.points.length, 3);
  assert.equal(cleaned.points[2].timeMs, 3000);
  const route = buildReplayRoute(cleaned, { id: 'r-uneven' });
  assert.ok(Math.abs(route.totalMeters - 3) < 1e-6);
  assert.equal(route.points[2].timeMs, 3000);
});

test('回放映射：帧 → 活动时间 → HUD 指标 → 路线里程比例 → 位置', () => {
  const route = buildReplayRoute(cleanGpsTrack([
    sample(0, 0, 0),
    sample(5000, 10, 0),
  ], { toEnu }), { id: 'r-map' });
  const state = replayAtFrame({ motion: tinyMotion(), route, fps: 1 }, 2);
  assert.equal(state.frame, 2);
  assert.equal(state.activityTimeMs, 2000);
  assert.equal(state.metrics.distanceM, 2);
  assert.equal(state.metrics.heartRateBpm, 122);
  // 里程比例 2/5 = 0.4，路线总长 10 m → 4 m。
  assert.ok(Math.abs(state.route.position.e - 4) < 1e-9);
  assert.equal(state.gap, false);
});

test('活动时间钳制在采样区间；只有非负整帧可接受', () => {
  const route = buildReplayRoute(cleanGpsTrack([
    sample(0, 0, 0), sample(5000, 10, 0),
  ], { toEnu }), { id: 'r-clamp' });
  const motion = tinyMotion();
  const clamped = replayAtFrame({ motion, route, fps: 1 }, 10);
  assert.equal(clamped.activityTimeMs, 10000); // 播放时间按帧推进，不钳制
  assert.equal(clamped.metrics.distanceM, 5); // 运动指标钳制在末点，不外推
  assert.throws(() => replayAtFrame({ motion, route, fps: 1 }, -1), /帧号/);
  assert.throws(() => replayAtFrame({ motion, route, fps: 1 }, 1.5), /帧号/);
});

test('断笔区间回放 gap=true 且没有虚构位置', () => {
  const route = buildReplayRoute(cleanGpsTrack([
    sample(0, 0, 0), sample(1000, null, null), sample(2000, 2, 0),
  ], { toEnu }), { id: 'r-gap' });
  // 2 s 时里程比例 2/5=0.4，路线总长 2 m → 0.8 m，落在断笔段 0–2 m 内。
  const state = replayAtFrame({ motion: tinyMotion(), route, fps: 1 }, 2);
  assert.equal(state.gap, true);
  assert.equal(state.route.position, null);
});
