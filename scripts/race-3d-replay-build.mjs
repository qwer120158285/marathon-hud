/**
 * Phase 3 回放包构建器：把仓库已有 TCX 活动映射到场景路线与 3D 播放时间轴。
 *
 * 设计口径（写进报告）：TCX 提供活动时间/里程/配速/心率语义，场景路线提供米制位置几何；
 * 两者用「里程比例」对齐，不把 WGS84 GPS 直接铺到自建示意场景（坐标相距数百公里）。
 * 产物确定性：相同 TCX + 镜头包 + 参数 → 逐字节一致。
 *
 *   node scripts/race-3d-replay-build.mjs
 *   node scripts/race-3d-replay-build.mjs --tcx activity_20250921.tcx --frames 60
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readTcx } from '../data/tcx.mjs';
import { buildMotion } from '../data/interpolate.mjs';
import { createRaceRoute, validateRaceRouteSchema } from '../modules/race-3d/route/model.mjs';
import { cleanGpsTrack, buildReplayRoute, replayAtFrame } from '../modules/race-3d/route/replay.mjs';
import { buildRouteLayers } from '../modules/race-3d/route/layers.mjs';
import { createGeoOrigin, wgs84ToEnu } from '../modules/race-3d/geo/coordinate.mjs';
import { parseArgs } from '../cli/race-3d-render.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUTPUT = path.join(REPO_ROOT, 'data', 'replay-packages', 'guangzhou-start');
const DEFAULT_PROJECT = path.join(REPO_ROOT, 'project.json');
const DEFAULT_CAMERA = path.join(REPO_ROOT, 'data', 'camera-timelines', 'guangzhou-start', 'camera.json');
const ORIGIN_WGS84 = { lon: 113.323, lat: 23.133, h: 0 };

async function build() {
  const args = parseArgs(process.argv.slice(2));
  // 默认与 HUD 共用 project.json 的数据源，保证指定帧里程/配速/心率一致；
  // CLI 出片时会再次核对 replay.source.tcxPath 与工程数据源一致。
  const project = JSON.parse(await readFile(DEFAULT_PROJECT, 'utf8'));
  const defaultTcx = project.tcx?.path;
  const tcxPath = path.resolve(typeof args.tcx === 'string' ? args.tcx : defaultTcx);
  const cameraPath = typeof args.camera === 'string' ? path.resolve(args.camera) : DEFAULT_CAMERA;
  const outputDir = typeof args.out === 'string' ? path.resolve(args.out) : DEFAULT_OUTPUT;
  const fps = args.fps === undefined ? (project.output?.fps ?? 30) : Number(args.fps);
  const frames = args.frames === undefined ? 765 : Number(args.frames);
  // 与工程共用对齐偏移：否则 HUD（project.json 的 offset）与回放包（烘焙的 offset）
  // 在指定帧取到不同活动时刻，里程/配速/心率对不上（Phase 3 验收硬要求）。
  const alignmentOffsetMs = project.alignmentOffsetMs ?? 0;
  if (!Number.isInteger(fps) || fps <= 0 || !Number.isInteger(frames) || frames <= 0) {
    throw new Error(`fps/frames 必须是正整数，实际为 ${fps}/${frames}`);
  }

  const activity = readTcx(tcxPath);
  const motion = buildMotion(activity.samples);
  const bundle = JSON.parse(await readFile(cameraPath, 'utf8'));
  const origin = createGeoOrigin(ORIGIN_WGS84);

  // 场景路线：镜头包内的里程采样表就是示意路线的米制几何，作为 3D 位置来源。
  const route = createRaceRoute({
    id: 'guangzhou-start-replay-route',
    source: 'official',
    name: '广州起点回放示意路线',
    points: bundle.route.map((entry) => ({
      position: entry.position,
      mileageMeters: entry.mileageMeters,
    })),
  });
  const schemaIssues = validateRaceRouteSchema(route);
  if (schemaIssues.length > 0) {
    throw new Error(`镜头包路线非法：${JSON.stringify(schemaIssues)}`);
  }

  // GPS 清洗结果单独记录：真实样本若含缺失/漂移，报告里如实给出计数，不编造轨迹。
  const cleaned = cleanGpsTrack(activity.samples, {
    toEnu: ({ lat, lon }) => wgs84ToEnu({ lat, lon, h: 0 }, origin),
  });
  const tcxRoute = buildReplayRoute(cleaned, { id: 'tcx-gps-normalized' });

  const frameStates = [];
  for (let frame = 0; frame < frames; frame += 1) {
    const state = replayAtFrame({ motion, route, fps, alignmentOffsetMs }, frame);
    // 与 replayAtFrame 内部同一里程口径：按 HUD 里程区间比例映射到路线里程。
    const routeMeters = state.mileageRatio * route.totalMeters;
    const layers = buildRouteLayers(route, routeMeters);
    frameStates.push(Object.freeze({
      frame,
      activityTimeMs: state.activityTimeMs,
      distanceM: state.metrics.distanceM,
      paceSecPerKm: state.metrics.paceSecPerKm,
      heartRateBpm: state.metrics.heartRateBpm,
      routeMeters,
      gap: layers.gap,
      marker: layers.marker,
      completedCount: layers.completed.length,
    }));
  }

  const replay = {
    schemaVersion: '1.0',
    projectId: bundle.projectId,
    scenePackageId: bundle.scenePackageId,
    cameraBundleId: bundle.timeline?.id ?? null,
    source: {
      tcxPath: path.relative(REPO_ROOT, tcxPath),
      startTimeUtc: activity.startTimeUtc,
      durationMs: activity.durationMs,
      totalDistanceM: activity.totalDistanceM,
      trackpointCount: activity.trackpointCount,
      duplicateTimestamps: activity.duplicateTimestamps,
    },
    gpsQuality: {
      keptPoints: cleaned.points.length,
      missingGpsCount: cleaned.missingGpsCount,
      droppedCount: cleaned.droppedCount,
      gapCount: cleaned.gapCount,
      duplicateTimestamps: cleaned.duplicateTimestamps,
      tcxRouteMeters: tcxRoute.totalMeters,
    },
    fps,
    totalFrames: frames,
    alignmentOffsetMs,
    origin: ORIGIN_WGS84,
    route: {
      id: route.id,
      source: route.source,
      points: route.points.map((p) => ({ position: p.position, mileageMeters: p.mileageMeters })),
      totalMeters: route.totalMeters,
    },
    frames: frameStates,
  };

  await mkdir(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, 'replay.json');
  await writeFile(outputPath, `${JSON.stringify(replay, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    output: outputPath,
    tcx: replay.source.tcxPath,
    frames,
    durationSec: frames / fps,
    routeMeters: route.totalMeters,
    gpsQuality: replay.gpsQuality,
  }, null, 2)}\n`);
}

build().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`);
  process.exitCode = 1;
});
