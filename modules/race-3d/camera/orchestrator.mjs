/**
 * 赛事预览自动编排器（Phase 2 / ADR-0027 决策 3、5）。
 *
 * 按起点、终点、地标、路段与里程节点生成可编辑初稿。只消费规范化场景/路线
 * 引用，不读取 TCX、不读取墙钟；相同输入必然产出相同时间轴。人工编辑发生在
 * 产物之上，本模块不覆盖任何人工修改。
 */

import {
  SHOT_KINDS,
  createCameraPose,
  createCameraShot,
  createCameraTimeline,
} from './model.mjs';

const DEFAULT_BUDGET_MS = Object.freeze({
  cityPanorama: 4000,
  startDive: 2500,
  routeCruise: 5000,
  landmarkOrbit: 3000,
  lowFlyby: 3500,
  finishRise: 2500,
});

function additiveOffset(base, delta) {
  return Object.freeze({
    e: base.e + delta.e,
    n: base.n + delta.n,
    u: base.u + delta.u,
  });
}

function point(e, n, u) {
  return Object.freeze({ e, n, u });
}

function requirePoint(value, label) {
  if (!value || !['e', 'n', 'u'].every((axis) => Number.isFinite(value[axis]))) {
    throw new Error(`${label} 必须是含 e/n/u 的 ENU 点`);
  }
  return value;
}

function budgetFor(kind, overrides) {
  const value = overrides?.[kind] ?? DEFAULT_BUDGET_MS[kind];
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${kind} 的镜头时长必须为正数`);
  }
  return value;
}

function buildShot({
  id, kind, startMs, durationMs, frames, easing = 'easeInOutCubic',
  transitionKind = 'dissolve', label = '',
}) {
  const transition = transitionKind === 'dissolve'
    ? { kind: 'dissolve', durationMs: Math.min(500, Math.floor(durationMs / 4)) }
    : { kind: 'cut' };
  return createCameraShot({
    id, kind, startMs, durationMs, easing, transition, label,
    keyframes: frames.map((frame) => createCameraPose(frame)),
  });
}

/**
 * 生成赛事预览初稿。
 *
 * @param {object} input 赛事预览输入：start/finish(ENU)、landmarks、routeSegments、
 *   milestones、fps、shotBudgetMs
 * @returns {object} 冻结的 CameraTimeline，可直接交给 evaluateTimeline 与编辑器
 */
export function composePreviewTimeline(input) {
  if (!input || typeof input !== 'object') throw new Error('composePreviewTimeline 需要输入对象');
  const start = requirePoint(input.start, 'start');
  const finish = requirePoint(input.finish, 'finish');
  const landmarks = Array.isArray(input.landmarks) ? input.landmarks : [];
  const milestones = Array.isArray(input.milestones) ? input.milestones : [];
  let segments = Array.isArray(input.routeSegments) ? input.routeSegments : [];
  if (segments.length === 0 && milestones.length >= 2) {
    segments = milestones.slice(0, -1).map((milestone, index) => ({
      startMileageMeters: milestone.mileageMeters,
      endMileageMeters: milestones[index + 1].mileageMeters,
    }));
  }
  const budgets = input.shotBudgetMs;
  const fps = input.fps ?? 30;
  if (!Number.isFinite(fps) || fps <= 0) throw new Error('fps 必须为正数');
  const frameMs = 1000 / fps;

  const definitions = [];
  definitions.push({ kind: 'cityPanorama', label: '城市全景' });
  definitions.push({ kind: 'startDive', label: '起点俯冲' });
  for (const [index, segment] of segments.entries()) {
    definitions.push({ kind: 'routeCruise', label: `路线巡航 ${index + 1}`, segment });
  }
  const orbitLandmark = landmarks.find((landmark) => landmark.category === 'stadium')
    ?? landmarks.find((landmark) => landmark.category !== 'start')
    ?? null;
  if (orbitLandmark) definitions.push({ kind: 'landmarkOrbit', label: '地标环绕', landmark: orbitLandmark });
  definitions.push({ kind: 'lowFlyby', label: '低空掠过' });
  definitions.push({ kind: 'finishRise', label: '终点拉升' });

  const shots = [];
  let cursorMs = 0;
  for (const [index, definition] of definitions.entries()) {
    const { kind, label } = definition;
    // 帧是唯一时钟（ADR-0026 决策 4）：时长对齐整帧，任何帧号都落在确定边界。
    const budgetMs = budgetFor(kind, budgets);
    const durationMs = Math.max(frameMs, Math.round(budgetMs / frameMs) * frameMs);
    const endMs = cursorMs + durationMs;
    const frames = framesFor(definition, { start, finish, cursorMs, endMs, index });
    shots.push(buildShot({
      id: `shot-${String(index + 1).padStart(2, '0')}-${kind}`,
      kind, label, startMs: cursorMs, durationMs, frames,
      transitionKind: index === 0 ? 'cut' : 'dissolve',
    }));
    cursorMs = endMs;
  }

  return createCameraTimeline({
    id: input.id ?? 'auto-preview',
    name: input.name ?? '',
    shots,
  });
}

function framesFor(definition, ctx) {
  const { kind, segment, landmark } = definition;
  const { start, finish, cursorMs, endMs } = ctx;
  const startAnchor = point(start.e, start.n, start.u);
  const finishAnchor = point(finish.e, finish.n, finish.u);

  if (kind === 'cityPanorama') {
    return [
      { atMs: cursorMs, position: point(start.e - 200, start.n - 260, start.u + 240), target: startAnchor },
      { atMs: endMs, position: point(start.e - 120, start.n - 160, start.u + 200), target: startAnchor },
    ];
  }
  if (kind === 'startDive') {
    return [
      { atMs: cursorMs, position: point(start.e - 40, start.n - 40, start.u + 90), target: startAnchor },
      { atMs: endMs, position: additiveOffset(start, point(0, 0, 12)), target: additiveOffset(start, point(30, 10, 2)) },
    ];
  }
  if (kind === 'routeCruise') {
    const fromMileage = segment?.startMileageMeters ?? 0;
    const toMileage = segment?.endMileageMeters ?? fromMileage + 400;
    return [
      {
        atMs: cursorMs,
        position: { type: 'route', mileageMeters: fromMileage, offset: point(-25, -25, 45) },
        target: { type: 'route', mileageMeters: fromMileage, offset: point(0, 0, 2) },
      },
      {
        atMs: endMs,
        position: { type: 'route', mileageMeters: toMileage, offset: point(-25, -25, 45) },
        target: { type: 'route', mileageMeters: toMileage, offset: point(0, 0, 2) },
      },
    ];
  }
  if (kind === 'landmarkOrbit') {
    const anchor = { type: 'landmark', landmarkId: landmark.id };
    return [
      { atMs: cursorMs, position: { type: 'landmark', landmarkId: landmark.id, offset: point(45, 0, 25) }, target: anchor },
      { atMs: endMs, position: { type: 'landmark', landmarkId: landmark.id, offset: point(-45, 10, 20) }, target: anchor },
    ];
  }
  if (kind === 'lowFlyby') {
    return [
      { atMs: cursorMs, position: additiveOffset(start, point(60, 20, 18)), target: additiveOffset(start, point(160, 60, 6)) },
      { atMs: endMs, position: additiveOffset(finish, point(-60, -30, 18)), target: finishAnchor },
    ];
  }
  return [
    { atMs: cursorMs, position: additiveOffset(finish, point(-40, -40, 15)), target: finishAnchor },
    { atMs: endMs, position: additiveOffset(finish, point(0, 0, 50)), target: point(finish.e, finish.n, finish.u + 5) },
  ];
}
