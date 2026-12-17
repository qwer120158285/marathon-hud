/**
 * Phase 2 示例镜头包构建器：为广州起点场景包生成可编辑的赛事预览初稿。
 *
 * 镜头包是项目级数据（ADR-0027 决策 4），与场景包分离：只引用地标 id 与
 * 路线里程，不嵌入 Three.js 对象、地理坐标文件或 TCX 活动数据。构建器完全
 * 确定性，相同输入逐字节一致；产物可被编辑器人工修改而不被本脚本覆盖。
 *
 *   node scripts/race-3d-camera-build.mjs
 *   node scripts/race-3d-camera-build.mjs --out data/camera-timelines/guangzhou-start
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGeoOrigin, wgs84ToEnu } from '../modules/race-3d/geo/coordinate.mjs';
import { composePreviewTimeline } from '../modules/race-3d/camera/orchestrator.mjs';
import { parseArgs } from '../cli/race-3d-render.mjs';
import { DEFAULT_PACKAGE_DIR } from './race-3d-scene-build.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUTPUT_DIR = path.join(REPO_ROOT, 'data', 'camera-timelines', 'guangzhou-start');
const ORIGIN_WGS84 = { lon: 113.323, lat: 23.133, h: 0 };

async function loadLandmarks(packageDir, origin) {
  const geojson = JSON.parse(await readFile(path.join(packageDir, 'data', 'landmarks.geojson'), 'utf8'));
  const landmarks = [];
  for (const feature of geojson.features) {
    const category = feature.properties.category ?? 'poi';
    if (category === 'route-control') continue;
    const [lon, lat, h] = feature.geometry.coordinates;
    const position = wgs84ToEnu({ lon, lat, h: h ?? 0 }, origin);
    landmarks.push({ id: feature.properties.id, position, category });
  }
  return landmarks;
}

async function build() {
  const args = parseArgs(process.argv.slice(2));
  const outputDir = typeof args.out === 'string'
    ? path.resolve(args.out) : DEFAULT_OUTPUT_DIR;
  const origin = createGeoOrigin(ORIGIN_WGS84);
  const landmarks = await loadLandmarks(DEFAULT_PACKAGE_DIR, origin);
  const start = landmarks.find((item) => item.category === 'start')?.position ?? { e: 0, n: 0, u: 5 };
  const finish = landmarks.find((item) => item.id === 'victoria-plaza')?.position
    ?? { e: 310, n: 290, u: 10 };

  const timeline = composePreviewTimeline({
    id: 'guangzhou-marathon-start-preview',
    name: '广州马拉松起点赛事预览初稿',
    start,
    finish,
    landmarks,
    routeSegments: [
      { startMileageMeters: 0, endMileageMeters: 300 },
      { startMileageMeters: 300, endMileageMeters: 950 },
    ],
    milestones: [{ mileageMeters: 0 }, { mileageMeters: 300 }, { mileageMeters: 950 }],
    fps: 30,
  });

  const landmarkMap = Object.fromEntries(landmarks.map((item) => [item.id, item.position]));
  const route = [
    { mileageMeters: 0, position: start },
    { mileageMeters: 300, position: { e: 180, n: 60, u: 12 } },
    { mileageMeters: 950, position: finish },
  ];
  const bundle = {
    schemaVersion: '1.0',
    projectId: 'guangzhou-marathon-start',
    scenePackageId: 'guangzhou-marathon-start',
    timeline,
    route,
    landmarks: landmarkMap,
  };

  await mkdir(outputDir, { recursive: true });
  await writeFile(path.join(outputDir, 'camera.json'), `${JSON.stringify(bundle, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    output: path.join(outputDir, 'camera.json'),
    timelineId: timeline.id,
    shots: timeline.shots.length,
    durationMs: timeline.shots[timeline.shots.length - 1].startMs
      + timeline.shots[timeline.shots.length - 1].durationMs,
  }, null, 2)}\n`);
}

build().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
