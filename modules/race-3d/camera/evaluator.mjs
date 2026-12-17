/**
 * Camera Timeline 绝对时间求值器（Phase 2 / ADR-0027 决策 2、6）。
 *
 * 编辑器预览与正式渲染共用本函数：给定绝对时间毫秒与锚点解析上下文，
 * 返回纯数据相机位姿。函数不持有状态、不读取墙钟、不引用 Three.js。
 */

const EASING = Object.freeze({
  linear: (t) => t,
  easeInOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2),
  easeOutCubic: (t) => 1 - ((1 - t) ** 3),
});

function requireFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 必须是有限数值，实际为 ${value}`);
  }
  return value;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpPoint(a, b, t) {
  return Object.freeze({
    e: lerp(a.e, b.e, t),
    n: lerp(a.n, b.n, t),
    u: lerp(a.u, b.u, t),
  });
}

function addOffset(point, offset) {
  return Object.freeze({
    e: point.e + (offset?.e ?? 0),
    n: point.n + (offset?.n ?? 0),
    u: point.u + (offset?.u ?? 0),
  });
}

/** 锚点 → 局部 ENU 点。地标/路线只存引用，实际坐标由调用方按场景包解析。 */
function resolveAnchor(anchor, context) {
  if (anchor.type === 'point') {
    return Object.freeze({ e: anchor.e, n: anchor.n, u: anchor.u });
  }
  let base;
  if (anchor.type === 'landmark') {
    base = context?.landmarks?.[anchor.landmarkId];
    if (!base) throw new Error(`无法解析地标锚点 ${anchor.landmarkId}`);
  } else {
    base = context?.routePositionAt?.(anchor.mileageMeters) ?? null;
    if (!base) throw new Error(`无法解析路线里程锚点 ${anchor.mileageMeters}`);
  }
  return addOffset(base, anchor.offset);
}

function resolvePose(frame, context) {
  return Object.freeze({
    position: resolveAnchor(frame.position, context),
    target: resolveAnchor(frame.target, context),
    fovDegrees: frame.fovDegrees,
    rollDegrees: frame.rollDegrees,
  });
}

function lerpPose(a, b, t) {
  return Object.freeze({
    position: lerpPoint(a.position, b.position, t),
    target: lerpPoint(a.target, b.target, t),
    fovDegrees: lerp(a.fovDegrees, b.fovDegrees, t),
    rollDegrees: lerp(a.rollDegrees, b.rollDegrees, t),
  });
}

/**
 * 由项目级镜头包构造锚点解析上下文。浏览器与 Node 共用本函数，
 * 避免预览与正式渲染各自实现地标/里程解析而产生漂移（ADR-0027 决策 6）。
 *
 * @param {{landmarks?: object, route?: Array<{mileageMeters:number, position:object}>}} bundle
 */
export function createAnchorContext(bundle) {
  if (!bundle || typeof bundle !== 'object') {
    throw new Error('镜头包必须是对象');
  }
  const landmarks = bundle.landmarks ?? {};
  const route = Array.isArray(bundle.route) ? bundle.route : [];
  function routePositionAt(mileageMeters) {
    requireFinite(mileageMeters, 'mileageMeters');
    if (route.length === 0) return null;
    if (mileageMeters <= route[0].mileageMeters) return route[0].position;
    for (let i = 1; i < route.length; i += 1) {
      const previous = route[i - 1];
      const current = route[i];
      if (mileageMeters <= current.mileageMeters) {
        const span = current.mileageMeters - previous.mileageMeters;
        const ratio = span === 0 ? 0 : (mileageMeters - previous.mileageMeters) / span;
        return lerpPoint(previous.position, current.position, ratio);
      }
    }
    return route[route.length - 1].position;
  }
  return Object.freeze({ landmarks, routePositionAt });
}

function findShotIndex(timeline, timeMs) {
  const shots = timeline.shots;
  for (let i = shots.length - 1; i >= 0; i -= 1) {
    if (timeMs >= shots[i].startMs) return i;
  }
  return 0;
}

function evaluateShot(shot, timeMs, context) {
  const frames = shot.keyframes;
  const eased = EASING[shot.easing];
  if (!eased) throw new Error(`未知缓动类型 ${shot.easing}`);
  const clamped = Math.max(frames[0].atMs, Math.min(timeMs, frames[frames.length - 1].atMs));
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (clamped < frames[i].atMs) continue;
    const next = frames[Math.min(i + 1, frames.length - 1)];
    const span = next.atMs - frames[i].atMs;
    const ratio = span === 0 ? 0 : eased((clamped - frames[i].atMs) / span);
    return lerpPose(resolvePose(frames[i], context), resolvePose(next, context), ratio);
  }
  return resolvePose(frames[0], context);
}

/**
 * @param {object} timeline createCameraTimeline 产生的 CameraTimeline
 * @param {number} timeMs 绝对时间（毫秒）
 * @param {{landmarks?: object, routePositionAt?: function}} context 锚点解析上下文
 * @returns {object} 冻结的相机位姿：position/target(ENU)、fovDegrees、rollDegrees、shotId
 */
export function evaluateTimeline(timeline, timeMs, context) {
  requireFinite(timeMs, 'timeMs');
  if (!timeline || !Array.isArray(timeline.shots) || timeline.shots.length === 0) {
    throw new Error('CameraTimeline 至少需要一个 Shot');
  }
  const index = findShotIndex(timeline, timeMs);
  const shot = timeline.shots[index];
  const pose = evaluateShot(shot, timeMs, context);
  if (shot.transition?.kind === 'dissolve' && index > 0) {
    const elapsed = timeMs - shot.startMs;
    const duration = requireFinite(shot.transition.durationMs, 'transition.durationMs');
    if (elapsed >= 0 && elapsed < duration) {
      const previous = timeline.shots[index - 1];
      const from = evaluateShot(previous, timeMs, context);
      return Object.freeze({ ...lerpPose(from, pose, elapsed / duration), shotId: shot.id });
    }
  }
  return Object.freeze({ ...pose, shotId: shot.id });
}
