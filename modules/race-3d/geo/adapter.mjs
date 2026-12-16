/**
 * 地理输入适配器（Phase 1 工作项 C）：GeoJSON FeatureCollection → 规范化模型。
 *
 * 只做两件事：把 WGS84 经纬度变换为以场景原点为基准的 ENU 米制点，并把
 * GeoJSON 属性映射到引擎无关的模型字段。高度缺失时按配置默认值填充，并在
 * heightSource 上标记 inferred —— 绝不把推断值冒充实测值。
 */
import { wgs84ToEnu } from './coordinate.mjs';
import {
  createRoadFeature,
  createBuildingFootprint,
  createLandmark,
  createTerrain,
  validateNormalizedModel,
} from './model.mjs';

function normalizeGeometryPosition(position, origin) {
  if (!Array.isArray(position) || position.length < 2) {
    throw new Error('GeoJSON 坐标必须是 [lon, lat, h?]');
  }
  // 未提供 h 时按原点椭球高补齐，使局部 up=0，避免把"无高程"误读成海平面。
  const h = position.length >= 3 && position[2] !== null ? position[2] : origin.h;
  return wgs84ToEnu({ lon: position[0], lat: position[1], h }, origin);
}

function convertLine(coordinates, origin) {
  return coordinates.map((position) => normalizeGeometryPosition(position, origin));
}

function convertPolygon(coordinates, origin) {
  // 只取外环（第一环）；内环（洞）第一版不建模，输入侧按外轮廓处理。
  return convertLine(coordinates[0] ?? [], origin);
}

/**
 * @param {object} featureCollection GeoJSON FeatureCollection
 * @param {{
 *   origin: object, source?: object, defaultHeightMeters?: number,
 *   defaultRoadWidthMeters?: number, gridSizeMeters?: number,
 * }} options
 */
export function geoJsonToNormalized(featureCollection, options = {}) {
  const {
    origin,
    source = {},
    defaultHeightMeters = 0,
    defaultRoadWidthMeters = 12,
    gridSizeMeters = 30,
  } = options;
  if (!origin) throw new Error('geoJsonToNormalized 需要 origin');
  if (featureCollection?.type !== 'FeatureCollection' || !Array.isArray(featureCollection.features)) {
    throw new Error('输入必须是 GeoJSON FeatureCollection');
  }

  const roads = [];
  const buildings = [];
  const landmarks = [];
  const allPoints = [];

  featureCollection.features.forEach((feature, index) => {
    const id = feature?.properties?.id ?? `feature-${index}`;
    const kind = feature?.properties?.kind;
    const geometry = feature?.geometry;
    if (!geometry) throw new Error(`feature ${index} 缺少 geometry`);
    const featureSource = feature.properties?.source
      ? { ...source, ...feature.properties.source }
      : { ...source };

    if (kind === 'road') {
      if (geometry.type !== 'LineString') throw new Error(`feature ${index} 道路需要 LineString`);
      const centerline = convertLine(geometry.coordinates, origin);
      allPoints.push(...centerline);
      roads.push(createRoadFeature({
        id,
        name: feature.properties.name ?? '',
        roadClass: feature.properties.roadClass ?? 'road',
        widthMeters: feature.properties.width ?? feature.properties.widthMeters ?? defaultRoadWidthMeters,
        centerline,
        source: featureSource,
      }));
      return;
    }

    if (kind === 'building') {
      if (geometry.type !== 'Polygon') throw new Error(`feature ${index} 建筑需要 Polygon`);
      const footprint = convertPolygon(geometry.coordinates, origin);
      allPoints.push(...footprint);
      const rawHeight = feature.properties.height ?? feature.properties.heightMeters ?? feature.properties.height_m;
      const hasHeight = typeof rawHeight === 'number' && Number.isFinite(rawHeight);
      const requestedSource = feature.properties.heightSource;
      const heightSource = requestedSource ?? (hasHeight ? 'reported' : 'inferred');
      buildings.push(createBuildingFootprint({
        id,
        name: feature.properties.name ?? '',
        footprint,
        heightMeters: hasHeight ? rawHeight : defaultHeightMeters,
        heightSource,
        heightEvidence: hasHeight ? null : '默认高度：源数据无高度字段，按配置值推断',
        source: featureSource,
      }));
      return;
    }

    if (kind === 'landmark') {
      if (geometry.type !== 'Point') throw new Error(`feature ${index} 地标需要 Point`);
      const position = normalizeGeometryPosition(geometry.coordinates, origin);
      allPoints.push(position);
      landmarks.push(createLandmark({
        id,
        name: feature.properties.name ?? '',
        category: feature.properties.category ?? 'poi',
        position,
        source: featureSource,
      }));
      return;
    }

    throw new Error(`不支持的 feature kind: ${kind} (feature ${index})`);
  });

  // 无要素时范围为原点，保证后续校验与渲染仍有确定边界。
  const bounds = allPoints.length > 0
    ? {
      minE: Math.min(...allPoints.map((p) => p.e)),
      minN: Math.min(...allPoints.map((p) => p.n)),
      maxE: Math.max(...allPoints.map((p) => p.e)),
      maxN: Math.max(...allPoints.map((p) => p.n)),
    }
    : { minE: 0, minN: 0, maxE: 0, maxN: 0 };

  const terrain = createTerrain({
    id: 'terrain',
    bounds,
    gridSizeMeters,
    defaultHeightMeters,
    source: { ...source },
  });

  const model = { origin, roads, buildings, terrain, landmarks };
  validateNormalizedModel(model);
  return model;
}
