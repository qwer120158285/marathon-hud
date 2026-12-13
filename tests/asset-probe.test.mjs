/**
 * 素材探测端点的行为测试（进程内 HTTP 服务 + fetch + 真实 ffprobe）。
 *
 * 只断言外部可见的 HTTP 语义与磁盘上的配置：响应形状、授权范围、探测规格、
 * 探测失败不改盘、写回后配置通过 CLI Schema。浏览器面板的点击链路由
 * browser smoke 用例覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { probeVideo } from '../cli/ffprobe.mjs';
import { loadSchema, validateProject } from '../cli/project.mjs';
import { readTcx } from '../data/tcx.mjs';
import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { makeVideo } from './helpers/video.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const VALID_PROJECT = readFileSync(path.join(FIXTURES, 'project.valid.json'), 'utf8');

async function withServer(t, options, run) {
  const handle = await startEditorServer(options);
  t.after(() => handle.close());
  return run(handle);
}

const probeUrl = (server, asset, project = 'project.json') =>
  `${server.url}/api/asset/probe?path=${encodeURIComponent(asset)}&project=${encodeURIComponent(project)}`;

/** 一个授权根（含 project.json）+ 一个默认不授权的目录；两边放同一段真实视频。 */
function probeFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'hud-probe-root-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'hud-probe-out-'));
  t.after(() => {
    removeQuietly(t, root);
    removeQuietly(t, outside);
  });

  const projectFile = path.join(root, 'project.json');
  writeFileSync(projectFile, VALID_PROJECT);

  // 现场造一段真实小视频，再复制到两个位置；规格以 ffprobe 实测为准。
  const source = makeVideo({ key: 'asset-probe-1080x1920', width: 1080, height: 1920, seconds: 1 });
  const insideVideo = path.join(root, 'clips', 'run.mp4');
  mkdirSync(path.dirname(insideVideo));
  copyFileSync(source, insideVideo);

  const outsideVideo = path.join(outside, 'recordings', 'ride.mp4');
  mkdirSync(path.dirname(outsideVideo));
  copyFileSync(source, outsideVideo);

  // 授权根内的符号链接指向授权外文件；内容故意带唯一的标记串用于检视泄漏。
  writeFileSync(path.join(outside, 'secret.mp4'), 'SECRET-OUTSIDE-CONTENT');
  symlinkSync(path.join(outside, 'secret.mp4'), path.join(root, 'escape.mp4'));

  // 扩展名是视频但并非可解析的视频：探测失败用例。
  writeFileSync(path.join(root, 'clips', 'broken.mp4'), 'not a video');

  // 两套期望值：`probed` 只含写回工程的六个记录值，`fullSpec` 是 ffprobe 的完整结果
  // （多出 codecName / pixFmt / bitDepth / frameRate，ADR 0020 之后随响应返回但不落盘）。
  const fullSpec = probeVideo(insideVideo);
  const { width, height, sar, dar, rotation, durationSec } = fullSpec;
  const expectedSpec = { width, height, sar, dar, rotation, durationSec };
  return { root, outside, projectFile, insideVideo, outsideVideo, expectedSpec, fullSpec };
}

test('探测成功：返回精确规格字段，规格来自现有 ffprobe 链，且不改动磁盘配置', async (t) => {
  const { root, projectFile, insideVideo, expectedSpec, fullSpec } = probeFixture(t);
  await withServer(t, { root }, async (server) => {
    const response = await fetch(probeUrl(server, 'clips/run.mp4'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.path, 'clips/run.mp4');
    assert.equal(body.relativePath, 'clips/run.mp4');
    assert.equal(body.kind, 'video');
    assert.deepEqual(Object.keys(body.probed).sort(),
      ['dar', 'durationSec', 'height', 'rotation', 'sar', 'width']);
    assert.deepEqual(body.probed, expectedSpec);
    assert.equal(body.probed.width, 1080);
    assert.equal(body.probed.height, 1920);
    assert.equal(body.probed.rotation, 0);
    assert.ok(body.probed.durationSec > 0);
    // 完整规格单独给界面用：编码、像素格式、色深、帧率都来自同一份 ffprobe 输出。
    assert.deepEqual(body.spec, fullSpec);
    assert.equal(body.spec.bitDepth, 8);
    assert.equal(body.spec.pixFmt, 'yuv420p');
    assert.deepEqual(probeVideo(insideVideo), fullSpec);
    assert.equal(readFileSync(projectFile, 'utf8'), VALID_PROJECT);
  });
});

test('相对路径以项目配置所在目录为基准：授权根在仓库外时 relativePath 含 ..', async (t) => {
  const { root, outside, outsideVideo, expectedSpec } = probeFixture(t);
  await withServer(t, { root, allowRoots: [root, outside] }, async (server) => {
    const response = await fetch(probeUrl(server, 'recordings/ride.mp4'));
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.kind, 'video');
    assert.equal(body.relativePath, path.relative(root, outsideVideo).split(path.sep).join('/'));
    assert.match(body.relativePath, /^\.\./);
    assert.deepEqual(body.probed, expectedSpec);
  });
});

test('越权路径：.. 逃逸到未授权目录与绝对路径都返回 403 与具体原因', async (t) => {
  const { root, outside, projectFile } = probeFixture(t);
  const escapes = [
    '..',
    path.relative(root, path.join(outside, 'recordings', 'ride.mp4')),
    '/etc/passwd',
  ];
  await withServer(t, { root }, async (server) => {
    for (const value of escapes) {
      const response = await fetch(probeUrl(server, value));
      const body = await response.json();
      assert.equal(response.status, 403, value);
      assert.equal(body.ok, false, value);
      assert.ok(Array.isArray(body.errors) && body.errors.length > 0, value);
      assert.match(body.errors.join('\n'), /越界|授权/, value);
      assert.doesNotMatch(JSON.stringify(body), /SECRET-OUTSIDE-CONTENT/);
    }
    assert.equal(readFileSync(projectFile, 'utf8'), VALID_PROJECT);
  });
});

test('符号链接逃逸到授权外：403 且不泄漏目标内容', async (t) => {
  const { root, projectFile } = probeFixture(t);
  await withServer(t, { root }, async (server) => {
    const response = await fetch(probeUrl(server, 'escape.mp4'));
    const body = await response.json();

    assert.equal(response.status, 403);
    assert.equal(body.ok, false);
    assert.match(body.errors.join('\n'), /真实路径|越界/);
    assert.doesNotMatch(JSON.stringify(body), /SECRET-OUTSIDE-CONTENT/);
    assert.equal(readFileSync(projectFile, 'utf8'), VALID_PROJECT);
  });
});

test('探测失败（视频损坏 / 文件不存在）返回错误列表，磁盘配置不变', async (t) => {
  const { root, projectFile } = probeFixture(t);
  await withServer(t, { root }, async (server) => {
    for (const value of ['clips/broken.mp4', 'clips/missing.mp4']) {
      const response = await fetch(probeUrl(server, value));
      const body = await response.json();
      assert.equal(response.status, 422, value);
      assert.equal(body.ok, false, value);
      assert.ok(Array.isArray(body.errors) && body.errors.length > 0, value);
    }
    assert.equal(readFileSync(projectFile, 'utf8'), VALID_PROJECT);
  });
});

test('写回后的项目经现有 PUT 落盘，能通过 CLI Schema 校验且探测字段一致', async (t) => {
  const { root, projectFile, expectedSpec } = probeFixture(t);
  await withServer(t, { root }, async (server) => {
    const probe = await (await fetch(probeUrl(server, 'clips/run.mp4'))).json();
    const project = JSON.parse(readFileSync(projectFile, 'utf8'));
    project.sourceVideo.path = probe.relativePath;
    project.sourceVideo.probed = probe.probed;

    const put = await fetch(`${server.url}/api/project?path=project.json`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(project),
    });
    assert.equal(put.status, 200);
    assert.equal((await put.json()).ok, true);

    const onDisk = JSON.parse(readFileSync(projectFile, 'utf8'));
    assert.deepEqual(validateProject(onDisk, loadSchema()), []);
    assert.equal(onDisk.sourceVideo.path, probe.relativePath);
    assert.deepEqual(onDisk.sourceVideo.probed, expectedSpec);
  });
});

// ---------------------------------------------------------------------------
// 浏览器冒烟：点击视频条目 → 展示规格 → 写回磁盘 → 保存被拒时回滚
// 复用 tests/helpers/editor-page.mjs 的共享浏览器接缝（与 editor-browser 同一个 seam）。
// ---------------------------------------------------------------------------


test(
  '浏览器：点击视频条目显示规格并写回磁盘；保存被拒时源视频路径回滚',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    const dir = path.join(REPO_ROOT, 'out', `editor-probe-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    t.after(() => removeQuietly(t, dir));

    const clip = path.join(dir, 'clip.mp4');
    copyFileSync(makeVideo({ key: 'asset-probe-1080x1920', width: 1080, height: 1920, seconds: 1 }), clip);
    // 写回工程的 probed 只含画幅 + 时长这六个记录值；完整规格（编码 / 色深 / 帧率）
    // 只用于界面展示，不进 project.json（ADR 0020）。
    const fullSpec = probeVideo(clip);
    const { width, height, sar, dar, rotation, durationSec } = fullSpec;
    const expectedSpec = { width, height, sar, dar, rotation, durationSec };

    const projectFile = path.join(dir, 'probe-project.json');
    const project = JSON.parse(VALID_PROJECT);
    project.sourceVideo = { path: './original.mp4' };
    writeFileSync(projectFile, JSON.stringify(project, null, 2));
    const relativeProject = path.relative(REPO_ROOT, projectFile).split(path.sep).join('/');
    const relativeDir = path.relative(REPO_ROOT, dir).split(path.sep).join('/');

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      // 载入临时项目，素材面板应显示当前源视频路径。
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('project-path').value = ${JSON.stringify(relativeProject)};
        document.getElementById('load').click();
        return true;
      })()`);
      await waitFor(cdp, sessionId, 'document.getElementById("asset-source-video").textContent',
        (value) => /original\.mp4/.test(value ?? ''), '素材面板显示当前源视频');

      // 浏览临时目录，点选视频条目。
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('asset-dir-input').value = ${JSON.stringify(relativeDir)};
        document.getElementById('asset-go').click();
        return true;
      })()`);
      await waitFor(cdp, sessionId,
        '!!document.querySelector(\'#asset-entries li[data-name="clip.mp4"] button[data-action="probe-video"]\')',
        (value) => value === true, '视频条目出现探测按钮');

      await evaluate(cdp, sessionId,
        'document.querySelector(\'#asset-entries li[data-name="clip.mp4"] button[data-action="probe-video"]\').click()');

      const success = await waitFor(cdp, sessionId, `(() => ({
        spec: document.getElementById('asset-probe-spec').textContent,
        source: document.getElementById('asset-source-video').textContent,
        summary: document.getElementById('validation-summary').textContent,
        consoleErrors: document.body.dataset.consoleErrors,
      }))()`,
      (value) => /1080×1920/.test(value?.spec ?? '') && /clip\.mp4/.test(value?.source ?? ''),
      '探测规格与写回后的源视频路径');
      assert.match(success.spec, /SAR 1:1/);
      assert.match(success.spec, /DAR 9:16/);
      assert.match(success.spec, /旋转 0°/);
      // 编码 / 色深 / 帧率在选素材这一步就展示出来（ADR 0020）。
      assert.match(success.spec, /h264 yuv420p/);
      assert.match(success.spec, /8 bit/);
      assert.match(success.spec, /30 fps/);
      assert.match(success.summary, /已保存/);
      assert.equal(success.consoleErrors, '0');

      const saved = JSON.parse(readFileSync(projectFile, 'utf8'));
      assert.deepEqual(validateProject(saved, loadSchema()), []);
      assert.equal(saved.sourceVideo.path, 'clip.mp4');
      assert.deepEqual(saved.sourceVideo.probed, expectedSpec);

      // 载入布局越界项目：写回会被联合校验拒绝，界面回滚到上次成功保存的配置。
      const overflow = path.join(REPO_ROOT, 'tests/fixtures/project.landscape-overflow.json');
      const overflowBefore = readFileSync(overflow, 'utf8');
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('project-path').value = 'tests/fixtures/project.landscape-overflow.json';
        document.getElementById('load').click();
        document.getElementById('asset-go').click();
        return true;
      })()`);
      await waitFor(cdp, sessionId, 'document.getElementById("asset-source-video").textContent',
        (value) => /assets\/run\.mp4/.test(value ?? ''), '越界项目载入后源视频行刷新');
      await waitFor(cdp, sessionId,
        '!!document.querySelector(\'#asset-entries li[data-name="clip.mp4"] button[data-action="probe-video"]\')',
        (value) => value === true, '越界项目下视频条目出现探测按钮');

      await evaluate(cdp, sessionId,
        'document.querySelector(\'#asset-entries li[data-name="clip.mp4"] button[data-action="probe-video"]\').click()');
      const rejected = await waitFor(cdp, sessionId, `(() => ({
        source: document.getElementById('asset-source-video').textContent,
        summary: document.getElementById('validation-summary').textContent,
        errors: [...document.querySelectorAll('#errors li')].map((li) => li.textContent),
        consoleErrors: document.body.dataset.consoleErrors,
      }))()`,
      (value) => /保存已拒绝/.test(value?.summary ?? ''), '保存被拒提示');
      assert.match(rejected.source, /assets\/run\.mp4/);
      assert.match(rejected.errors.join('\n'), /bilibili-landscape/);
      assert.equal(rejected.consoleErrors, '0');
      assert.equal(readFileSync(overflow, 'utf8'), overflowBefore);
    });
  },
);

// ---------------------------------------------------------------------------
// 浏览器冒烟：点击运动记录文件（TCX）条目 → 展示统计 → 写回磁盘 → 保存被拒时回滚
// ---------------------------------------------------------------------------

test(
  '浏览器：点击 TCX 条目显示统计并写回磁盘；保存被拒时 TCX 路径回滚',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    const dir = path.join(REPO_ROOT, 'out', `editor-probe-tcx-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    t.after(() => removeQuietly(t, dir));

    const tcx = path.join(dir, 'run.tcx');
    copyFileSync(path.join(REPO_ROOT, 'activity_662602587.tcx'), tcx);
    const expectedActivity = readTcx(tcx);

    const projectFile = path.join(dir, 'tcx-project.json');
    const project = JSON.parse(VALID_PROJECT);
    project.tcx = { path: './original.tcx', distanceMeters: 1, trackpoints: 1, laps: 1 };
    writeFileSync(projectFile, JSON.stringify(project, null, 2));
    const relativeProject = path.relative(REPO_ROOT, projectFile).split(path.sep).join('/');
    const relativeDir = path.relative(REPO_ROOT, dir).split(path.sep).join('/');

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      // 载入临时项目，素材面板应显示当前 TCX 路径。
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('project-path').value = ${JSON.stringify(relativeProject)};
        document.getElementById('load').click();
        return true;
      })()`);
      await waitFor(cdp, sessionId, 'document.getElementById("asset-source-tcx").textContent',
        (value) => /original\.tcx/.test(value ?? ''), '素材面板显示当前 TCX');

      // 浏览临时目录，点选 TCX 条目。
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('asset-dir-input').value = ${JSON.stringify(relativeDir)};
        document.getElementById('asset-go').click();
        return true;
      })()`);
      await waitFor(cdp, sessionId,
        '!!document.querySelector(\'#asset-entries li[data-name="run.tcx"] button[data-action="probe-tcx"]\')',
        (value) => value === true, 'TCX 条目出现探测按钮');

      await evaluate(cdp, sessionId,
        'document.querySelector(\'#asset-entries li[data-name="run.tcx"] button[data-action="probe-tcx"]\').click()');

      const success = await waitFor(cdp, sessionId, `(() => ({
        spec: document.getElementById('asset-probe-tcx-spec').textContent,
        tcx: document.getElementById('asset-source-tcx').textContent,
        summary: document.getElementById('validation-summary').textContent,
        consoleErrors: document.body.dataset.consoleErrors,
      }))()`,
      (value) => /4828/.test(value?.spec ?? '') && /run\.tcx/.test(value?.tcx ?? ''),
      'TCX 统计与写回后的路径');
      assert.match(success.spec, /距离/);
      assert.match(success.spec, /采样点/);
      assert.match(success.spec, /Lap/);
      assert.match(success.spec, /19/);
      assert.match(success.summary, /已保存/);
      assert.equal(success.consoleErrors, '0');

      const saved = JSON.parse(readFileSync(projectFile, 'utf8'));
      assert.deepEqual(validateProject(saved, loadSchema()), []);
      assert.equal(saved.tcx.path, 'run.tcx');
      assert.equal(saved.tcx.distanceMeters, expectedActivity.totalDistanceM);
      assert.equal(saved.tcx.trackpoints, expectedActivity.trackpointCount);
      assert.equal(saved.tcx.laps, expectedActivity.laps.length);

      // 载入布局越界项目：写回会被联合校验拒绝，界面回滚到上次成功保存的配置。
      const overflow = path.join(REPO_ROOT, 'tests/fixtures/project.landscape-overflow.json');
      const overflowBefore = readFileSync(overflow, 'utf8');
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('project-path').value = 'tests/fixtures/project.landscape-overflow.json';
        document.getElementById('load').click();
        document.getElementById('asset-go').click();
        return true;
      })()`);
      await waitFor(cdp, sessionId, 'document.getElementById("asset-source-tcx").textContent',
        (value) => /activity_662602587\.tcx/.test(value ?? ''), '越界项目载入后 TCX 行刷新');
      await waitFor(cdp, sessionId,
        '!!document.querySelector(\'#asset-entries li[data-name="run.tcx"] button[data-action="probe-tcx"]\')',
        (value) => value === true, '越界项目下 TCX 条目出现探测按钮');

      await evaluate(cdp, sessionId,
        'document.querySelector(\'#asset-entries li[data-name="run.tcx"] button[data-action="probe-tcx"]\').click()');
      const rejected = await waitFor(cdp, sessionId, `(() => ({
        tcx: document.getElementById('asset-source-tcx').textContent,
        summary: document.getElementById('validation-summary').textContent,
        errors: [...document.querySelectorAll('#errors li')].map((li) => li.textContent),
        consoleErrors: document.body.dataset.consoleErrors,
      }))()`,
      (value) => /保存已拒绝/.test(value?.summary ?? ''), 'TCX 保存被拒提示');
      assert.match(rejected.tcx, /activity_662602587\.tcx/);
      assert.match(rejected.errors.join('\n'), /bilibili-landscape/);
      assert.equal(rejected.consoleErrors, '0');
      assert.equal(readFileSync(overflow, 'utf8'), overflowBefore);
    });
  },
);
