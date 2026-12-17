/**
 * TCX 采样清洗与 3D 回放映射（Phase 3 工作项 1/2/3）。
 *
 * 原则：GPS 缺失与漂移只「断笔 + 丢弃」，绝不插值出未观测的位置；
 * 重复时间戳只保留首条；不均匀采样保留原始 timeMs，回放按时间而非索引取点。
 * 回放帧 → 绝对活动时间（复用 data/interpolate 的 frameTimeMs）→ HUD 指标
 * （复用 motionAt）→ 里程比例 → 路线索引位置，保证 Three.js 与 HUD 同轴。
 */
import { frameTimeMs, motionAt } from '../../../data/interpolate.mjs';
import { createRaceRoute, positionAtMileage } from './model.mjs';

/** 跑步可信速度上界（m/s）；超出视为设备漂移，不参与路线。 */
export const DEFAULT_MAX_SPEED_MPS = 12;

/**
 * 清洗 GPS 采样点。
 * @param {object[]} samples ActivityData.samples（含 tMs/lat/lon/distanceM/心率等）
 * @param {{toEnu: (p:{lat:number,lon:number}) => {e:number,n:number,u:number},
 *          maxSpeedMps?: number}} options
 */
export function cleanGpsTrack(samples, { toEnu, maxSpeedMps = DEFAULT_MAX_SPEED_MPS }) {
  if (typeof toEnu !== 'function') throw new TypeError('cleanGpsTrack 需要 toEnu 坐标变换函数');
  if (!Number.isFinite(maxSpeedMps) || maxSpeedMps <= 0) {
    throw new RangeError(`最大可信速度必须是正数，实际为 ${maxSpeedMps}`);
  }
  const sorted = [...samples].sort((a, b) => a.tMs - b.tMs);
  const points = [];
  let lastTimeMs = Number.NaN;
  let duplicateTimestamps = 0;
  let missingGpsCount = 0;
  let droppedCount = 0;
  let gapCount = 0;
  let lastKept = null;

  for (const sample of sorted) {
    if (sample.tMs === lastTimeMs) {
      duplicateTimestamps += 1;
      continue;
    }
    lastTimeMs = sample.tMs;

    if (!Number.isFinite(sample.lat) || !Number.isFinite(sample.lon)) {
      missingGpsCount += 1;
      if (lastKept !== null) gapCount += 1;
      // 缺失点之后的首个有效点会标记 gapBefore，避免跨缺口连线。
      lastKept = null;
      continue;
    }

    const position = toEnu({ lat: sample.lat, lon: sample.lon });
    if (lastKept !== null) {
      const dtSec = (sample.tMs - lastKept.tMs) / 1000;
      const distance = Math.hypot(position.e - lastKept.position.e, position.n - lastKept.position.n);
      if (dtSec > 0 && distance / dtSec > maxSpeedMps) {
        droppedCount += 1;
        gapCount += 1;
        lastKept = null;
        continue;
      }
    }

    points.push(Object.freeze({
      timeMs: sample.tMs,
      position: Object.freeze({ e: position.e, n: position.n, u: position.u ?? 0 }),
      distanceM: sample.distanceM ?? null,
      gapBefore: lastKept === null && points.length > 0,
    }));
    lastKept = { tMs: sample.tMs, position };
  }

  return {
    points: Object.freeze(points),
    duplicateTimestamps,
    missingGpsCount,
    droppedCount,
    gapCount,
    sampleCount: samples.length,
  };
}

/** 清洗结果 → 规范化路线：只含有效 GPS 点，断笔语义存在点的 gapBefore 上。 */
export function buildReplayRoute(cleaned, { id, name = null } = {}) {
  const points = cleaned.points.map((point) => ({
    position: point.position,
    mileageMeters: point.distanceM === null ? undefined : point.distanceM,
    timeMs: point.timeMs,
    gapBefore: point.gapBefore,
  }));
  return createRaceRoute({ id, source: 'tcx', name, points });
}

/**
 * 指定帧的回放状态。
 * @param {{motion: object, route: object, fps: number, alignmentOffsetMs?: number}} options
 */
export function replayAtFrame({ motion, route, fps, alignmentOffsetMs = 0 }, frame) {
  if (!Number.isInteger(frame) || frame < 0) {
    throw new RangeError(`帧号必须是非负整数，实际为 ${frame}`);
  }
  const activityTimeMs = frameTimeMs(frame, { fps, alignmentOffsetMs });
  const metrics = motionAt(motion, activityTimeMs);

  const samples = motion.samples;
  const startDistance = samples[0].distanceM ?? 0;
  const endDistance = samples[samples.length - 1].distanceM ?? startDistance;
  const span = endDistance - startDistance;
  const ratio = span > 0
    ? Math.min(Math.max(((metrics.distanceM ?? startDistance) - startDistance) / span, 0), 1)
    : 0;
  const routeState = positionAtMileage(route, ratio * route.totalMeters);

  return Object.freeze({
    frame,
    activityTimeMs,
    metrics,
    mileageRatio: ratio,
    route: routeState,
    gap: routeState.gap,
  });
}
