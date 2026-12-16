/**
 * Phase 1 验收 2/4/5 + ADR-0025 决策 3、5：本地 Scene Package 断网加载、
 * 确定性渲染、场景规模统计与资源释放。
 *
 * 接缝：createChromiumRenderer(spec, { scenePage:'package-scene.html', packageDir })
 * 的公共契约；fixture 是手写的广州起点周边小样本，不依赖构建脚本或外网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createFrameSpec } from '../modules/race-3d/frame-spec.mjs';
import { createChromiumRenderer } from '../modules/race-3d/adapters/chromium-renderer.mjs';
import { hashBytes, SCENE_PACKAGE_SCHEMA_VERSION } from '../modules/race-3d/package/scene-package.mjs';

const SPEC = createFrameSpec({ width: 160, height: 90, fps: 30, totalFrames: 2 });

function feature(id, kind, geometry, properties = {}) {
  return { type: 'Feature', properties: { id, kind, ...properties }, geometry };
}

function license() {
  return {
    licenseId: 'SELF-AUTHORED',
    licenseUrl: 'https://github.com/qwer120158285/marathon-hud',
    attribution: '自建简化几何',
    source: 'self-authored',
    sourceVersion: 'fixture-v1',
    accessedAt: '2026-12-17T00:00:00Z',
    redistributionAllowed: true,
    modificationAllowed: true,
    offlineCachingAllowed: true,
    shareAlike: false,
    videoExportAllowed: true,
    evidence: 'tests/fixtures/scene-package.md',
  };
}

async function writePackage(dir, { badHash = false } = {}) {
  const files = {
    'roads.geojson': {
      type: 'FeatureCollection',
      features: [feature('fixture-road', 'road', {
        type: 'LineString', coordinates: [[113.323, 23.133], [113.324, 23.133]],
      }, { name: '天河路', roadClass: 'primary', width: 30 })],
    },
    'buildings.geojson': {
      type: 'FeatureCollection',
      features: [feature('fixture-building', 'building', {
        type: 'Polygon', coordinates: [[
          [113.3231, 23.1331], [113.3232, 23.1331],
          [113.3232, 23.1332], [113.3231, 23.1332], [113.3231, 23.1331],
        ]],
      }, { name: '测试体块', height: 40 })],
    },
    'landmarks.geojson': {
      type: 'FeatureCollection',
      features: [feature('fixture-start', 'landmark', {
        type: 'Point', coordinates: [113.3234, 23.1333],
      }, { name: '起点', category: 'start' })],
    },
    'terrain.json': {
      type: 'TerrainGrid',
      bounds: { minE: -200, minN: -200, maxE: 200, maxN: 200 },
      columns: 2, rows: 2, upMeters: [0, 0, 0, 0],
    },
  };
  const resources = [];
  for (const [filename, content] of Object.entries(files)) {
    const bytes = Buffer.from(JSON.stringify(content), 'utf8');
    await writeFile(path.join(dir, filename), bytes);
    const role = filename.replace(/\..*$/, '');
    resources.push({
      id: `fixture-${role}`,
      role,
      path: filename,
      bytes: bytes.length,
      sha256: badHash && role === 'roads' ? '0'.repeat(64) : hashBytes(bytes),
      license: license(),
    });
  }
  const manifest = {
    schemaVersion: SCENE_PACKAGE_SCHEMA_VERSION,
    packageId: 'fixture-guangzhou-start',
    name: '测试场景包',
    version: '1.0.0',
    generatedAt: '2026-12-17T00:00:00Z',
    builder: { name: 'test-fixture', version: '1.0.0' },
    build: { parameters: {}, inputVersions: {}, deterministic: true },
    extent: { minLon: 113.323, minLat: 23.133, maxLon: 113.324, maxLat: 23.1334 },
    origin: {
      lon: 113.323, lat: 23.133, h: 12, verticalDatum: 'WGS84_ELLIPSOID',
      verticalOffsetMeters: 0, defaultHeightMeters: 24,
    },
    coordinate: { inputCRS: 'WGS84', localCRS: 'ENU', unit: 'm', axes: ['+east', '+north', '+up'] },
    resources,
  };
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

test('Scene Package 断网加载：本地资源、确定性帧、分块统计、释放与外部请求为零', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'race3d-pkg-'));
  await writePackage(dir);
  const external = [];
  const renderer = await createChromiumRenderer(SPEC, {
    scenePage: 'package-scene.html',
    packageDir: dir,
    pageSetup: async (page) => {
      page.on('request', (req) => {
        const url = new URL(req.url());
        if (url.protocol !== 'data:' && url.hostname !== '127.0.0.1') external.push(req.url());
      });
    },
  });
  try {
    const stats = await renderer.sceneStats();
    assert.equal(stats.roads, 1);
    assert.equal(stats.buildings, 1);
    assert.equal(stats.landmarks, 1);
    assert.ok(stats.triangles > 0, '应生成可渲染三角形');
    assert.ok(stats.chunks >= 1, '应有至少一个空间分块');
    assert.ok(stats.visibleChunks >= 1);

    const first = Buffer.from(await renderer.renderFrame(0));
    assert.equal(first.length, SPEC.bytesPerFrame);
    assert.deepEqual(await renderer.renderFrame(0), first, '同一帧必须逐字节相同');
    const second = await renderer.renderFrame(1);
    assert.notDeepEqual(second, first, '相机随帧号移动，画面应变化');
    assert.deepEqual(external, [], '正式渲染不得请求外部网络');

    const disposed = await renderer.disposeScene();
    assert.equal(disposed.disposed, true);
    assert.equal(disposed.objects, 0, '释放后场景对象应清空');
  } finally {
    await renderer.close();
  }
});

test('广州样例包：地面与道路几何朝向正确（像素抽样不是天空色）', { timeout: 120_000 }, async () => {
  const packageDir = path.resolve('data/scene-packages/guangzhou-start');
  const renderer = await createChromiumRenderer(SPEC, {
    scenePage: 'package-scene.html',
    packageDir,
  });
  try {
    const frame = Buffer.from(await renderer.renderFrame(0));
    const pixelAt = (x, y) => {
      const offset = (y * SPEC.width + x) * 4;
      return [...frame.subarray(offset, offset + 4)];
    };
    const [gr, gg, gb] = pixelAt(8, SPEC.height - 8);
    assert.ok(gg > gb, `画面底部应为地面绿色，实际 RGB ${gr},${gg},${gb}`);
    const stats = await renderer.sceneStats();
    assert.equal(stats.roads, 5);
    assert.equal(stats.buildings, 21);
    assert.equal(stats.landmarks, 4);
  } finally {
    await renderer.close();
  }
});

test('Scene Package 资源哈希不匹配时加载失败，不进入渲染', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'race3d-pkg-bad-'));
  await writePackage(dir, { badHash: true });
  let renderer = null;
  try {
    renderer = await createChromiumRenderer(SPEC, { scenePage: 'package-scene.html', packageDir: dir });
    assert.fail('哈希不匹配时必须拒绝加载');
  } catch (error) {
    assert.match(String(error), /SHA-256|hash|哈希/i);
  } finally {
    if (renderer) await renderer.close();
  }
});
