/**
 * 地理坐标契约（ADR-0025 决策 4 / Phase 1 工作项 B）。
 *
 * 输入坐标一律是 WGS84 经纬度（lon/lat 角度、h 椭球高，米）。渲染坐标是以
 * 场景原点为基准的局部 ENU：+e 东、+n 北、+u 天，单位米。中间经 ECEF 转换，
 * 避免在小范围内用平面近似引入方向/距离误差。
 *
 * 本文件是纯计算模块：不导入 Three.js、不做 IO，浏览器与 Node 共用。
 */

export const WGS84_EQUATORIAL_RADIUS_M = 6378137.0;
export const WGS84_FLATTENING = 1 / 298.257223563;
const E2 = WGS84_FLATTENING * (2 - WGS84_FLATTENING);
const EP2 = E2 / (1 - E2);
const POLAR_RADIUS_M = WGS84_EQUATORIAL_RADIUS_M * (1 - WGS84_FLATTENING);
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
/** 测地距离使用的平均地球半径（IUGG），非 WGS84 椭球半径。 */
export const MEAN_EARTH_RADIUS_M = 6371008.8;

function requireFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 必须是有限数值，实际为 ${value}`);
  }
  return value;
}

function requireLonLat(point) {
  const lon = requireFinite(point?.lon, '经度');
  const lat = requireFinite(point?.lat, '纬度');
  if (lon < -180 || lon > 180) throw new Error(`经度必须落在 [-180, 180]，实际为 ${lon}`);
  if (lat < -90 || lat > 90) throw new Error(`纬度必须落在 [-90, 90]，实际为 ${lat}`);
  return { lon, lat };
}

/** WGS84 大地坐标 → ECEF 笛卡尔坐标（米）。 */
export function wgs84ToEcef({ lon, lat, h = 0 }) {
  const { lon: lambda, lat: phi } = requireLonLat({ lon, lat });
  const height = requireFinite(h, '椭球高');
  const lonRad = lambda * DEG2RAD;
  const latRad = phi * DEG2RAD;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const n = WGS84_EQUATORIAL_RADIUS_M / Math.sqrt(1 - E2 * sinLat * sinLat);
  return Object.freeze({
    x: (n + height) * cosLat * Math.cos(lonRad),
    y: (n + height) * cosLat * Math.sin(lonRad),
    z: (n * (1 - E2) + height) * sinLat,
  });
}

/** ECEF 笛卡尔坐标 → WGS84 大地坐标（Bowring 闭式解，毫米级）。 */
export function ecefToWgs84({ x, y, z }) {
  const px = requireFinite(x, 'ECEF x');
  const py = requireFinite(y, 'ECEF y');
  const pz = requireFinite(z, 'ECEF z');
  const p = Math.hypot(px, py);
  if (p < 1e-6) {
    return Object.freeze({
      lon: 0,
      lat: pz >= 0 ? 90 : -90,
      h: Math.abs(pz) - POLAR_RADIUS_M,
    });
  }
  // θ 是辅助参数；Bowring 用 a·z/(b·p) 的反正切收敛，避免迭代。
  const theta = Math.atan2(
    pz * WGS84_EQUATORIAL_RADIUS_M,
    p * POLAR_RADIUS_M,
  );
  const sinTheta = Math.sin(theta);
  const cosTheta = Math.cos(theta);
  const latRad = Math.atan2(
    pz + EP2 * POLAR_RADIUS_M * sinTheta ** 3,
    p - E2 * WGS84_EQUATORIAL_RADIUS_M * cosTheta ** 3,
  );
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const n = WGS84_EQUATORIAL_RADIUS_M / Math.sqrt(1 - E2 * sinLat * sinLat);
  const height = Math.abs(latRad) >= 45 * DEG2RAD
    ? pz / sinLat - n * (1 - E2)
    : p / cosLat - n;
  return Object.freeze({
    lon: Math.atan2(py, px) * RAD2DEG,
    lat: latRad * RAD2DEG,
    h: height,
  });
}

/** 冻结一个场景原点，预存其 ECEF 与旋转基，后续大批量点转换不再重复三角计算。 */
export function createGeoOrigin({ lon, lat, h = 0 }) {
  const { lon: lambda, lat: phi } = requireLonLat({ lon, lat });
  const height = requireFinite(h, '原点椭球高');
  const lonRad = lambda * DEG2RAD;
  const latRad = phi * DEG2RAD;
  return Object.freeze({
    lon: lambda,
    lat: phi,
    h: height,
    verticalDatum: 'WGS84_ELLIPSOID',
    unit: 'm',
    axes: Object.freeze({ e: '+east', n: '+north', u: '+up' }),
    ecef: wgs84ToEcef({ lon: lambda, lat: phi, h: height }),
    _basis: Object.freeze({
      sinLon: Math.sin(lonRad),
      cosLon: Math.cos(lonRad),
      sinLat: Math.sin(latRad),
      cosLat: Math.cos(latRad),
    }),
  });
}

/** WGS84 点 → 以 origin 为原点的局部 ENU（米）。 */
export function wgs84ToEnu(point, origin) {
  const { lon, lat } = requireLonLat(point);
  const height = requireFinite(point.h ?? 0, '椭球高');
  const target = wgs84ToEcef({ lon, lat, h: height });
  const o = origin.ecef;
  const { sinLon, cosLon, sinLat, cosLat } = origin._basis;
  const dx = target.x - o.x;
  const dy = target.y - o.y;
  const dz = target.z - o.z;
  return Object.freeze({
    e: -sinLon * dx + cosLon * dy,
    n: -sinLat * cosLon * dx - sinLat * sinLon * dy + cosLat * dz,
    u: cosLat * cosLon * dx + cosLat * sinLon * dy + sinLat * dz,
  });
}

/** 局部 ENU（米）→ WGS84 点。 */
export function enuToWgs84({ e, n, u }, origin) {
  const east = requireFinite(e, 'e');
  const north = requireFinite(n, 'n');
  const up = requireFinite(u, 'u');
  const { x: ox, y: oy, z: oz } = origin.ecef;
  const { sinLon, cosLon, sinLat, cosLat } = origin._basis;
  const x = ox - sinLon * east - sinLat * cosLon * north + cosLat * cosLon * up;
  const y = oy + cosLon * east - sinLat * sinLon * north + cosLat * sinLon * up;
  const z = oz + cosLat * north + sinLat * up;
  return ecefToWgs84({ x, y, z });
}

/** 两个 WGS84 点之间的测地距离（米，平均半径球面）。
 * 用于坐标契约的距离验收；局部几何精细计算仍走 ENU。 */
export function geodesicDistanceMeters(a, b) {
  const p1 = requireLonLat(a);
  const p2 = requireLonLat(b);
  const phi1 = p1.lat * DEG2RAD;
  const phi2 = p2.lat * DEG2RAD;
  const dPhi = phi2 - phi1;
  const dLambda = (p2.lon - p1.lon) * DEG2RAD;
  const sinPhi = Math.sin(dPhi / 2);
  const sinLambda = Math.sin(dLambda / 2);
  const h = sinPhi * sinPhi + Math.cos(phi1) * Math.cos(phi2) * sinLambda * sinLambda;
  return 2 * MEAN_EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 从 a 指向 b 的初始方位角（度，0=正北，顺时针）。 */
export function initialBearingDegrees(a, b) {
  const p1 = requireLonLat(a);
  const p2 = requireLonLat(b);
  const phi1 = p1.lat * DEG2RAD;
  const phi2 = p2.lat * DEG2RAD;
  const dLambda = (p2.lon - p1.lon) * DEG2RAD;
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return (Math.atan2(y, x) * RAD2DEG + 360) % 360;
}

/**
 * 把（可能缺失的）椭球高换算成场景 up 值。
 * 缺失高度用配置默认值并在元数据中标记 inferred（标记由规范化模型负责）；
 * 垂直偏移只改变渲染用的 up，不修改原始测量值。
 */
export function heightToSceneUp(height, { defaultHeightMeters = 0, verticalOffsetMeters = 0 } = {}) {
  const offset = requireFinite(verticalOffsetMeters, '垂直偏移');
  const fallback = requireFinite(defaultHeightMeters, '默认高度');
  const value = height === undefined || height === null ? fallback : requireFinite(height, '高度');
  return value + offset;
}
