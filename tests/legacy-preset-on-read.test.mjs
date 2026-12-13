/**
 * ADR 0021：旧工程的 `layout.sourcePresetId` 在编辑器读取时丢弃，Schema/CLI 写入闸门仍拒绝。
 *
 * 覆盖：共享纯函数、主编辑器 GET、校准原型 GET、编辑后 PUT 往返、直接 PUT 旧字段被拒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadSchema, stripLegacySourcePreset, validateProject } from '../cli/project.mjs';
import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VALID_PROJECT = readFileSync(path.join(FIXTURES, 'project.valid.json'), 'utf8');

function legacyProject() {
  const project = JSON.parse(VALID_PROJECT);
  project.layout.sourcePresetId = 'douyin-portrait';
  return project;
}

function tempRoot(t, project) {
  const root = mkdtempSync(path.join(tmpdir(), 'hud-legacy-read-'));
  t.after(() => removeQuietly(t, root));
  mkdirSync(path.join(root, 'assets'));
  writeFileSync(path.join(root, 'assets', 'run.mp4'), 'video placeholder');
  copyFileSync(path.join(REPO_ROOT, 'activity_662602587.tcx'), path.join(root, 'activity.tcx'));

  const configured = { ...project };
  configured.tcx = { path: './activity.tcx' };
  writeFileSync(path.join(root, 'project.json'), JSON.stringify(configured));
  return { root, configured };
}

async function withServer(t, root, run) {
  const handle = await startEditorServer({ root });
  t.after(() => handle.close());
  return run(handle);
}

test('stripLegacySourcePreset 是纯函数：只删该字段，无字段时原样返回', () => {
  const project = legacyProject();
  const normalized = stripLegacySourcePreset(project);

  assert.notEqual(normalized, project);
  assert.equal(Object.hasOwn(project.layout, 'sourcePresetId'), true);
  assert.equal(Object.hasOwn(normalized.layout, 'sourcePresetId'), false);
  assert.deepEqual(validateProject(normalized, loadSchema()), []);

  const clean = { layout: { components: [] } };
  assert.equal(stripLegacySourcePreset(clean), clean);
  assert.equal(stripLegacySourcePreset(null), null);
});

test('GET /api/project 下发旧工程时丢弃遗留字段', async (t) => {
  const { root } = tempRoot(t, legacyProject());
  await withServer(t, root, async (server) => {
    const response = await fetch(`${server.url}/api/project?path=project.json`);
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(Object.hasOwn(body.project.layout, 'sourcePresetId'), false);
    assert.deepEqual(validateProject(body.project, loadSchema()), []);
  });
});

test('GET /api/timeline/data 的 config 丢弃遗留字段（校准原型保存路径）', async (t) => {
  const { root } = tempRoot(t, legacyProject());
  await withServer(t, root, async (server) => {
    const response = await fetch(`${server.url}/api/timeline/data?project=project.json`);
    const body = await response.json();

    assert.equal(response.status, 200, JSON.stringify(body.errors ?? []));
    assert.equal(body.ok, true);
    assert.equal(Object.hasOwn(body.config.layout, 'sourcePresetId'), false);
    assert.deepEqual(validateProject(body.config, loadSchema()), []);
  });
});

test('读取后 PUT 保存成功，落盘为干净工程（校准页保存偏移的往返）', async (t) => {
  const { root } = tempRoot(t, legacyProject());
  await withServer(t, root, async (server) => {
    const read = await (await fetch(`${server.url}/api/project?path=project.json`)).json();
    const config = { ...read.project, alignmentOffsetMs: 1234 };

    const response = await fetch(`${server.url}/api/project?path=project.json`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
    });
    const body = await response.json();

    assert.equal(response.status, 200, JSON.stringify(body.errors ?? []));
    const saved = JSON.parse(readFileSync(path.join(root, 'project.json'), 'utf8'));
    assert.equal(saved.alignmentOffsetMs, 1234);
    assert.equal(Object.hasOwn(saved.layout, 'sourcePresetId'), false);
  });
});

test('直接 PUT 带遗留字段仍被拒绝：Schema 是写入闸门', async (t) => {
  const { root } = tempRoot(t, legacyProject());
  await withServer(t, root, async (server) => {
    const response = await fetch(`${server.url}/api/project?path=project.json`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(legacyProject()),
    });
    const body = await response.json();

    assert.equal(response.status, 422);
    assert.equal(body.ok, false);
    assert.ok(body.errors.some((error) => /sourcePresetId/.test(error)));
  });
});
