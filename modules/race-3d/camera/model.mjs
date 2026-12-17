/**
 * Camera Timeline 领域模型（Phase 2 / ADR-0027 决策 1、2、8）。
 *
 * 镜头编排是项目级、引擎无关的数据：只描述绝对时间、锚点、关键帧与转场，
 * 不持有 Three.js 的 Object3D / Camera / Vector3，也不引用地理对象本身。
 * 场景层在求值时才把锚点解析为局部 ENU 坐标并设置真正的相机。
 */

export const CAMERA_TIMELINE_SCHEMA_VERSION = '1.0';
export const SHOT_KINDS = Object.freeze([
  'cityPanorama', 'startDive', 'routeCruise', 'landmarkOrbit', 'lowFlyby', 'finishRise',
]);
export const EASING_KINDS = Object.freeze(['linear', 'easeInOutCubic', 'easeOutCubic']);
export const TRANSITION_KINDS = Object.freeze(['cut', 'dissolve']);
const ANCHOR_TYPES = Object.freeze(['point', 'landmark', 'route']);

function requireId(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} 必须是非空字符串，实际为 ${value}`);
  }
  return value;
}

function requireFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 必须是有限数值，实际为 ${value}`);
  }
  return value;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function normalizeOffset(offset) {
  if (offset === undefined) return { e: 0, n: 0, u: 0 };
  return Object.freeze({
    e: requireFinite(offset.e, 'offset.e'),
    n: requireFinite(offset.n, 'offset.n'),
    u: requireFinite(offset.u, 'offset.u'),
  });
}

/** 锚点：局部 ENU 点、地标引用或路线里程引用；引用只存 id/里程，不存运行时对象。 */
function normalizeAnchor(anchor, label) {
  if (anchor !== null && typeof anchor === 'object' && !Array.isArray(anchor)
      && typeof anchor.type !== 'string' && Number.isFinite(anchor.e)) {
    return normalizeAnchor({ type: 'point', ...anchor }, label);
  }
  const type = anchor?.type;
  if (!ANCHOR_TYPES.includes(type)) {
    throw new Error(`${label} 锚点类型必须是 ${ANCHOR_TYPES.join('/')} 之一，实际为 ${type}`);
  }
  if (type === 'point') {
    return deepFreeze({
      type,
      e: requireFinite(anchor.e, `${label}.e`),
      n: requireFinite(anchor.n, `${label}.n`),
      u: requireFinite(anchor.u, `${label}.u`),
    });
  }
  if (type === 'landmark') {
    return deepFreeze({
      type,
      landmarkId: requireId(anchor.landmarkId, `${label}.landmarkId`),
      offset: normalizeOffset(anchor.offset),
    });
  }
  return deepFreeze({
    type,
    mileageMeters: requireFinite(anchor.mileageMeters, `${label}.mileageMeters`),
    offset: normalizeOffset(anchor.offset),
  });
}

/**
 * 关键帧：绝对时间（ms）上的相机位姿。position/target 都是锚点；
 * fovDegrees 为垂直视场角，rollDegrees 为绕视线轴滚转。
 */
export function createCameraPose({
  atMs, position, target, fovDegrees = 60, rollDegrees = 0,
}) {
  return deepFreeze({
    atMs: requireFinite(atMs, 'atMs'),
    position: normalizeAnchor(position, 'position'),
    target: normalizeAnchor(target, 'target'),
    fovDegrees: requireFinite(fovDegrees, 'fovDegrees'),
    rollDegrees: requireFinite(rollDegrees, 'rollDegrees'),
  });
}

/** CameraShot：时间区间 + 绝对时间关键帧 + 缓动 + 转场 + 可选约束。 */
export function createCameraShot({
  id, kind, startMs, durationMs, keyframes, easing = 'linear',
  transition = { kind: 'cut' }, constraints = null, label = '',
}) {
  requireId(id, 'shot.id');
  if (!SHOT_KINDS.includes(kind)) {
    throw new Error(`shot.kind 必须是 ${SHOT_KINDS.join('/')} 之一，实际为 ${kind}`);
  }
  if (!EASING_KINDS.includes(easing)) {
    throw new Error(`shot.easing 必须是 ${EASING_KINDS.join('/')} 之一，实际为 ${easing}`);
  }
  if (!TRANSITION_KINDS.includes(transition?.kind)) {
    throw new Error(`shot.transition.kind 必须是 ${TRANSITION_KINDS.join('/')} 之一`);
  }
  const start = requireFinite(startMs, 'shot.startMs');
  const duration = requireFinite(durationMs, 'shot.durationMs');
  if (duration <= 0) throw new Error(`shot.durationMs 必须为正数，实际为 ${duration}`);
  const end = start + duration;
  if (!Array.isArray(keyframes) || keyframes.length < 2) {
    throw new Error('Shot 至少需要两个关键帧');
  }
  let previous = -Infinity;
  for (const [index, keyframe] of keyframes.entries()) {
    const at = keyframe?.atMs;
    if (!Number.isFinite(at) || at < start || at > end) {
      throw new Error(`关键帧 ${index} 的 atMs=${at} 超出 Shot 区间 [${start}, ${end}]`);
    }
    if (at <= previous) throw new Error('关键帧 atMs 必须严格递增');
    previous = at;
  }
  if (keyframes[0].atMs !== start || keyframes[keyframes.length - 1].atMs !== end) {
    throw new Error('关键帧必须覆盖 Shot 的起止时间');
  }
  const normalizedTransition = transition.kind === 'cut'
    ? deepFreeze({ kind: 'cut' })
    : deepFreeze({
      kind: 'dissolve',
      durationMs: requireFinite(transition.durationMs, 'transition.durationMs'),
    });
  return deepFreeze({
    id,
    kind,
    label,
    startMs: start,
    durationMs: duration,
    keyframes: deepFreeze(keyframes.map((keyframe, index) => {
      if (keyframe.position === undefined || keyframe.target === undefined) {
        throw new Error(`关键帧 ${index} 缺少 position 或 target`);
      }
      return createCameraPose(keyframe);
    })),
    easing,
    transition: normalizedTransition,
    constraints: constraints === null ? null : deepFreeze({ ...constraints }),
  });
}

/** CameraTimeline：按绝对时间排序、互不重叠的 Shot 集合。 */
export function createCameraTimeline({ id, name = '', shots }) {
  requireId(id, 'timeline.id');
  if (!Array.isArray(shots) || shots.length === 0) {
    throw new Error('CameraTimeline 至少需要一个 Shot');
  }
  for (const shot of shots) {
    if (shot?.id === undefined || !Array.isArray(shot.keyframes)) {
      throw new Error('CameraTimeline 只接受 createCameraShot 产生的 Shot');
    }
  }
  const ordered = [...shots].sort((a, b) => a.startMs - b.startMs);
  for (let i = 1; i < ordered.length; i += 1) {
    const previousEnd = ordered[i - 1].startMs + ordered[i - 1].durationMs;
    if (ordered[i].startMs < previousEnd) {
      throw new Error(`Shot ${ordered[i].id} 与 ${ordered[i - 1].id} 时间重叠`);
    }
  }
  return deepFreeze({
    schemaVersion: CAMERA_TIMELINE_SCHEMA_VERSION,
    id,
    name,
    shots: deepFreeze(ordered),
  });
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkEnum(value, allowed, path, issues) {
  if (!allowed.includes(value)) issues.push({ path, message: `必须是 ${allowed.join('/')} 之一` });
}

function checkFinite(value, path, issues) {
  if (!isFiniteNumber(value)) issues.push({ path, message: '必须是有限数值' });
}

function validateAnchorSchema(anchor, path, issues) {
  if (anchor === null || typeof anchor !== 'object' || Array.isArray(anchor)) {
    issues.push({ path, message: '锚点必须是对象' });
    return;
  }
  if (!ANCHOR_TYPES.includes(anchor.type)) {
    issues.push({ path: `${path}/type`, message: '锚点类型非法' });
  }
  if (anchor.type === 'point') {
    for (const axis of ['e', 'n', 'u']) checkFinite(anchor[axis], `${path}/${axis}`, issues);
  }
  if (anchor.type === 'landmark' && typeof anchor.landmarkId !== 'string') {
    issues.push({ path: `${path}/landmarkId`, message: '地标引用必须是字符串' });
  }
  if (anchor.type === 'route') checkFinite(anchor.mileageMeters, `${path}/mileageMeters`, issues);
}

/** 独立的结构校验入口，供编辑器载入与时间轴求值前共用；不修改传入对象。 */
export function validateCameraTimelineSchema(timeline) {
  const issues = [];
  if (timeline === null || typeof timeline !== 'object') {
    return [{ path: '/', message: 'CameraTimeline 必须是对象' }];
  }
  if (timeline.schemaVersion !== CAMERA_TIMELINE_SCHEMA_VERSION) {
    issues.push({ path: '/schemaVersion', message: `必须等于 ${CAMERA_TIMELINE_SCHEMA_VERSION}` });
  }
  if (typeof timeline.id !== 'string' || timeline.id.trim() === '') {
    issues.push({ path: '/id', message: '必须是非空字符串' });
  }
  if (!Array.isArray(timeline.shots) || timeline.shots.length === 0) {
    issues.push({ path: '/shots', message: '至少需要一个 Shot' });
    return issues;
  }
  for (const [shotIndex, shot] of timeline.shots.entries()) {
    const base = `/shots/${shotIndex}`;
    checkEnum(shot?.kind, SHOT_KINDS, `${base}/kind`, issues);
    checkEnum(shot?.easing, EASING_KINDS, `${base}/easing`, issues);
    checkEnum(shot?.transition?.kind, TRANSITION_KINDS, `${base}/transition/kind`, issues);
    if (typeof shot?.id !== 'string' || shot.id.trim() === '') {
      issues.push({ path: `${base}/id`, message: '必须是非空字符串' });
    }
    checkFinite(shot?.startMs, `${base}/startMs`, issues);
    checkFinite(shot?.durationMs, `${base}/durationMs`, issues);
    if (shot?.transition?.kind === 'dissolve') {
      checkFinite(shot.transition.durationMs, `${base}/transition/durationMs`, issues);
      if (isFiniteNumber(shot.transition.durationMs) && shot.transition.durationMs <= 0) {
        issues.push({ path: `${base}/transition/durationMs`, message: 'dissolve 时长必须为正数' });
      }
    }
    if (!Array.isArray(shot?.keyframes) || shot.keyframes.length < 2) {
      issues.push({ path: `${base}/keyframes`, message: '至少两个关键帧' });
    } else {
      const start = shot.startMs;
      const end = start + shot.durationMs;
      let previous = -Infinity;
      for (const [frameIndex, frame] of shot.keyframes.entries()) {
        const framePath = `${base}/keyframes/${frameIndex}`;
        checkFinite(frame?.atMs, `${framePath}/atMs`, issues);
        if (isFiniteNumber(frame?.atMs)) {
          if (frame.atMs < start || frame.atMs > end) {
            issues.push({ path: `${framePath}/atMs`, message: '超出 Shot 区间' });
          }
          if (frame.atMs <= previous) {
            issues.push({ path: `${framePath}/atMs`, message: '关键帧必须严格递增' });
          }
          previous = frame.atMs;
        }
        validateAnchorSchema(frame?.position, `${framePath}/position`, issues);
        validateAnchorSchema(frame?.target, `${framePath}/target`, issues);
        checkFinite(frame?.fovDegrees, `${framePath}/fovDegrees`, issues);
        checkFinite(frame?.rollDegrees, `${framePath}/rollDegrees`, issues);
      }
      if (isFiniteNumber(shot.keyframes[0]?.atMs) && isFiniteNumber(end)
          && Math.abs(shot.keyframes[0].atMs - start) > 1e-9) {
        issues.push({ path: `${base}/keyframes/0/atMs`, message: '首帧必须落在 Shot 起点' });
      }
      const last = shot.keyframes[shot.keyframes.length - 1];
      if (isFiniteNumber(last?.atMs) && isFiniteNumber(end) && Math.abs(last.atMs - end) > 1e-9) {
        issues.push({ path: `${base}/keyframes/${shot.keyframes.length - 1}/atMs`, message: '末帧必须落在 Shot 终点' });
      }
    }
  }
  const ordered = [...timeline.shots].sort((a, b) => a.startMs - b.startMs);
  for (let i = 1; i < ordered.length; i += 1) {
    const previousEnd = ordered[i - 1].startMs + ordered[i - 1].durationMs;
    if (ordered[i].startMs < previousEnd) {
      issues.push({ path: `/shots/${i}/overlap`, message: `Shot ${ordered[i].id} 与 ${ordered[i - 1].id} 重叠` });
    }
  }
  return issues;
}
