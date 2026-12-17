/**
 * Phase 2 验收 / ADR-0027 决策 6、7：编辑器预览与正式出片共用同一求值器。
 *
 * 接缝：createChromiumRenderer(spec, { scenePage:'package-scene.html', packageDir, timelinePath })
 * 的公共契约。断言浏览器在指定帧的相机位姿与 Node 端 evaluateTimeline 完全一致，
 * 并验证重复帧逐字节一致、不同帧不同、正式渲染零外部请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';
import { evaluateTimeline, createAnchorContext } from '../modules/race-3d/camera/evaluator.mjs';
import { composePreviewTimeline } from '../modules/race-3d/camera/orchestrator.mjs';

const SPEC = createFrameSpec({ width: 160, height: 90, fps: 30, totalFrames: 4 });

function point(e, n, u) { return { e, n, u }; }

async function writeFixture(dir) {
  const timeline = composePreviewTimeline({
    id: 'fixture-timeline',
    name: '测试镜头',
    start: point(0, 0, 5),
    finish: point(200, 100, 6),
    landmarks: [{ id: 'stadium', position: point(60, 30, 12), category: 'stadium' }],
    routeSegments: [{ startMileageMeters: 0, endMileageMeters: 400 }],
    shotBudgetMs: {
      cityPanorama: 1000, startDive: 1000, routeCruise: 1000,
      landmarkOrbit: 1000, lowFlyby: 1000, finishRise: 1000,
    },
  });
  const bundle = {
    schemaVersion: '1.0',
    timeline,
    route: [
      { mileageMeters: 0, position: point(0, 0, 5) },
      { mileageMeters: 400, position: point(200, 100, 6) },
    ],
    landmarks: { stadium: point(60, 30, 12) },
  };
  const timelineFile = path.join(dir, 'camera.json');
  await writeFile(timelineFile, JSON.stringify(bundle));

  const files = {
    'roads.geojson': {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature', properties: { id: 'r', kind: 'road', width: 20 },
        geometry: { type: 'LineString', coordinates: [[113.323, 23.133], [113.325, 23.134]] },
      }],
    },
    'buildings.geojson': { type: 'FeatureCollection', features: [] },
    'landmarks.geojson': {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature', properties: { id: 'stadium', kind: 'landmark', category: 'stadium' },
        geometry: { type: 'Point', coordinates: [113.3235, 23.1333] },
      }],
    },
    'terrain.json': {
      type: 'TerrainGrid', bounds: { minE: -100, minN: -100, maxE: 300, maxN: 300 },
      columns: 2, rows: 2, upMeters: [0, 0, 0, 0],
    },
  };
  const license = {
    licenseId: 'SELF-AUTHORED', licenseUrl: 'https://example.org/license',
    attribution: 'fixture', source: 'fixture', sourceVersion: 'v1',
    accessedAt: '2026-12-17T00:00:00Z', redistributionAllowed: true,
    modificationAllowed: true, offlineCachingAllowed: true, shareAlike: false,
    videoExportAllowed: true, evidence: 'tests/fixtures/scene-package.md',
  };
  const { hashBytes, SCENE_PACKAGE_SCHEMA_VERSION } = await import(
    '../modules/race-3d/package/scene-package.mjs'
  );
  const resources = [];
  for (const [filename, content] of Object.entries(files)) {
    const bytes = Buffer.from(JSON.stringify(content), 'utf8');
    await writeFile(path.join(dir, filename), bytes);
    resources.push({
      id: filename, role: filename.replace(/\..*$/, ''), path: filename,
      bytes: bytes.length, sha256: hashBytes(bytes), license,
    });
  }
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    schemaVersion: SCENE_PACKAGE_SCHEMA_VERSION, packageId: 'camera-fixture',
    name: '镜头测试包', version: '1.0.0', generatedAt: '2026-12-17T00:00:00Z',
    builder: { name: 'test', version: '1.0.0' },
    build: { parameters: {}, inputVersions: {}, deterministic: true },
    extent: { minLon: 113.323, minLat: 23.133, maxLon: 113.325, maxLat: 23.134 },
    origin: {
      lon: 113.323, lat: 23.133, h: 0, verticalDatum: 'WGS84_ELLIPSOID',
      verticalOffsetMeters: 0, defaultHeightMeters: 24,
    },
    coordinate: { inputCRS: 'WGS84', localCRS: 'ENU', unit: 'm', axes: ['+east', '+north', '+up'] },
    resources,
  }));

  return { timeline, bundle };
}

test('镜头包 schema 非法时浏览器拒绝加载，不进入验证镜头回退', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'race3d-camera-bad-'));
  await writeFixture(dir);
  const badBundle = JSON.parse(await readFile(path.join(dir, 'camera.json'), 'utf8'));
  badBundle.timeline.schemaVersion = '9.9';
  await writeFile(path.join(dir, 'camera-bad.json'), JSON.stringify(badBundle));

  let renderer = null;
  try {
    renderer = await createChromiumRenderer(SPEC, {
      scenePage: 'package-scene.html',
      packageDir: dir,
      timelinePath: path.join(dir, 'camera-bad.json'),
    });
    assert.fail('非法镜头包必须拒绝加载');
  } catch (error) {
    assert.match(String(error), /schema|校验|CameraTimeline/i);
  } finally {
    if (renderer) await renderer.close();
  }
});

test('浏览器与 Node 共用时间轴求值器：指定帧位姿一致且确定性，零外部请求', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'race3d-camera-'));
  const { timeline, bundle } = await writeFixture(dir);
  const external = [];
  const renderer = await createChromiumRenderer(SPEC, {
    scenePage: 'package-scene.html',
    packageDir: dir,
    timelinePath: path.join(dir, 'camera.json'),
    pageSetup: async (page) => {
      page.on('request', (req) => {
        const url = new URL(req.url());
        if (url.protocol !== 'data:' && url.hostname !== '127.0.0.1') external.push(req.url());
      });
    },
  });

  try {
    const meta = renderer.meta;
    assert.equal(meta.cameraMode, 'timeline');
    assert.equal(meta.cameraTimelineId, 'fixture-timeline');

    // 与浏览器端共用同一个上下文构造器，直接验证「同一求值器 + 同一解析规则」。
    const context = createAnchorContext(bundle);

    for (const frameIndex of [0, 30, 75]) {
      const timeMs = (frameIndex / SPEC.fps) * 1000;
      const expected = evaluateTimeline(timeline, timeMs, context);
      const actual = await renderer.cameraPose(frameIndex);
      assert.deepEqual(actual, expected, `帧 ${frameIndex} 两端求值必须一致`);
    }

    const first = await renderer.renderFrame(30);
    assert.deepEqual(await renderer.renderFrame(30), first, '同一帧重复渲染必须逐字节一致');
    assert.notDeepEqual(await renderer.renderFrame(31), first, '不同帧画面应不同');
    assert.equal(createHash('sha256').update(first).digest('hex').length, 64);
    assert.deepEqual(external, []);
  } finally {
    await renderer.close();
  }
});
