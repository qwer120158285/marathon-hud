/**
 * 路线领域模型与距离→顶点索引（Phase 2 工作项 1/2，Phase 3 回放复用）。
 *
 * 引擎无关：只有 ENU 米坐标、`mileageMeters`（设备/官方里程）与 `timeMs`（TCX 时间）。
 * 两种来源语义并存但互不覆盖：索引里程只由水平 ENU 折线累计，高程参与插值但不撑大里程。
 * 索引在构造时预计算一次，逐帧查表用二分，不重建整条路线（ADR-0027 决策 6 的共享契约）。
 */

export const ROUTE_SOURCES = Object.freeze(['official', 'tcx']);

function validatePoint(raw, base, issues) {
  const position = raw?.position ?? {};
  for (const axis of ['e', 'n', 'u']) {
    if (!Number.isFinite(position[axis])) {
      issues.push({ path: `${base}/position/${axis}`, message: '必须是有限数值' });
    }
  }
  if (raw?.mileageMeters !== undefined
      && (!Number.isFinite(raw.mileageMeters) || raw.mileageMeters < 0)) {
    issues.push({ path: `${base}/mileageMeters`, message: '必须是非负有限数值' });
  }
  if (raw?.timeMs !== undefined && (!Number.isFinite(raw.timeMs) || raw.timeMs < 0)) {
    issues.push({ path: `${base}/timeMs`, message: '必须是非负有限数值' });
  }
  return issues;
}

function freezePoint(raw) {
  const position = raw?.position ?? {};
  return Object.freeze({
    position: Object.freeze({ e: position.e, n: position.n, u: position.u }),
    ...(raw?.mileageMeters === undefined ? {} : { mileageMeters: raw.mileageMeters }),
    ...(raw?.timeMs === undefined ? {} : { timeMs: raw.timeMs }),
    gapBefore: raw?.gapBefore === true,
  });
}

/**
 * 构建冻结路线。points 至少两个；段长由水平 ENU 距离推导，设备里程/时间作为附带语义保留。
 */
export function createRaceRoute({
  id,
  source = 'official',
  points = [],
  name = null,
  notes = null,
} = {}) {
  const issues = [];
  if (typeof id !== 'string' || id === '') {
    issues.push({ path: 'id', message: '路线 id 必须是非空字符串' });
  }
  if (!ROUTE_SOURCES.includes(source)) {
    issues.push({ path: 'source', message: `来源必须是 ${ROUTE_SOURCES.join('/')}` });
  }
  if (!Array.isArray(points) || points.length < 2) {
    issues.push({ path: 'points', message: '路线至少需要两个点' });
  }
  for (const [index, raw] of (Array.isArray(points) ? points : []).entries()) {
    validatePoint(raw, `points/${index}`, issues);
  }
  if (issues.length > 0) {
    throw new RangeError(`路线模型非法：${issues.map((i) => `${i.path} ${i.message}`).join('；')}`);
  }

  const frozenPoints = points.map(freezePoint);
  const segmentLengths = [];
  const cumulativeMeters = [0];
  for (let i = 1; i < frozenPoints.length; i += 1) {
    const a = frozenPoints[i - 1].position;
    const b = frozenPoints[i].position;
    // 水平距离：海拔不是里程，避免爬升把里程与时间对不齐。
    const length = Math.hypot(b.e - a.e, b.n - a.n);
    segmentLengths.push(length);
    cumulativeMeters.push(cumulativeMeters[i - 1] + length);
  }

  return Object.freeze({
    id,
    source,
    name,
    notes,
    points: Object.freeze(frozenPoints),
    segmentLengths: Object.freeze(segmentLengths),
    cumulativeMeters: Object.freeze(cumulativeMeters),
    totalMeters: cumulativeMeters[cumulativeMeters.length - 1],
  });
}

/** 二分找里程所在段：返回段索引与段内比例 [0,1]。 */
function findSegment(cumulative, meters) {
  let low = 0;
  let high = cumulative.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (cumulative[mid] <= meters) low = mid;
    else high = mid;
  }
  return low;
}

/**
 * 距离→顶点解析：O(log n) 查段、O(1) 插值；里程越界钳到端点。
 * 段终点标记 gapBefore 时不产生虚构位置（GPS 缺口不连线）。
 */
export function positionAtMileage(route, mileageMeters) {
  if (!Number.isFinite(mileageMeters)) {
    throw new RangeError(`里程必须是有限数值，实际为 ${mileageMeters}`);
  }
  const { cumulativeMeters, segmentLengths, points, totalMeters } = route;
  const meters = Math.min(Math.max(mileageMeters, 0), totalMeters);
  const segmentIndex = findSegment(cumulativeMeters, meters);
  const length = segmentLengths[segmentIndex];
  const ratio = length === 0 ? 0 : (meters - cumulativeMeters[segmentIndex]) / length;
  const a = points[segmentIndex].position;
  const b = points[segmentIndex + 1].position;
  const gap = points[segmentIndex + 1].gapBefore === true;

  return Object.freeze({
    segmentIndex,
    ratio,
    gap,
    position: gap ? null : Object.freeze({
      e: a.e + (b.e - a.e) * ratio,
      n: a.n + (b.n - a.n) * ratio,
      u: a.u + (b.u - a.u) * ratio,
    }),
  });
}

/** 与构造器同规则的只读校验，供回放包加载前拒绝非法数据。 */
export function validateRaceRouteSchema(route) {
  const issues = [];
  if (typeof route?.id !== 'string' || route.id === '') {
    issues.push({ path: 'id', message: '路线 id 必须是非空字符串' });
  }
  if (!ROUTE_SOURCES.includes(route?.source)) {
    issues.push({ path: 'source', message: `来源必须是 ${ROUTE_SOURCES.join('/')}` });
  }
  if (!Array.isArray(route?.points) || route.points.length < 2) {
    issues.push({ path: 'points', message: '路线至少需要两个点' });
    return issues;
  }
  for (const [index, raw] of route.points.entries()) {
    validatePoint(raw, `points/${index}`, issues);
  }
  return issues;
}
