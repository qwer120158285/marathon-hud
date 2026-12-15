/**
 * 中间产物清理端点的 HTTP 接缝测试：起服务 + fetch。
 *
 * 只断言外部可见行为——HTTP 响应、磁盘上哪些文件被删 / 保留、越权拒绝、
 * 删除失败逐条上报；不测内部函数，不占用渲染 / 预览的单例槽。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VALID_PROJECT = readFileSync(path.join(FIXTURES, 'project.valid.json'), 'utf8');

/** 临时仓库根：模拟真实工程目录，所有产物都只写在 tmp 下。 */
function tempRoot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'hud-cleanup-'));
  writeFileSync(path.join(root, 'project.json'), VALID_PROJECT);
  t.after(() => removeQuietly(t, root));
  return root;
}

/** 铺好各类产物：抽帧预览、派生素材、成片、监管记录各一份。 */
function seedArtifacts(root) {
  const write = (relative, content = 'x') => {
    const absolute = path.join(root, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
    return absolute;
  };
  return {
    previewFrame: write('out/preview/2026-01-01T00-00-00Z/frame-01.png'),
    previewManifest: write('out/preview/2026-01-01T00-00-00Z/manifest.json', '{}'),
    derived: write('out/derived/clip-8bit.mp4'),
    finalVideo: write('out/final.mp4'),
    runRecord: write('out/.render-state/runs/run-1.json', '{}'),
  };
}

async function withServer(t, root, run) {
  const handle = await startEditorServer({ root });
  t.after(() => handle.close());
  return run(handle);
}

const cleanupUrl = (server) => `${server.url}/api/cleanup`;

test('POST /api/cleanup 只删抽帧预览与派生素材，成片 / 工程配置 / 监管记录保留', async (t) => {
  const root = tempRoot(t);
  const files = seedArtifacts(root);
  await withServer(t, root, async (server) => {
    const response = await fetch(cleanupUrl(server), { method: 'POST' });
    const body = await response.json();

    assert.equal(response.status, 202);
    assert.equal(body.ok, true);
    assert.deepEqual(body.result.preview.deleted, ['out/preview/2026-01-01T00-00-00Z']);
    assert.deepEqual(body.result.derived.deleted, ['out/derived/clip-8bit.mp4']);
    assert.deepEqual(body.failures, []);

    assert.equal(existsSync(files.previewFrame), false);
    assert.equal(existsSync(files.previewManifest), false);
    assert.equal(existsSync(files.derived), false);
    assert.equal(existsSync(files.finalVideo), true);
    assert.equal(readFileSync(files.runRecord, 'utf8'), '{}');
    assert.equal(readFileSync(path.join(root, 'project.json'), 'utf8'), VALID_PROJECT);

    // 没有成功渲染也能清理；清理不占渲染 / 预览单例槽。
    assert.deepEqual(await (await fetch(`${server.url}/api/render`)).json(), { ok: true, task: null });
    assert.deepEqual(await (await fetch(`${server.url}/api/preview`)).json(), { ok: true, task: null });
  });
});

test('POST /api/cleanup 拒绝越出仓库根与非白名单路径（403），且不做任何删除', async (t) => {
  const root = tempRoot(t);
  const files = seedArtifacts(root);
  await withServer(t, root, async (server) => {
    for (const requested of [
      '..%2Foutside.txt', '/etc/passwd', 'project.json', 'out/final.mp4',
      'out/.render-state/runs/run-1.json',
    ]) {
      const pathValue = requested === '..%2Foutside.txt' ? '../outside.txt' : requested;
      const response = await fetch(cleanupUrl(server), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: [pathValue] }),
      });
      const body = await response.json();
      assert.equal(response.status, 403, pathValue);
      assert.equal(body.ok, false, pathValue);
      assert.ok(body.errors.some((error) => /越界/.test(error)), JSON.stringify(body.errors));
    }

    assert.equal(existsSync(files.previewFrame), true);
    assert.equal(existsSync(files.derived), true);
    assert.equal(existsSync(files.finalVideo), true);
    assert.equal(existsSync(files.runRecord), true);
  });
});

test('POST /api/cleanup 拒绝经符号链接逃逸到仓库外的路径，外部文件保留', async (t) => {
  const root = tempRoot(t);
  const files = seedArtifacts(root);
  const outside = mkdtempSync(path.join(tmpdir(), 'hud-cleanup-outside-'));
  t.after(() => removeQuietly(t, outside));
  const victim = path.join(outside, 'victim.txt');
  writeFileSync(victim, 'keep me');
  symlinkSync(outside, path.join(root, 'out/derived/escape'));

  await withServer(t, root, async (server) => {
    const escaped = await fetch(cleanupUrl(server), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paths: ['out/derived/escape/victim.txt'] }),
    });
    assert.equal(escaped.status, 403);
    assert.equal((await escaped.json()).ok, false);
    assert.equal(readFileSync(victim, 'utf8'), 'keep me');

    // 默认全量清理遇到逃逸符号链接也必须整体拒绝，不悄悄删掉别的产物。
    const all = await fetch(cleanupUrl(server), { method: 'POST' });
    assert.equal(all.status, 403);
    assert.equal(existsSync(files.previewFrame), true);
    assert.equal(existsSync(files.derived), true);
    assert.equal(readFileSync(victim, 'utf8'), 'keep me');
  });
});

test('删除失败逐条返回路径与原因，部分失败不谎报全部成功', async (t) => {
  const root = tempRoot(t);
  const files = seedArtifacts(root);
  await withServer(t, root, async (server) => {
    const response = await fetch(cleanupUrl(server), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        paths: ['out/derived/missing.mp4', 'out/preview/2026-01-01T00-00-00Z/frame-01.png'],
      }),
    });
    const body = await response.json();

    assert.equal(response.status, 202);
    assert.equal(body.ok, false);
    assert.equal(body.failures.length, 1);
    assert.equal(body.failures[0].path, 'out/derived/missing.mp4');
    assert.ok(body.failures[0].reason.length > 0);
    assert.equal(body.result.derived.failures[0].path, 'out/derived/missing.mp4');
    assert.deepEqual(body.result.preview.deleted, ['out/preview/2026-01-01T00-00-00Z/frame-01.png']);
    assert.deepEqual(body.result.preview.failures, []);
    assert.ok(body.errors[0].includes('out/derived/missing.mp4'));

    assert.equal(existsSync(files.previewFrame), false);
    assert.equal(existsSync(files.finalVideo), true);
    assert.equal(existsSync(files.runRecord), true);
  });
});

test('编辑器成片区提供「清理中间产物」入口并接线 /api/cleanup', async (t) => {
  await withServer(t, REPO_ROOT, async (server) => {
    const html = await (await fetch(`${server.url}/`)).text();
    assert.match(html, /id="cleanup-start"[^>]*>清理中间产物/);
    assert.match(html, /id="cleanup-status"/);

    const script = await (await fetch(`${server.url}/editor/editor.js`)).text();
    assert.match(script, /\/api\/cleanup/);
    assert.match(script, /cleanupStart/);

    const css = await (await fetch(`${server.url}/editor/editor.css`)).text();
    assert.match(css, /\.cleanup-panel/);
  });
});
