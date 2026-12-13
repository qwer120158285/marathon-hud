/**
 * 编辑器素材准入端点的外部行为测试（ticket #52）。
 *
 * 接缝：进程内真实 HTTP 服务 + 真实 cli/prepare.mjs 子进程 + 现场合成的 10 bit 素材。
 * 只断言状态码、任务快照形状、派生产物与失败原因，不读服务端内部变量。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { probeVideoDetails } from '../cli/ffprobe.mjs';
import { preparePlan } from '../cli/prepare.mjs';
import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';
import { videoWorkDir } from './helpers/video.mjs';

const OUT_BASE = path.join(REPO_ROOT, 'out');

/** 现场合成一段真 10 bit SDR（或 HDR）素材；按参数缓存，避免重复编码。 */
function make10Bit(seconds, key, { hdr = false } = {}) {
  const file = path.join(videoWorkDir(), `spec48-editor-${key}-${seconds}s.mp4`);
  if (!existsSync(file)) {
    const args = [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x123456:s=1920x1080:r=30',
      '-t', String(seconds),
      '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast',
      '-x265-params', 'log-level=none',
    ];
    if (hdr) args.push('-color_primaries', 'bt2020', '-color_trc', 'smpte2084');
    args.push(file);
    const result = spawnSync('ffmpeg', args, { encoding: 'utf8' });
    assert.equal(result.status, 0, `合成 10 bit 样本失败：${result.stderr}`);
  }
  const probe = probeVideoDetails(file);
  assert.equal(probe.bitDepth, 10, '样本必须是真的 10 bit');
  return { file, probe };
}

/** 工程写在仓库 out/ 之下（默认授权根内），源视频复制进来避免绝对路径越界。 */
function prepareRoot(t, {
  seconds = 1, key, hdr = false, projectName = 'project.json', dir: existingDir = null,
} = {}) {
  mkdirSync(OUT_BASE, { recursive: true });
  const dir = existingDir ?? mkdtempSync(path.join(OUT_BASE, `prepare-task-${process.pid}-`));
  if (existingDir === null) t.after(() => removeQuietly(t, dir));

  const { file, probe } = make10Bit(seconds, key, { hdr });
  const sourceName = projectName === 'project.json' ? 'source.mp4' : `${key}.mp4`;
  const source = path.join(dir, sourceName);
  copyFileSync(file, source);

  const project = readValidProject();
  project.sourceVideo = {
    path: sourceName,
    probed: {
      width: probe.width,
      height: probe.height,
      sar: probe.sar,
      dar: probe.dar,
      rotation: probe.rotation,
      durationSec: probe.durationSec,
    },
  };
  project.tcx = {
    ...project.tcx,
    path: path.relative(dir, path.join(REPO_ROOT, 'activity_662602587.tcx')),
  };
  const projectFile = path.join(dir, projectName);
  writeFileSync(projectFile, JSON.stringify(project, null, 2));
  return { dir, projectFile, project, source, sourceProbe: probe };
}

async function withServer(t, root, run) {
  const handle = await startEditorServer({ root, allowRoots: [root, REPO_ROOT] });
  t.after(() => handle.shutdown({ termWaitMs: 500, killWaitMs: 500 }));
  return run(handle);
}

const request = async (server, pathname, options) => {
  const response = await fetch(`${server.url}${pathname}`, options);
  return { status: response.status, body: await response.json() };
};
const getPrepare = (server, project = 'project.json') => request(
  server, `/api/prepare?project=${encodeURIComponent(project)}`,
);
const postPrepare = (server, body = { project: 'project.json' }) => request(
  server, '/api/prepare', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  },
);
const cancelPrepare = (server) => request(server, '/api/prepare/cancel', { method: 'POST' });
const postPreview = (server, project = 'project.json') => request(server, '/api/preview', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ project, frames: 1 }),
});

async function waitTerminal(server, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await getPrepare(server);
    if (latest.body.task && latest.body.task.status !== 'running') return latest.body.task;
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
  throw new Error(`转码任务未在 ${timeoutMs} ms 内结束：${JSON.stringify(latest)}`);
}

test('GET /api/prepare 给出与 CLI preparePlan 同源的估时与任务槽位', async (t) => {
  const fixture = prepareRoot(t, { seconds: 1, key: 'snapshot' });
  await withServer(t, fixture.dir, async (server) => {
    const { status, body } = await getPrepare(server);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.task, null);

    const expected = preparePlan({
      project: fixture.project,
      projectDir: fixture.dir,
      sourceProbe: fixture.sourceProbe,
      sourceSizeBytes: statSync(fixture.source).size,
    });
    assert.equal(body.snapshot.action, 'transcode', JSON.stringify(body.snapshot));
    assert.deepEqual(body.snapshot.estimate, expected.estimate, '估时必须来自同一份 preparePlan');
    assert.equal(body.snapshot.derivedPath, expected.derivedRelativePath);
    assert.match(body.snapshot.command, /-pix_fmt yuv420p/);
    assert.equal(body.snapshot.prepared.ready, false);
  });
});

test('POST /api/prepare 启动 202；并发第二次 409；转码期间抽帧预览仍可启动', { timeout: 180000 }, async (t) => {
  const fixture = prepareRoot(t, { seconds: 6, key: 'concurrent' });
  await withServer(t, fixture.dir, async (server) => {
    const started = await postPrepare(server);
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const task = started.body.task;
    assert.equal(task.status, 'running');
    assert.equal(task.project, 'project.json');
    assert.ok(Number.isInteger(task.pgid) && task.pgid > 0);
    assert.ok(task.startedAt);
    assert.ok(['preparing', 'rendering', 'finalizing'].includes(task.stage));
    assert.deepEqual(Object.keys(task.progress).sort(), ['frame', 'percent', 'totalFrames']);
    assert.ok(Array.isArray(task.estimate.timeMinutes) && task.estimate.timeMinutes.length === 2);
    assert.match(task.derivedPath, /\.8bit\.mp4$/);

    const second = await postPrepare(server);
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.ok, false);
    assert.ok(second.body.errors.some((error) => /转码|准备/.test(error)));
    const current = await getPrepare(server);
    assert.equal(current.body.task.pgid, task.pgid, '并发启动不能产生第二个任务');

    const preview = await postPreview(server);
    assert.equal(preview.status, 202, `转码期间预览被占用：${JSON.stringify(preview.body)}`);
    assert.equal(preview.body.task.status, 'running');

    // 主动收尾转码，避免测试退出时把 FFmpeg 留给下一个用例（预览由 shutdown 收走）。
    const canceled = await cancelPrepare(server);
    assert.equal(canceled.status, 200);
    assert.ok(['canceled', 'success'].includes((await waitTerminal(server)).status));
  });
});

test('POST /api/prepare/cancel 幂等取消，派生产物目录不留半成品', { timeout: 180000 }, async (t) => {
  const fixture = prepareRoot(t, { seconds: 12, key: 'cancel' });
  await withServer(t, fixture.dir, async (server) => {
    const started = await postPrepare(server);
    assert.equal(started.status, 202, JSON.stringify(started.body));

    const canceled = await cancelPrepare(server);
    assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
    assert.ok(canceled.body.task.cancelRequestedAt);
    const again = await cancelPrepare(server);
    assert.equal(again.status, 200);
    assert.equal(again.body.task.pgid, started.body.task.pgid);

    const task = await waitTerminal(server);
    assert.equal(task.status, 'canceled', JSON.stringify(task));
    assert.ok(task.finishedAt);
    const derivedDir = path.join(fixture.dir, 'out/derived');
    const leftovers = existsSync(derivedDir)
      ? readdirSync(derivedDir).filter((name) => name.includes('partial-') || name.includes('.8bit.'))
      : [];
    assert.deepEqual(leftovers, [], `取消后不能留下半成品：${JSON.stringify(leftovers)}`);
  });
});

test('失败路径给出明确原因：越界工程 400、HDR 素材 422，且都不占用任务槽', async (t) => {
  const fixture = prepareRoot(t, { seconds: 1, key: 'failure-source' });
  prepareRoot(t, {
    seconds: 1, key: 'failure-hdr', hdr: true, projectName: 'hdr.json', dir: fixture.dir,
  });
  await withServer(t, fixture.dir, async (server) => {
    const outside = await postPrepare(server, { project: '../package.json' });
    assert.equal(outside.status, 400, JSON.stringify(outside.body));
    assert.ok(outside.body.errors.some((error) => /项目路径/.test(error)));
    assert.equal((await getPrepare(server)).body.task, null);

    const hdr = await postPrepare(server, { project: 'hdr.json' });
    assert.equal(hdr.status, 422, JSON.stringify(hdr.body));
    assert.ok(hdr.body.errors.some((error) => /暂不支持 HDR 素材/.test(error)));
    assert.equal((await getPrepare(server)).body.task, null);
  });
});

test('换掉源视频后旧派生物被报为过期，界面不能显示为已准备', { timeout: 180000 }, async (t) => {
  const fixture = prepareRoot(t, { seconds: 1, key: 'stale-a' });
  await withServer(t, fixture.dir, async (server) => {
    const started = await postPrepare(server);
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const done = await waitTerminal(server);
    assert.equal(done.status, 'success', JSON.stringify(done));
    const derived = path.join(fixture.dir, done.derivedPath);
    assert.equal(existsSync(derived), true);

    const { file: other } = make10Bit(4, 'stale-b');
    copyFileSync(other, path.join(fixture.dir, 'other.mp4'));
    const changed = JSON.parse(readFileSync(fixture.projectFile, 'utf8'));
    changed.sourceVideo.path = 'other.mp4';
    writeFileSync(fixture.projectFile, JSON.stringify(changed, null, 2));

    const after = await getPrepare(server);
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.equal(after.body.snapshot.prepared.status, 'stale');
    assert.equal(after.body.snapshot.prepared.ready, false);
    assert.match(after.body.snapshot.prepared.reason, /过期|时长/);
    assert.notEqual(after.body.snapshot.prepared.status, 'ready');
  });
});

test('GET /api/prepare 轮询不重复 spawn ffprobe；工程文件一变缓存即失效', async (t) => {
  const fixture = prepareRoot(t, { seconds: 1, key: 'probe-cache' });
  let calls = 0;
  const counting = (filePath) => {
    calls += 1;
    return probeVideoDetails(filePath);
  };
  const handle = await startEditorServer({
    root: fixture.dir, allowRoots: [fixture.dir, REPO_ROOT], probe: counting,
  });
  t.after(() => handle.shutdown({ termWaitMs: 500, killWaitMs: 500 }));

  const first = await getPrepare(handle);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const afterFirst = calls;
  assert.ok(afterFirst > 0, '首次快照必须真的探测一次');

  // 编辑器每秒轮询一次；一小时转码会累积数千次，不能每次都 spawn ffprobe。
  const second = await getPrepare(handle);
  assert.equal(second.status, 200);
  assert.equal(calls, afterFirst, '同一文件第二次轮询不能重复探测');
  assert.deepEqual(second.body.snapshot, first.body.snapshot);

  // 工程文件变化（例如 CLI 刚写入 prepared）→ 派生物新鲜度必须重算。
  const project = JSON.parse(readFileSync(fixture.projectFile, 'utf8'));
  writeFileSync(fixture.projectFile, JSON.stringify(project, null, 4));
  const third = await getPrepare(handle);
  assert.equal(third.status, 200);
  assert.ok(calls > afterFirst, '工程文件变更后必须重新探测');
});
