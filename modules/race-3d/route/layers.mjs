/**
 * 路线三层表现（Phase 2 工作项 3；Phase 3 回放复用）。
 *
 * 输出三个引擎无关数组：full（完整路线）、completed（当前里程之前）、
 * marker（当前位置或 null）。断笔段不生成已完成几何，也不产生虚构标记。
 * 只读冻结对象，任意帧独立计算，不持有上一帧状态。
 */
import { positionAtMileage } from './model.mjs';

function copyPoint(point) {
  return Object.freeze({ e: point.e, n: point.n, u: point.u });
}

/**
 * @param {object} route createRaceRoute 的返回值
 * @param {number} mileageMeters 当前里程（米）
 */
export function buildRouteLayers(route, mileageMeters) {
  const resolved = positionAtMileage(route, mileageMeters);
  const full = Object.freeze(route.points.map((point) => copyPoint(point.position)));
  const completed = [];

  for (let index = 0; index <= resolved.segmentIndex; index += 1) {
    // 段 index 的终点是 points[index+1]：若它标记断笔，就只画到段起点，不跨缺口。
    // 关键：断笔是永久几何事实——即使当前里程已越过缺口，已完成段也止于缺口前，
    // 不能在越过之后又把 gapBefore 点接回去（那是编造缺口间的连线）。
    const segmentEndsInGap = index < route.points.length - 1
      && route.points[index + 1].gapBefore === true;
    if (segmentEndsInGap) {
      const segmentStart = copyPoint(route.points[index].position);
      if (completed.length === 0 || !samePoint(completed[completed.length - 1], segmentStart)) {
        completed.push(segmentStart);
      }
      break;
    }
    const point = copyPoint(route.points[index].position);
    if (completed.length === 0 || !samePoint(completed[completed.length - 1], point)) {
      completed.push(point);
    }
  }
  // 有断笔时，当前标记只作为独立点显示，不接进已完成折线（否则等于跨缺口连线）。
  const hasGapBefore = route.points
    .slice(1, resolved.segmentIndex + 2)
    .some((point) => point.gapBefore === true);
  if (!resolved.gap && !hasGapBefore && resolved.position !== null) {
    const marker = copyPoint(resolved.position);
    if (completed.length === 0 || !samePoint(completed[completed.length - 1], marker)) {
      completed.push(marker);
    }
  }

  return Object.freeze({
    mileageMeters: Math.min(Math.max(mileageMeters, 0), route.totalMeters),
    full,
    completed: Object.freeze(completed),
    marker: resolved.position === null ? null : copyPoint(resolved.position),
    gap: resolved.gap,
  });
}

function samePoint(a, b) {
  return a.e === b.e && a.n === b.n && a.u === b.u;
}
