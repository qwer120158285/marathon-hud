/**
 * 运动记录文件（TCX）探测端点的行为测试（进程内 HTTP 服务 + fetch + 真实 TCX 解析）。
 *
 * 只断言外部可见的 HTTP 语义与磁盘上的配置：响应形状、统计值、授权范围、
 * 探测失败不改盘、写回后配置通过 CLI Schema。浏览器点击链路另有冒烟用例。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadSchema, validateProject } from '../cli/project.mjs';
import { readTcx } from '../data/tcx.mjs';
import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VALID_PROJECT = readFileSync(path.join(FIXTURES, 'project.valid.json'), 'utf8');
const SAMPLE_TCX = path.join(REPO_ROOT, 'activity_662602587.tcx');
const EXPECTED = readTcx(SAMPLE_TCX);

async function withServer(t, options, run) {
  const handle = await startEditorServer(options);
  t.after(() => handle.close());
  return run(handle);
}

const probeUrl = (server, asset, project = 'project.json') =>
  `${server.url}/api/asset/probe?path=${encodeURIComponent(asset)}&project=${encodeURIComponent(project)}`;

/** 一个授权根（含 project.json）+ 一个默认不授权的目录；两边放同一条真实活动。 */
function tcxFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'hud-probe-tcx-root-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'hud-probe-tcx-out-'));
  t.after(() => {
    removeQuietly(t, root);
    removeQuietly(t, outside);
  });

  const projectFile = path.join(root, 'project.json');
  writeFileSync(projectFile, VALID_PROJECT);

  const insideTcx = path.join(root, 'data', 'run.tcx');
  mkdirSync(path.dirname(insideTcx));
  copyFileSync(SAMPLE_TCX, insideTcx);

  const outsideTcx = path.join(outside, 'records', 'ride.tcx');
  mkdirSync(path.dirname(outsideTcx));
  copyFileSync(SAMPLE_TCX, outsideTcx);

  // 授权根内的符号链接指向授权外文件；内容带唯一标记用于检视泄漏。
  writeFileSync(path.join(outside, 'secret.tcx'), 'SECRET-OUTSIDE-CONTENT');
  symlinkSync(path.join(outside, 'secret.tcx'), path.join(root, 'escape.tcx'));

  // 后缀是 .tcx 但内容不是 TCX：探测失败用例。
  writeFileSync(path.join(root, 'data', 'broken.tcx'), 'not a tcx');

  return { root, outside, projectFile, insideTcx, outsideTcx };
}

test('TCX 探测成功：kind=tcx、统计值来自现有解析链、磁盘配置不变', async (t) => {
  const { root, projectFile } = tcxFixture(t);
  await withServer(t, { root }, async (server) => {
    const response = await fetch(probeUrl(server, 'data/run.tcx'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.path, 'data/run.tcx');
    assert.equal(body.relativePath, 'data/run.tcx');
    assert.equal(body.kind, 'tcx');
    assert.deepEqual(Object.keys(body.probed).sort(), ['distanceMeters', 'laps', 'trackpoints']);
    assert.equal(body.probed.distanceMeters, EXPECTED.totalDistanceM);
    assert.equal(body.probed.trackpoints, EXPECTED.trackpointCount);
    assert.equal(body.probed.laps, EXPECTED.laps.length);
    // 独立锚点：真实样本是 4828 条原始采样、19 个 Lap、约 18.3 km。
    assert.equal(body.probed.trackpoints, 4828);
    assert.equal(body.probed.laps, 19);
    assert.ok(body.probed.distanceMeters > 18200 && body.probed.distanceMeters < 18300);
    assert.equal(readFileSync(projectFile, 'utf8'), VALID_PROJECT);
  });
});

test('TCX relativePath 以项目配置所在目录为基准：授权根在仓库外时含 ..', async (t) => {
  const { root, outside, outsideTcx } = tcxFixture(t);
  await withServer(t, { root, allowRoots: [root, outside] }, async (server) => {
    const response = await fetch(probeUrl(server, 'records/ride.tcx'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.kind, 'tcx');
    assert.equal(body.relativePath, path.relative(root, outsideTcx).split(path.sep).join('/'));
    assert.match(body.relativePath, /^\.\./);
    assert.equal(body.probed.trackpoints, EXPECTED.trackpointCount);
  });
});

test('TCX 越权路径：.. 逃逸、绝对路径与符号链接逃逸都返回 403', async (t) => {
  const { root, outside, projectFile } = tcxFixture(t);
  const escapes = [
    '..',
    path.relative(root, path.join(outside, 'records', 'ride.tcx')),
    '/etc/passwd',
    'escape.tcx',
  ];
  await withServer(t, { root }, async (server) => {
    for (const value of escapes) {
      const response = await fetch(probeUrl(server, value));
      const body = await response.json();
      assert.equal(response.status, 403, value);
      assert.equal(body.ok, false, value);
      assert.ok(Array.isArray(body.errors) && body.errors.length > 0, value);
      assert.match(body.errors.join('\n'), /越界|授权|真实路径/, value);
      assert.doesNotMatch(JSON.stringify(body), /SECRET-OUTSIDE-CONTENT/);
    }
    assert.equal(readFileSync(projectFile, 'utf8'), VALID_PROJECT);
  });
});

test('TCX 探测失败（内容损坏 / 文件不存在）返回错误列表，磁盘配置不变', async (t) => {
  const { root, projectFile } = tcxFixture(t);
  await withServer(t, { root }, async (server) => {
    for (const value of ['data/broken.tcx', 'data/missing.tcx']) {
      const response = await fetch(probeUrl(server, value));
      const body = await response.json();
      assert.equal(response.status, 422, value);
      assert.equal(body.ok, false, value);
      assert.ok(Array.isArray(body.errors) && body.errors.length > 0, value);
      assert.match(body.errors.join('\n'), /TCX|探测失败|数据源/, value);
    }
    assert.equal(readFileSync(projectFile, 'utf8'), VALID_PROJECT);
  });
});

test('TCX 写回后经现有 PUT 落盘，通过 CLI Schema 且统计字段一致', async (t) => {
  const { root, projectFile } = tcxFixture(t);
  await withServer(t, { root }, async (server) => {
    const probe = await (await fetch(probeUrl(server, 'data/run.tcx'))).json();
    const project = JSON.parse(readFileSync(projectFile, 'utf8'));
    project.tcx = {
      path: probe.relativePath,
      distanceMeters: probe.probed.distanceMeters,
      trackpoints: probe.probed.trackpoints,
      laps: probe.probed.laps,
    };

    const put = await fetch(`${server.url}/api/project?path=project.json`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(project),
    });
    assert.equal(put.status, 200);
    assert.equal((await put.json()).ok, true);

    const onDisk = JSON.parse(readFileSync(projectFile, 'utf8'));
    assert.deepEqual(validateProject(onDisk, loadSchema()), []);
    assert.equal(onDisk.tcx.path, probe.relativePath);
    assert.deepEqual(onDisk.tcx, project.tcx);
  });
});
