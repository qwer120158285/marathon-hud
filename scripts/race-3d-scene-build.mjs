/**
 * Phase 1 样例构建器：生成广州马拉松起点周边可离线加载的 Scene Package。
 *
 * 重要边界（issue #66 评论）：本样例的几何是**自建简化示意几何**，不是实测
 * 数据，也没有接入 Microsoft 建筑 / CMAB / Copernicus DEM 等外部数据集。
 * 每行几何都带 SELF-AUTHORED 许可与精度说明；官方起点坐标、道路中心线和建筑
 * 高度仍需按后续实测轮次校准，不得把本样例当成真实城市模型。
 *
 * 用法：
 *   node scripts/race-3d-scene-build.mjs [--out data/scene-packages/guangzhou-start]
 *   node scripts/race-3d-scene-build.mjs --verify-only [--out <dir>]
 */
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGeoOrigin, enuToWgs84 } from '../modules/race-3d/geo/coordinate.mjs';
import {
  SCENE_PACKAGE_SCHEMA_VERSION,
  buildScenePackageManifest,
  hashBytes,
  verifyPackageDir,
} from '../modules/race-3d/package/scene-package.mjs';
import { parseArgs } from '../cli/race-3d-render.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_PACKAGE_DIR = path.join(REPO_ROOT, 'data', 'scene-packages', 'guangzhou-start');

/** 起点示意位置：天河体育中心南广场。待官方赛事路线文件核验。 */
const ORIGIN_WGS84 = { lon: 113.323, lat: 23.133, h: 0 };
const DEFAULT_GENERATED_AT = '2026-12-17T00:00:00Z';
// 21×21 采样点覆盖东/北各 1000 m ⇒ 实际间距 50 m；manifest 必须与之一致。
const GRID_SIZE_METERS = 50;
const DEFAULT_HEIGHT_METERS = 24;

function toolVersion() {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // 无 git 元数据（例如导出快照）时保留 unknown，不伪造版本号。
  }
  return { version: pkg.version, commit };
}

const PROVENANCE_DOC = `# 广州起点样例：自建简化几何依据与精度说明

本场景包中所有道路、建筑、地标与地形均为本项目**自建示意数据**，不是实测成果。

- 起点示意位置：天河体育中心南广场（WGS84 ${ORIGIN_WGS84.lon}, ${ORIGIN_WGS84.lat}）。依据广州市体育局公开赛事信息确认的起点所在区域；**未经官方路线坐标文件核验**。
- 道路：天河路、体育东路、冼村路、体育西路及广场连接路的简化折线，仅表示相对走向与宽度，不是实测道路中心线；位置标称精度 ±50 m（未实测）。
- 建筑：以起点周边米制布局生成矩形体块；高度全部标记为 inferred，不代表任何真实建筑高度。
- 地标：起点、体育场、天河城、维多利广场为示意点位；另有 4 个路线控制点（关键交叉口）用于路线投影核验。位置标称精度 ±50 m（未实测），官方路线文件尚未固化。
- 地形：21×21 规则网格的缓坡占位面，不是实测高程，也不是 Copernicus DEM 数据；不可作为道路级高程使用。

许可：SELF-AUTHORED。可随 Scene Package 再分发、修改并用于视频导出；来源即本文件与构建脚本 \`scripts/race-3d-scene-build.mjs\`，输入版本为 self-authored-v1。

外部数据源（Microsoft Global ML Building Footprints、CMAB、Copernicus DEM GLO-30、广州政府开放数据等）仍处于调查阶段，尚未下载、裁剪或精度验收，因此未进入本场景包。详见 docs/3d-race-video-data-sources.md。
`;

function feature(id, kind, geometry, properties = {}) {
  return { type: 'Feature', properties: { id, kind, ...properties }, geometry };
}

function toWgs(position, origin) {
  const { lon, lat, h } = enuToWgs84(position, origin);
  return [Number(lon.toFixed(7)), Number(lat.toFixed(7)), Number(h.toFixed(3))];
}

function selfAuthoredLicense(accessedAt) {
  return {
    licenseId: 'SELF-AUTHORED',
    licenseUrl: 'https://github.com/qwer120158285/marathon-hud',
    attribution: 'marathon-hud 自建简化示意几何，详见包内 docs/self-authored-provenance.md',
    source: 'self-authored: Guangzhou Marathon start schematic geometry',
    sourceVersion: 'self-authored-v1',
    accessedAt,
    redistributionAllowed: true,
    modificationAllowed: true,
    offlineCachingAllowed: true,
    shareAlike: false,
    videoExportAllowed: true,
    evidence: 'docs/self-authored-provenance.md',
  };
}

/** 依据 ENU 布局生成四类规范化输入（尚未经过 GeoJSON 适配器）。 */
export function buildSampleInputs() {
  const origin = createGeoOrigin(ORIGIN_WGS84);

  const roadLayout = [
    { id: 'tianhe-road', name: '天河路', roadClass: 'primary', width: 42, points: [[-500, 260], [-160, 268], [160, 258], [500, 262]] },
    { id: 'sports-east-road', name: '体育东路', roadClass: 'secondary', width: 26, points: [[150, -500], [150, -120], [154, 180], [150, 500]] },
    { id: 'xiancun-road', name: '冼村路', roadClass: 'secondary', width: 24, points: [[-250, -500], [-250, 40], [-246, 500]] },
    { id: 'sports-west-road', name: '体育西路', roadClass: 'tertiary', width: 20, points: [[-420, -500], [-420, 500]] },
    { id: 'square-link', name: '南广场连接路', roadClass: 'service', width: 16, points: [[-250, 60], [-40, 60], [150, 60]] },
  ];
  const roads = roadLayout.map((road) => feature(road.id, 'road', {
    type: 'LineString',
    coordinates: road.points.map(([e, n]) => toWgs({ e, n, u: 0 }, origin)),
  }, { name: road.name, roadClass: road.roadClass, width: road.width }));

  // 米制体块布局：[中心 e, 中心 n, 宽, 深, 推断高度]。
  const buildingLayout = [
    [-430, 400, 110, 90, 32], [-300, 390, 90, 80, 46], [-90, 410, 120, 90, 27],
    [70, 405, 100, 70, 38], [280, 395, 110, 95, 55], [430, 380, 90, 80, 30],
    [-430, 190, 100, 80, 28], [-300, 180, 95, 75, 62], [-90, 175, 130, 100, 41],
    [70, 185, 105, 85, 74], [280, 170, 110, 90, 35], [430, 190, 90, 70, 48],
    [-420, -180, 120, 95, 25], [-280, -190, 100, 80, 52], [-60, -170, 160, 120, 96],
    [140, -180, 110, 90, 44], [320, -190, 120, 100, 67], [-400, -400, 110, 85, 29],
    [-180, -410, 120, 90, 58], [60, -400, 100, 80, 36], [280, -410, 130, 95, 71],
  ];
  const buildings = buildingLayout.map(([e, n, w, d, height], index) => {
    const ring = [
      [e - w / 2, n - d / 2], [e + w / 2, n - d / 2],
      [e + w / 2, n + d / 2], [e - w / 2, n + d / 2], [e - w / 2, n - d / 2],
    ].map(([ce, cn]) => toWgs({ e: ce, n: cn, u: 0 }, origin));
    return feature(`building-${String(index + 1).padStart(2, '0')}`, 'building', {
      type: 'Polygon', coordinates: [ring],
    }, { name: `示意体块 ${index + 1}`, height, heightSource: 'inferred' });
  });

  const landmarkLayout = [
    { id: 'start-tianhe-south-square', name: '天河体育中心南广场（起点示意）', category: 'start', e: 0, n: 0 },
    { id: 'tianhe-stadium', name: '天河体育中心体育场（示意）', category: 'stadium', e: 100, n: -170 },
    { id: 'teemall', name: '天河城（示意）', category: 'mall', e: -80, n: 290 },
    { id: 'victoria-plaza', name: '维多利广场（示意）', category: 'plaza', e: 310, n: 290 },
    // 路线控制点（示意）：关键交叉口，供路线叠加与位置核验；官方路线文件尚未固化。
    { id: 'route-control-west', name: '冼村路/南广场连接路控制点', category: 'route-control', e: -250, n: 60 },
    { id: 'route-control-east', name: '体育东路/南广场连接路控制点', category: 'route-control', e: 150, n: 60 },
    { id: 'route-control-north', name: '天河路/体育东路控制点', category: 'route-control', e: 150, n: 260 },
    { id: 'route-control-south', name: '天河路/冼村路控制点', category: 'route-control', e: -250, n: 260 },
  ];
  const landmarks = landmarkLayout.map((item) => feature(item.id, 'landmark', {
    type: 'Point', coordinates: toWgs({ e: item.e, n: item.n, u: 0 }, origin),
  }, { name: item.name, category: item.category }));

  const columns = 21;
  const rows = 21;
  const upMeters = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < columns; col += 1) {
      const e = -500 + (1000 * col) / (columns - 1);
      const n = -500 + (1000 * row) / (rows - 1);
      // 仅用于展示网格接线的缓坡占位面，不代表实测高程。
      upMeters.push(Number((0.0006 * e - 0.0004 * n).toFixed(3)));
    }
  }
  const terrain = {
    type: 'TerrainGrid',
    bounds: { minE: -500, minN: -500, maxE: 500, maxN: 500 },
    columns, rows, upMeters,
  };

  const corners = [[-500, -500], [500, 500]].map(([e, n]) => enuToWgs84({ e, n, u: 0 }, origin));
  return {
    origin,
    resources: { roads, buildings, landmarks, terrain },
    extent: {
      minLon: corners[0].lon, minLat: corners[0].lat,
      maxLon: corners[1].lon, maxLat: corners[1].lat,
    },
    counts: {
      roads: roads.length, buildings: buildings.length,
      landmarks: landmarks.length,
      routeControls: landmarks.filter((item) => item.properties.category === 'route-control').length,
      terrainVertices: upMeters.length,
    },
  };
}

/** 构建（并自动校验）场景包，返回可写入报告的统计。 */
export async function buildSamplePackage({
  outDir = DEFAULT_PACKAGE_DIR,
  generatedAt = DEFAULT_GENERATED_AT,
} = {}) {
  const startedAt = performance.now();
  const { resources, extent, counts } = buildSampleInputs();
  const files = [
    { role: 'roads', path: 'data/roads.geojson', value: { type: 'FeatureCollection', features: resources.roads } },
    { role: 'buildings', path: 'data/buildings.geojson', value: { type: 'FeatureCollection', features: resources.buildings } },
    { role: 'landmarks', path: 'data/landmarks.geojson', value: { type: 'FeatureCollection', features: resources.landmarks } },
    { role: 'terrain', path: 'data/terrain.json', value: resources.terrain },
    { role: 'attribution', path: 'docs/self-authored-provenance.md', value: PROVENANCE_DOC },
  ];

  const manifestEntries = [];
  for (const file of files) {
    const content = typeof file.value === 'string' ? file.value : `${JSON.stringify(file.value, null, 2)}\n`;
    const bytes = Buffer.from(content, 'utf8');
    await mkdir(path.dirname(path.join(outDir, file.path)), { recursive: true });
    await writeFile(path.join(outDir, file.path), bytes);
    manifestEntries.push({
      id: `guangzhou-start-${file.role}`,
      role: file.role,
      path: file.path,
      bytes: bytes.length,
      sha256: hashBytes(bytes),
      featureCount: file.value.features?.length ?? 0,
      license: selfAuthoredLicense(generatedAt),
    });
  }

  const tool = toolVersion();
  const manifest = buildScenePackageManifest({
    schemaVersion: SCENE_PACKAGE_SCHEMA_VERSION,
    packageId: 'guangzhou-marathon-start',
    name: '广州马拉松起点周边自建示意场景',
    version: '1.0.0',
    generatedAt,
    notes: '自建简化示意几何；非实测数据。起点坐标、道路中心线与建筑高度待官方路线与实测数据校准。详见包内 docs/self-authored-provenance.md。',
    // 工具版本来自 package.json，commit 来自当前 git HEAD，不用手写常量冒充。
    builder: { name: 'scripts/race-3d-scene-build.mjs', version: tool.version, commit: tool.commit },
    build: {
      parameters: {
        origin: ORIGIN_WGS84,
        gridSizeMeters: GRID_SIZE_METERS,
        defaultHeightMeters: DEFAULT_HEIGHT_METERS,
        extentMeters: { eastWest: 1000, northSouth: 1000 },
        geometrySource: 'self-authored-v1',
        terrain: 'flat-placeholder-grid-not-surveyed',
      },
      inputVersions: {
        geometry: 'self-authored-v1',
        provenanceDoc: 'self-authored-provenance-v1',
        coordinateContract: 'WGS84-ECEF-ENU-v1',
        tool: tool.version,
        gitCommit: tool.commit,
      },
      deterministic: true,
    },
    extent,
    origin: {
      ...ORIGIN_WGS84,
      verticalDatum: 'WGS84_ELLIPSOID',
      verticalOffsetMeters: 0,
      defaultHeightMeters: DEFAULT_HEIGHT_METERS,
    },
    coordinate: { inputCRS: 'WGS84', localCRS: 'ENU', unit: 'm', axes: ['+east', '+north', '+up'] },
    resources: manifestEntries,
  });
  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const verification = await verifyPackageDir(outDir);
  if (!verification.ok) {
    throw new Error(`场景包校验失败: ${verification.issues.map((i) => `[${i.code}] ${i.path}: ${i.message}`).join('; ')}`);
  }
  return {
    packageId: manifest.packageId,
    outDir,
    generatedAt,
    buildDurationMs: performance.now() - startedAt,
    geometry: counts,
    verification,
    resources: manifestEntries.map(({ role, path: resourcePath, bytes, sha256 }) => ({ role, path: resourcePath, bytes, sha256 })),
  };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(args.out ?? DEFAULT_PACKAGE_DIR);
  const action = async () => {
    if (args['verify-only'] === true) {
      const verification = await verifyPackageDir(outDir);
      process.stdout.write(`${JSON.stringify({ outDir, verification }, null, 2)}\n`);
      if (!verification.ok) process.exitCode = 1;
      return;
    }
    const report = await buildSamplePackage({
      outDir,
      generatedAt: typeof args['generated-at'] === 'string' ? args['generated-at'] : DEFAULT_GENERATED_AT,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  };
  action().catch((error) => {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
