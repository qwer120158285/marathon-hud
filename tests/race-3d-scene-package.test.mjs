/**
 * Phase 1 验收 1/6：Scene Package 的 schema、资源完整性与素材准入校验。
 *
 * 独立真值：'abc' 的 SHA-256 是已公布的固定值；许可判断来自 issue #66 用户
 * 确认的准入策略（CC0/CC-BY/Apache-2.0/CDLA-Permissive 允许，ODbL 拒绝）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  SCENE_PACKAGE_SCHEMA_VERSION,
  validateManifestSchema,
} from '../modules/race-3d/package/manifest-schema.mjs';
import { evaluateResourceLicense } from '../modules/race-3d/package/license-policy.mjs';
import {
  buildScenePackageManifest,
  hashBytes,
  verifyPackageDir,
} from '../modules/race-3d/package/scene-package.mjs';

const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

function makeLicense(overrides = {}) {
  return {
    licenseId: 'CC0-1.0',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
    attribution: '自建简化几何，作者 marathon-hud 项目',
    source: 'self-authored',
    sourceVersion: '2026-12-17',
    accessedAt: '2026-12-17T00:00:00Z',
    redistributionAllowed: true,
    modificationAllowed: true,
    offlineCachingAllowed: true,
    shareAlike: false,
    videoExportAllowed: true,
    evidence: 'tests/fixtures/self-authored-provenance.md',
    ...overrides,
  };
}

function resource(role, overrides = {}) {
  return {
    id: `res-${role}`,
    role,
    path: `data/${role}.geojson`,
    bytes: 3,
    sha256: ABC_SHA256,
    license: makeLicense(),
    ...overrides,
  };
}

function makeManifest(overrides = {}) {
  return {
    schemaVersion: SCENE_PACKAGE_SCHEMA_VERSION,
    packageId: 'guangzhou-marathon-start',
    name: '广州马拉松起点样例',
    version: '1.0.0',
    generatedAt: '2026-12-17T00:00:00Z',
    builder: { name: 'race-3d-scene-build', version: '1.0.0' },
    build: { parameters: { gridSizeMeters: 30 }, inputVersions: { geometry: 'self-authored-v1' }, deterministic: true },
    extent: { minLon: 113.3175, minLat: 23.1285, maxLon: 113.3285, maxLat: 23.1375 },
    origin: {
      lon: 113.323, lat: 23.133, h: 12, verticalDatum: 'WGS84_ELLIPSOID',
      verticalOffsetMeters: 0, defaultHeightMeters: 24,
    },
    coordinate: { inputCRS: 'WGS84', localCRS: 'ENU', unit: 'm', axes: ['+east', '+north', '+up'] },
    resources: ['roads', 'buildings', 'terrain', 'landmarks'].map((role) => resource(role)),
    ...overrides,
  };
}

test('manifest schema：合法清单通过；缺字段/坏哈希/绝对路径/多余字段被拒绝', () => {
  assert.deepEqual(validateManifestSchema(makeManifest()), []);

  const { version, ...missingVersion } = makeManifest();
  assert.ok(validateManifestSchema(missingVersion).some((i) => i.path === '/version'));

  const badHash = makeManifest();
  badHash.resources[0].sha256 = 'not-a-hash';
  assert.ok(validateManifestSchema(badHash).some((i) => i.path === '/resources/0/sha256'));

  const absolutePath = makeManifest();
  absolutePath.resources[0].path = '/etc/passwd';
  assert.ok(validateManifestSchema(absolutePath).some((i) => i.path === '/resources/0/path'));

  assert.ok(validateManifestSchema({ ...makeManifest(), surprise: 1 }).some((i) => i.path === '/surprise'));
});

test('资源完整性：SHA-256 命中公布值；篡改、缺失、字节数不符都给出具体路径', async () => {
  assert.equal(hashBytes(Buffer.from('abc', 'utf8')), ABC_SHA256);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'scene-pkg-'));
  await mkdir(path.join(dir, 'data'), { recursive: true });
  await writeFile(path.join(dir, 'data/roads.geojson'), 'abc');
  // 其余三个资源先复制同样内容，保证 schema 层通过。
  for (const role of ['buildings', 'terrain', 'landmarks']) {
    await writeFile(path.join(dir, `data/${role}.geojson`), 'abc');
  }
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(makeManifest()));

  let report = await verifyPackageDir(dir);
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.resourceCount, 4);

  await writeFile(path.join(dir, 'data/roads.geojson'), 'abd');
  report = await verifyPackageDir(dir);
  assert.ok(report.issues.some((i) => i.code === 'HASH_MISMATCH' && i.path === 'data/roads.geojson'));

  const missing = makeManifest();
  missing.resources[0].path = 'data/nope.geojson';
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(missing));
  report = await verifyPackageDir(dir);
  assert.ok(report.issues.some((i) => i.code === 'MISSING_FILE' && i.path === 'data/nope.geojson'));

  const wrongBytes = makeManifest();
  wrongBytes.resources[1].bytes = 999;
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(wrongBytes));
  report = await verifyPackageDir(dir);
  assert.ok(report.issues.some((i) => i.code === 'BYTES_MISMATCH' && i.path === 'data/buildings.geojson'));

  const missingSnapshot = makeManifest();
  missingSnapshot.resources[0].license.licenseSnapshotPath = 'licenses/not-downloaded.md';
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(missingSnapshot));
  report = await verifyPackageDir(dir);
  assert.ok(report.issues.some((i) => i.code === 'SNAPSHOT_MISSING'
    && i.path === 'licenses/not-downloaded.md'));
});

test('素材准入：拒绝 ODbL、许可不明、不可再分发、不可导出视频；CC0 与自建来源通过', () => {
  assert.deepEqual(evaluateResourceLicense(makeLicense()), []);

  for (const [label, overrides] of [
    ['ODbL', { licenseId: 'ODbL-1.0' }],
    ['许可不明', { licenseId: 'UNKNOWN' }],
    ['不可再分发', { redistributionAllowed: false }],
    ['不可修改', { modificationAllowed: false }],
    ['不可离线缓存', { offlineCachingAllowed: false }],
    ['不可导出视频', { videoExportAllowed: false }],
    ['缺来源', { source: '' }],
    ['缺证据', { evidence: '' }],
    ['缺署名', { attribution: '' }],
    ['shareAlike 未关闭', { shareAlike: true }],
  ]) {
    const issues = evaluateResourceLicense(makeLicense(overrides));
    assert.ok(issues.length > 0, `${label} 必须被拒绝`);
  }

  assert.deepEqual(evaluateResourceLicense(makeLicense({ licenseId: 'CC-BY-4.0' })), []);
  assert.deepEqual(evaluateResourceLicense(makeLicense({ licenseId: 'SELF-AUTHORED' })), []);
});

test('素材准入：Copernicus DEM 不是 CC0，必须附来源声明快照才通过', () => {
  const copernicus = makeLicense({
    licenseId: 'COPERNICUS-DEM-GLO30',
    source: 'Copernicus Data Space Ecosystem',
    licenseUrl: 'https://dataspace.copernicus.eu/',
  });
  assert.ok(evaluateResourceLicense(copernicus).some((i) => i.code === 'LICENSE_NOTICE_REQUIRED'));
  assert.ok(evaluateResourceLicense({
    ...copernicus,
    noticeIncluded: true,
    evidence: 'licenses/copernicus-dem-glo30-notice.md',
  }).some((i) => i.code === 'LICENSE_NOTICE_REQUIRED'), '仅声明 noticeIncluded 但没有快照路径仍不通过');
  assert.deepEqual(evaluateResourceLicense({
    ...copernicus,
    noticeIncluded: true,
    evidence: 'licenses/copernicus-dem-glo30-notice.md',
    licenseSnapshotPath: 'licenses/copernicus-dem-glo30-notice.md',
  }), []);
});

test('构建器：产出冻结且确定性的 manifest，包校验给出资源规模', () => {
  const manifest = buildScenePackageManifest(makeManifest());
  assert.ok(Object.isFrozen(manifest));
  assert.equal(manifest.schemaVersion, SCENE_PACKAGE_SCHEMA_VERSION);
  assert.deepEqual(
    buildScenePackageManifest(makeManifest()),
    manifest,
    '相同输入必须产出相同 manifest（可重复构建）',
  );
});
