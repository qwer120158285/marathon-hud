/**
 * FTP 交付主链路（#61）的 HTTP 接缝测试。
 *
 * 只断言外部可见行为：HTTP 响应、假 FTP 服务实际收到的文件与命令、服务日志 /
 * 监管记录里有没有凭据。真实 CLI 只用来产生「最近一次成功渲染的成片」，
 * 交付本身连的是进程内假 FTP 服务，断网可跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';
import { startFakeFtp } from './helpers/fake-ftp.mjs';
import { makeVideo } from './helpers/video.mjs';

const OUT_BASE = path.join(REPO_ROOT, 'out');

async function withServer(t, options, run) {
  const handle = await startEditorServer(options);
  t.after(() => handle.close());
  return run(handle);
}

async function post(server, pathname, payload) {
  const response = await fetch(`${server.url}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

async function get(server, pathname) {
  const response = await fetch(`${server.url}${pathname}`);
  return { status: response.status, body: await response.json() };
}

/**
 * 用真实 CLI 出一段 1 s 的成片，让服务端内存里有「最近一次成功渲染任务」。
 * 这是成片来源的前置事实，不是对 FTP 内部状态的注入。
 */
async function renderFinalVideo(t) {
  const video = makeVideo({
    key: 'ftp-transfer-final', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  mkdirSync(OUT_BASE, { recursive: true });
  const root = path.join(OUT_BASE, `ftp-transfer-${process.pid}-${Date.now()}`);
  mkdirSync(path.join(root, 'out'), { recursive: true });
  t.after(() => removeQuietly(t, root));

  const project = readValidProject();
  project.sourceVideo = { path: path.relative(root, video) };
  project.tcx = { path: path.relative(root, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  project.output = { ...project.output, path: './out/final.mp4' };
  writeFileSync(path.join(root, 'project.json'), JSON.stringify(project, null, 2));

  const server = await startEditorServer({ root });
  t.after(() => server.close());
  const started = await post(server, '/api/render', {
    project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));

  const deadline = Date.now() + 90000;
  let snapshot;
  while (Date.now() < deadline) {
    snapshot = (await get(server, '/api/render')).body.task;
    if (snapshot && snapshot.status !== 'running') break;
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
  assert.equal(snapshot?.status, 'success', `渲染未成功：${JSON.stringify(snapshot)}`);
  assert.ok(existsSync(snapshot.out));
  return { server, root, finalVideo: snapshot.out };
}

async function waitTransferTerminal(server, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot;
  while (Date.now() < deadline) {
    snapshot = (await get(server, '/api/transfer')).body.task;
    if (snapshot && snapshot.status !== 'running') return snapshot;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  throw new Error(`交付任务未在 ${timeoutMs} ms 内终态：${JSON.stringify(snapshot)}`);
}

function collectFiles(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...collectFiles(target));
    else result.push(target);
  }
  return result;
}

/** 把 console.error / log / warn 全部收进内存，检查凭据不外泄。 */
function captureLogs(t) {
  const logs = [];
  const originals = {
    log: console.log, error: console.error, warn: console.warn,
  };
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.error = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  t.after(() => Object.assign(console, originals));
  return logs;
}

test('POST /api/transfer/browse 匿名只读浏览远程目录：返回已有目录与文件，不创建目录', async (t) => {
  const ftp = await startFakeFtp(t, {
    dirs: ['uploads', 'archive'],
    files: { '/uploads/final.mp4': 'old', '/readme.txt': 'hello' },
  });
  await withServer(t, { root: REPO_ROOT }, async (server) => {
    const result = await post(server, '/api/transfer/browse', { host: ftp.host, port: ftp.port });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.ok, true);
    assert.equal(result.body.dir, '/');
    assert.deepEqual(result.body.dirs, ['archive', 'uploads']);
    assert.deepEqual(result.body.files, ['readme.txt']);
    assert.equal(ftp.commands.some((command) => /^MKD\b/i.test(command)), false);
    assert.deepEqual(await get(server, '/api/transfer'), { status: 200, body: { ok: true, task: null } });

    const nested = await post(server, '/api/transfer/browse', {
      host: ftp.host, port: ftp.port, remoteDir: 'uploads',
    });
    assert.equal(nested.status, 200, JSON.stringify(nested.body));
    assert.equal(nested.body.dir, '/uploads');
    assert.deepEqual(nested.body.files, ['final.mp4']);
  });
});

test('发送最近一次成功渲染的成片到已有目录：同名覆盖、进度与成功终态，凭据不进日志 / 错误 / 监管记录', async (t) => {
  const logs = captureLogs(t);
  const { server, root, finalVideo } = await renderFinalVideo(t);
  const content = readFileSync(finalVideo);
  const secret = 'ftp-secret-should-never-leak';
  const ftp = await startFakeFtp(t, {
    dirs: ['/uploads'],
    files: { '/uploads/final.mp4': 'OLD-CONTENT' },
    auth: { user: 'ftpuser', password: secret },
  });

  const started = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, user: 'ftpuser', password: secret, remoteDir: '/uploads',
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.task.status, 'running');
  assert.equal(started.body.task.phase, 'uploading');
  assert.equal(started.body.task.total, content.length);
  assert.ok(!JSON.stringify(started.body).includes(secret));

  const task = await waitTransferTerminal(server);
  assert.equal(task.status, 'success', JSON.stringify(task));
  assert.equal(task.phase, 'done');
  assert.equal(task.bytes, content.length);
  assert.equal(typeof task.finishedAt, 'string');
  assert.equal(task.error, undefined);
  assert.ok(!JSON.stringify(task).includes(secret));
  assert.deepEqual(ftp.logins, [{ user: 'ftpuser', password: secret }]);
  assert.equal(ftp.uploads.length, 1);
  assert.equal(ftp.uploads[0].path, '/uploads/final.mp4');
  assert.deepEqual(ftp.uploads[0].content, content);
  assert.equal(ftp.commands.some((command) => /^MKD\b/i.test(command)), false);
  assert.equal(ftp.commands.some((command) => /^DELE\b/i.test(command)), false);

  // 交付不改变渲染终态，也不写任何凭据到监管记录。
  assert.equal((await get(server, '/api/render')).body.task.status, 'success');
  const supervised = collectFiles(path.join(root, 'out', '.render-state'))
    .map((file) => readFileSync(file, 'utf8')).join('\n');
  assert.ok(!supervised.includes(secret));
  assert.ok(!logs.join('\n').includes(secret), logs.join('\n'));
});

test('交付单例独立于渲染槽：并发 409、取消真正中止、失败有可读终态', async (t) => {
  const { server } = await renderFinalVideo(t);
  const ftp = await startFakeFtp(t, { uploadDelayMs: 1200 });

  const started = await post(server, '/api/transfer', { host: ftp.host, port: ftp.port });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const concurrent = await post(server, '/api/transfer', { host: ftp.host, port: ftp.port });
  assert.equal(concurrent.status, 409, JSON.stringify(concurrent.body));
  assert.equal(concurrent.body.ok, false);
  assert.ok(concurrent.body.errors.some((error) => /已有 FTP 交付/.test(error)));
  assert.equal(concurrent.body.task.status, 'running');

  // 交付不占渲染槽：仍可进入渲染的请求校验（422），而不是被单例忙检查挡成 409。
  const renderAttempt = await post(server, '/api/render', {
    project: 'project.json', preset: 'not-a-preset',
  });
  assert.equal(renderAttempt.status, 422, JSON.stringify(renderAttempt.body));

  // #63：取消端点真正中止在途上传，200 + 当前快照，终态 canceled。
  const cancelled = await post(server, '/api/transfer/cancel', {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.task.status, 'running');
  assert.ok(cancelled.body.task.cancelRequestedAt);

  const done = await waitTransferTerminal(server);
  assert.equal(done.status, 'canceled', JSON.stringify(done));
  assert.equal(done.deletedLocal, undefined);
  assert.equal(ftp.uploads.length, 0);

  const badFtp = await startFakeFtp(t, { auth: { user: 'right', password: 'right-pass' } });
  const failedStart = await post(server, '/api/transfer', {
    host: badFtp.host, port: badFtp.port, user: 'wrong', password: 'right-pass',
  });
  assert.equal(failedStart.status, 202, JSON.stringify(failedStart.body));
  const failed = await waitTransferTerminal(server);
  assert.equal(failed.status, 'failure', JSON.stringify(failed));
  assert.equal(failed.phase, 'done');
  assert.equal(typeof failed.error, 'string');
  assert.match(failed.error, /FTP 传送失败/);
  assert.ok(!JSON.stringify(failed).includes('right-pass'), JSON.stringify(failed));
});

test('GET /api/transfer 在无任务时返回 task:null；没有成功成片时 POST 409 并提示先渲染', async (t) => {
  await withServer(t, { root: REPO_ROOT }, async (server) => {
    assert.deepEqual(await get(server, '/api/transfer'), { status: 200, body: { ok: true, task: null } });

    const result = await post(server, '/api/transfer', { host: '127.0.0.1' });
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.ok, false);
    assert.ok(result.body.errors.some((error) => /先渲染/.test(error)), JSON.stringify(result.body.errors));
  });
});
