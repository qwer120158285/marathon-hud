/**
 * 引擎无关的规范化地理模型（Phase 1 工作项 C / ADR-0025 决策 1）。
 *
 * 领域模型只用普通对象与数字表达道路、建筑、地形、地标；坐标一律是局部 ENU
 * 米制（由 coordinate.mjs 从 WGS84 转换而来）。本文件不导入 Three.js，也不
 * 知道几何体、材质或渲染进程的存在——渲染层单方面消费这里的冻结数据。
 */

export const HEIGHT_SOURCES = Object.freeze(['reported', 'measured', 'inferred']);
const FEATURE_KINDS = Object.freeze(['RoadFeature', 'BuildingFootprint', 'Terrain', 'Landmark']);

function requireId(id, label = 'id') {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error(`${label} 必须是非空字符串，实际为 ${id}`);
  }
  return id;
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

function normalizePoint(point, label) {
  return Object.freeze({
    e: requireFinite(point?.e, `${label}.e`),
    n: requireFinite(point?.n, `${label}.n`),
    u: requireFinite(point?.u, `${label}.u`),
  });
}

function normalizePoints(points, label, minimum) {
  if (!Array.isArray(points) || points.length < minimum) {
    throw new Error(`${label} 至少需要 ${minimum} 个点，实际为 ${points?.length ?? 0}`);
  }
  return Object.freeze(points.map((point, index) => normalizePoint(point, `${label}[${index}]`)));
}

/** 道路：中心线折线 + 宽度（米），与渲染层如何铺面无关。 */
export function createRoadFeature({
  id, name = '', roadClass = 'road', widthMeters, centerline, source,
}) {
  const width = requireFinite(widthMeters, 'widthMeters');
  if (width <= 0) throw new Error(`widthMeters 必须为正数，实际为 ${width}`);
  return deepFreeze({
    kind: 'RoadFeature',
    id: requireId(id),
    name,
    roadClass,
    widthMeters: width,
    centerline: normalizePoints(centerline, 'centerline', 2),
    source: deepFreeze({ ...source }),
  });
}

/** 建筑轮廓：闭合 ENU 多边形 + 高度及其来源标记。 */
export function createBuildingFootprint({
  id, name = '', footprint, heightMeters, heightSource = 'inferred', source,
  heightEvidence = null,
}) {
  if (!HEIGHT_SOURCES.includes(heightSource)) {
    throw new Error(`heightSource 必须是 ${HEIGHT_SOURCES.join('/')} 之一，实际为 ${heightSource}`);
  }
  const height = requireFinite(heightMeters, 'heightMeters');
  if (height < 0) throw new Error(`heightMeters 不能为负，实际为 ${height}`);
  return deepFreeze({
    kind: 'BuildingFootprint',
    id: requireId(id),
    name,
    footprint: normalizePoints(footprint, 'footprint', 3),
    heightMeters: height,
    heightSource,
    heightEvidence,
    source: deepFreeze({ ...source }),
  });
}

/** 地标：单点位置 + 分类；视觉模型资源由场景包资源表单独引用。 */
export function createLandmark({ id, name = '', category = 'poi', position, source }) {
  return deepFreeze({
    kind: 'Landmark',
    id: requireId(id),
    name,
    category,
    position: normalizePoint(position, 'position'),
    source: deepFreeze({ ...source }),
  });
}

/** 地形：范围、网格分辨率与高程基准。heightField 资源由 manifest 引用。 */
export function createTerrain({
  id, bounds, gridSizeMeters, defaultHeightMeters, verticalOffsetMeters = 0,
  verticalDatum = 'WGS84_ELLIPSOID', source,
}) {
  const size = requireFinite(gridSizeMeters, 'gridSizeMeters');
  if (size <= 0) throw new Error(`gridSizeMeters 必须为正数，实际为 ${size}`);
  return deepFreeze({
    kind: 'Terrain',
    id: requireId(id),
    bounds: deepFreeze({
      minE: requireFinite(bounds?.minE, 'bounds.minE'),
      minN: requireFinite(bounds?.minN, 'bounds.minN'),
      maxE: requireFinite(bounds?.maxE, 'bounds.maxE'),
      maxN: requireFinite(bounds?.maxN, 'bounds.maxN'),
    }),
    gridSizeMeters: size,
    defaultHeightMeters: requireFinite(defaultHeightMeters, 'defaultHeightMeters'),
    verticalOffsetMeters: requireFinite(verticalOffsetMeters, 'verticalOffsetMeters'),
    verticalDatum,
    source: deepFreeze({ ...source }),
  });
}

/** 校验一个完整规范化模型的结构，供适配器与构建器共用。 */
export function validateNormalizedModel(model) {
  if (!model || typeof model !== 'object') throw new Error('规范化模型必须是对象');
  if (!model.origin || typeof model.origin.lon !== 'number' || typeof model.origin.lat !== 'number') {
    throw new Error('规范化模型缺少 WGS84 原点');
  }
  for (const [key, expectedKind] of [
    ['roads', 'RoadFeature'],
    ['buildings', 'BuildingFootprint'],
    ['landmarks', 'Landmark'],
  ]) {
    if (!Array.isArray(model[key])) throw new Error(`规范化模型缺少 ${key} 数组`);
    for (const feature of model[key]) {
      if (feature?.kind !== expectedKind) {
        throw new Error(`${key} 中的对象必须为 ${expectedKind}，实际为 ${feature?.kind}`);
      }
    }
  }
  if (model.terrain?.kind !== 'Terrain') throw new Error('规范化模型缺少 Terrain');
  if (!FEATURE_KINDS.includes(model.terrain.kind)) throw new Error('未知地形类型');
  return true;
}
