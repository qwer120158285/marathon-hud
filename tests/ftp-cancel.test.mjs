/**
 * 取消进行中的 FTP 交付（#63）：HTTP 接缝 + 本地假 FTP 服务。
 *
 * 只断言外部可见行为：HTTP 快照、假服务上的半成品 / DELE 命令、本地成片字节、
 * 以及终态语义。取消一律不删本地成片，.autodelete 是下游 #64 的事。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';
import { startFakeFtp } from './helpers/fake-ftp.mjs';
import { makeVideo } from './helpers/video.mjs';

const OUT_BASE = path.join(REPO_ROOT, 'out');

async function post(server, pathname, payload = {}) {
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

async function waitFor(probe, timeoutMs = 10000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
  }
  return false;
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

/** 用真实 CLI 出一段短成片，给服务端一个「最近一次成功渲染」的事实。 */
async function renderFinalVideo(t, key) {
  const video = makeVideo({
    key, width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  mkdirSync(OUT_BASE, { recursive: true });
  const root = path.join(OUT_BASE, `ftp-cancel-${process.pid}-${Date.now()}-${key}`);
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
  const snapshot = await waitTransferTerminalForRender(server);
  assert.equal(snapshot.status, 'success', JSON.stringify(snapshot));
  assert.ok(existsSync(snapshot.out));
  return { server, root, finalVideo: snapshot.out };
}

async function waitTransferTerminalForRender(server, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let task;
  while (Date.now() < deadline) {
    task = (await get(server, '/api/render')).body.task;
    if (task && task.status !== 'running') return task;
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
  throw new Error(`渲染未在 ${timeoutMs} ms 内终态：${JSON.stringify(task)}`);
}

const deleCount = (ftp) => ftp.commands.filter((command) => /^DELE\b/i.test(command)).length;

test('传送中取消：中止上传、删掉假服务半成品、保留本地成片，终态 canceled 且重复取消幂等', async (t) => {
  const { server, finalVideo } = await renderFinalVideo(t, 'mid-transfer');
  const original = readFileSync(finalVideo);
  const ftp = await startFakeFtp(t, {
    dirs: ['/uploads'], uploadDelayMs: 1500,
  });

  const started = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads',
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));

  // 假服务已经进入 STOR 但还没回 226：半成品存在、上传未完成。
  assert.equal(await waitFor(() => ftp.commands.some((command) => /^STOR\b/i.test(command))), true);
  assert.equal(ftp.files.has('/uploads/final.mp4'), true, '假服务上应有未完成传输留下的半成品');
  assert.equal(ftp.uploads.length, 0, '取消前不应有完成的上传');

  const cancel = await post(server, '/api/transfer/cancel');
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal(cancel.body.ok, true);
  assert.equal(cancel.body.task.status, 'running', '取消是异步的，响应仍是当前快照');
  assert.ok(cancel.body.task.cancelRequestedAt, '应立即在快照上留下取消请求标记');
  assert.equal(cancel.body.task.canceledAt, undefined);

  const terminal = await waitTransferTerminal(server);
  assert.equal(terminal.status, 'canceled', JSON.stringify(terminal));
  assert.equal(terminal.phase, 'done');
  assert.ok(terminal.canceledAt);
  assert.ok(terminal.finishedAt);
  assert.equal(terminal.error, undefined);
  assert.equal(terminal.deletedLocal, undefined, '取消绝不触发自动删除');

  assert.equal(ftp.files.has('/uploads/final.mp4'), false, '半成品应被删除');
  assert.equal(ftp.uploads.length, 0, '取消的传输不得记为成功上传');
  assert.ok(deleCount(ftp) >= 1, '应向假服务发出 DELE');
  assert.deepEqual(readFileSync(finalVideo), original, '本地成片必须逐字节保留');

  // 重复取消：200 + 同一份终态快照，不再发任何 DELE。
  const before = deleCount(ftp);
  for (let index = 0; index < 2; index += 1) {
    const again = await post(server, '/api/transfer/cancel');
    assert.equal(again.status, 200);
    assert.equal(again.body.task.status, 'canceled');
    assert.equal(again.body.task.canceledAt, terminal.canceledAt);
  }
  assert.equal(deleCount(ftp), before, '重复取消不得重复投递删除动作');

  // 取消完成后槽位释放，可再次交付。
  const restart = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads',
  });
  assert.equal(restart.status, 202, JSON.stringify(restart.body));
  await post(server, '/api/transfer/cancel');
  await waitTransferTerminal(server);
});

test('取消的边界：无任务、已成功后取消都只回 200 + 当前快照，不删任何东西', async (t) => {
  await startEditorServer({ root: REPO_ROOT }).then(async (server) => {
    t.after(() => server.close());
    const none = await post(server, '/api/transfer/cancel');
    assert.equal(none.status, 200);
    assert.deepEqual(none.body, { ok: true, task: null });
  });

  const { server, finalVideo } = await renderFinalVideo(t, 'after-success');
  const original = readFileSync(finalVideo);
  const ftp = await startFakeFtp(t, { dirs: ['/uploads'] });
  const started = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads',
  });
  assert.equal(started.status, 202);
  const done = await waitTransferTerminal(server);
  assert.equal(done.status, 'success');

  const cancel = await post(server, '/api/transfer/cancel');
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.task.status, 'success');
  assert.equal(cancel.body.task.canceledAt, undefined);
  assert.equal(deleCount(ftp), 0);
  assert.equal(ftp.uploads.length, 1);
  assert.deepEqual(readFileSync(finalVideo), original);
});

test('取消失败：半成品删不掉时进 failure 且错误明确，不谎报 canceled，本地成片仍保留', async (t) => {
  const { server, finalVideo } = await renderFinalVideo(t, 'cleanup-failure');
  const original = readFileSync(finalVideo);
  const ftp = await startFakeFtp(t, {
    dirs: ['/uploads'],
    uploadDelayMs: 1200,
    deleteFailsFor: ['/uploads/final.mp4'],
  });

  const started = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads',
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(await waitFor(() => ftp.commands.some((command) => /^STOR\b/i.test(command))), true);
  assert.equal(ftp.files.has('/uploads/final.mp4'), true);

  const cancel = await post(server, '/api/transfer/cancel');
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));

  const terminal = await waitTransferTerminal(server);
  assert.equal(terminal.status, 'failure', JSON.stringify(terminal));
  assert.equal(terminal.phase, 'done');
  assert.match(terminal.error, /取消失败/);
  assert.match(terminal.error, /半成品/);
  assert.equal(terminal.canceledAt, undefined, '清理失败不得给出已取消终态');
  assert.equal(terminal.deletedLocal, undefined);
  assert.equal(ftp.files.has('/uploads/final.mp4'), true, '删不掉的半成品应留在假服务上可诊断');
  assert.equal(ftp.uploads.length, 0);
  assert.deepEqual(readFileSync(finalVideo), original, '取消失败也不得动本地成片');
});
