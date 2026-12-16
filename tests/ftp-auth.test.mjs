/**
 * FTP 认证与凭据安全（#62）的 HTTP 接缝测试。
 *
 * 只断言外部可见行为：HTTP 响应 / 任务快照、假 FTP 服务器收到的登录与文件、
 * 工程配置与磁盘文件的内容、进程日志。成片来源用真实 CLI 产生，交付连的是
 * 进程内假 FTP 服务，断网可跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';
import { startFakeFtp } from './helpers/fake-ftp.mjs';
import { makeVideo } from './helpers/video.mjs';

const OUT_BASE = path.join(REPO_ROOT, 'out');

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

/** 用真实 CLI 产生一次成功渲染，作为交付端点的成片来源。 */
async function renderFinalVideo(t) {
  const video = makeVideo({
    key: 'ftp-auth-final', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  mkdirSync(OUT_BASE, { recursive: true });
  const root = path.join(OUT_BASE, `ftp-auth-${process.pid}-${Date.now()}`);
  mkdirSync(path.join(root, 'out'), { recursive: true });
  t.after(() => removeQuietly(t, root));

  const project = readValidProject();
  project.sourceVideo = { path: path.relative(root, video) };
  project.tcx = { path: path.relative(root, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  project.output = { ...project.output, path: './out/final.mp4' };
  const projectFile = path.join(root, 'project.json');
  writeFileSync(projectFile, JSON.stringify(project, null, 2));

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
  return { server, root, projectFile, finalVideo: snapshot.out };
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

/** console.log / error / warn 全部收进内存，断言凭据不进日志。 */
function captureLogs(t) {
  const logs = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.error = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => logs.push(args.map(String).join(' '));
  t.after(() => Object.assign(console, originals));
  return logs;
}

/** 扫描临时工程下的所有文件（含配置与监管记录），返回首个含密码的文件。 */
function fileContaining(root, secret) {
  if (!existsSync(root)) return null;
  const entries = readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const found = fileContaining(target, secret);
      if (found !== null) return found;
    } else if (entry.isFile() && readFileSync(target).includes(Buffer.from(secret))) {
      return target;
    }
  }
  return null;
}

function assertNoCredentialKeys(task) {
  assert.equal(Object.hasOwn(task, 'user'), false, '任务快照不得含 user');
  assert.equal(Object.hasOwn(task, 'password'), false, '任务快照不得含 password');
}

test(
  '匿名与用户名密码都能交付；凭据不入快照 / 配置 / 磁盘 / 日志，认证失败有可读原因且不回显密码',
  async (t) => {
    const logs = captureLogs(t);
    const { server, root, projectFile, finalVideo } = await renderFinalVideo(t);
    const content = readFileSync(finalVideo);
    const projectBefore = readFileSync(projectFile, 'utf8');

    // 匿名：前端开关打开时用户名留空，服务端按匿名登录，不要求密码。
    const anonFtp = await startFakeFtp(t, {
      dirs: ['uploads'], files: { '/uploads/final.mp4': 'OLD' },
    });
    const anonBrowse = await post(server, '/api/transfer/browse', {
      host: anonFtp.host, port: anonFtp.port, user: '', password: '', remoteDir: '/uploads',
    });
    assert.equal(anonBrowse.status, 200, JSON.stringify(anonBrowse.body));
    assert.deepEqual(anonBrowse.body.files, ['final.mp4']);
    const anonStart = await post(server, '/api/transfer', {
      host: anonFtp.host, port: anonFtp.port, user: '', password: '', remoteDir: '/uploads',
    });
    assert.equal(anonStart.status, 202, JSON.stringify(anonStart.body));
    assertNoCredentialKeys(anonStart.body.task);
    const anonTask = await waitTransferTerminal(server);
    assert.equal(anonTask.status, 'success', JSON.stringify(anonTask));
    assertNoCredentialKeys(anonTask);
    assert.ok(anonFtp.commands.some((command) => /^USER anonymous$/i.test(command)));
    assert.equal(anonFtp.uploads.length, 1);
    assert.deepEqual(anonFtp.uploads[0].content, content);

    // 用户名密码：浏览与发送都带上凭据，假 FTP 服务确实收到对应登录。
    const secret = 'auth-secret-never-persist';
    const authFtp = await startFakeFtp(t, {
      dirs: ['uploads'], auth: { user: 'ftpuser', password: secret },
    });
    const authBrowse = await post(server, '/api/transfer/browse', {
      host: authFtp.host, port: authFtp.port, user: 'ftpuser', password: secret,
      remoteDir: '/uploads',
    });
    assert.equal(authBrowse.status, 200, JSON.stringify(authBrowse.body));
    assert.deepEqual(authFtp.logins, [{ user: 'ftpuser', password: secret }]);

    const authStart = await post(server, '/api/transfer', {
      host: authFtp.host, port: authFtp.port, user: 'ftpuser', password: secret,
      remoteDir: '/uploads',
    });
    assert.equal(authStart.status, 202, JSON.stringify(authStart.body));
    assertNoCredentialKeys(authStart.body.task);
    assert.ok(!JSON.stringify(authStart.body).includes(secret));
    const authTask = await waitTransferTerminal(server);
    assert.equal(authTask.status, 'success', JSON.stringify(authTask));
    assertNoCredentialKeys(authTask);
    assert.ok(!JSON.stringify(authTask).includes(secret));
    assert.equal(authFtp.uploads.length, 1);

    // 认证失败：即使服务器把密码原样回显在错误里，终态原因也必须是可读且已遮蔽。
    const wrong = 'wrong-secret-never-leak';
    const badFtp = await startFakeFtp(t, {
      auth: { user: 'ftpuser', password: secret }, echoCredentialsInError: true,
    });
    const failedStart = await post(server, '/api/transfer', {
      host: badFtp.host, port: badFtp.port, user: 'ftpuser', password: wrong,
    });
    assert.equal(failedStart.status, 202, JSON.stringify(failedStart.body));
    assertNoCredentialKeys(failedStart.body.task);
    const failed = await waitTransferTerminal(server);
    assert.equal(failed.status, 'failure', JSON.stringify(failed));
    assert.equal(failed.phase, 'done');
    assert.match(failed.error ?? '', /login|incorrect|登录/i, JSON.stringify(failed));
    assertNoCredentialKeys(failed);
    assert.ok(!JSON.stringify(failed).includes(wrong), JSON.stringify(failed));
    assert.ok(!JSON.stringify(failed).includes(secret), JSON.stringify(failed));
    assert.ok(badFtp.commands.every((command) => !command.includes(wrong)));

    // 凭据只活在服务内存：配置、磁盘、监管记录、日志都搜不到密码；
    // 远程目录选择只用于本次发送，没有写回工程配置。
    assert.equal(fileContaining(root, secret), null);
    assert.equal(fileContaining(root, wrong), null);
    assert.equal(readFileSync(projectFile, 'utf8'), projectBefore);
    assert.ok(!logs.join('\n').includes(secret), logs.join('\n'));
    assert.ok(!logs.join('\n').includes(wrong), logs.join('\n'));
  },
);
