/**
 * 传送完自动删除本地成片（#64）的 HTTP 接缝测试。
 *
 * 只断言外部可见行为：HTTP 任务快照、假 FTP 服务收到的文件、磁盘上哪些文件被删 /
 * 保留、终态错误文案。成片由真实 CLI 产生，交付连进程内假 FTP 服务，断网可跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

async function waitFor(probe, timeoutMs = 10000, intervalMs = 25) {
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
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  throw new Error(`交付任务未在 ${timeoutMs} ms 内终态：${JSON.stringify(snapshot)}`);
}

/** 用真实 CLI 出一段短成片，同时放几份不该被自动删除碰到的旁证文件。 */
async function renderFinalVideo(t, key) {
  const video = makeVideo({
    key, width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  mkdirSync(OUT_BASE, { recursive: true });
  const root = path.join(OUT_BASE, `ftp-autodelete-${process.pid}-${Date.now()}-${key}`);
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

  // 其他成片、抽帧预览、派生素材都只是旁证：自动删除只能碰刚交付的那一份。
  const bystanders = [
    path.join(root, 'out', 'other-final.mp4'),
    path.join(root, 'out', 'preview', 'frame-000001.png'),
    path.join(root, 'out', 'derived', 'clip.8bit.mp4'),
  ];
  for (const file of bystanders) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `bystander:${path.basename(file)}`);
  }
  return { server, root, finalVideo: snapshot.out, bystanders };
}

const assertBystandersKept = (bystanders) => {
  for (const file of bystanders) {
    assert.equal(existsSync(file), true, `不该删除：${file}`);
    assert.equal(readFileSync(file, 'utf8'), `bystander:${path.basename(file)}`);
  }
};

test('autoDelete 只接受布尔值；非法值 422 拒绝，绝不按开启处理', async (t) => {
  const server = await startEditorServer({ root: REPO_ROOT });
  t.after(() => server.close());
  const result = await post(server, '/api/transfer', {
    host: '127.0.0.1', autoDelete: 'false',
  });
  assert.equal(result.status, 422, JSON.stringify(result.body));
  assert.equal(result.body.ok, false);
  assert.ok(result.body.errors.some((error) => /autoDelete/.test(error)), JSON.stringify(result.body.errors));
});

test('勾选自动删除：上传成功后只删刚交付的成片，其他成片与中间产物不动', async (t) => {
  const { server, finalVideo, bystanders } = await renderFinalVideo(t, 'delete-success');
  const original = readFileSync(finalVideo);
  const ftp = await startFakeFtp(t, { dirs: ['/uploads'] });

  const started = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads', autoDelete: true,
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.task.phase, 'uploading');
  assert.equal(started.body.task.deletedLocal, undefined);

  const task = await waitTransferTerminal(server);
  assert.equal(task.status, 'success', JSON.stringify(task));
  assert.equal(task.phase, 'done');
  assert.equal(task.bytes, original.length);
  assert.equal(task.error, undefined);
  assert.equal(task.deletedLocal, true, '勾选后上传成功应报告已删除');
  assert.equal(typeof task.finishedAt, 'string');
  assert.equal(existsSync(finalVideo), false, '刚交付的本地成片应被删除');
  assert.equal(ftp.uploads.length, 1);
  assert.deepEqual(ftp.uploads[0].content, original, '删除前应先完整上传');
  assertBystandersKept(bystanders);
});

test('上传成功但本地删除失败：交付仍成功，删除单独报失败并给出路径，不回滚上传', async (t) => {
  const { server, finalVideo, bystanders } = await renderFinalVideo(t, 'delete-failure');
  const original = readFileSync(finalVideo);
  const outDir = path.dirname(finalVideo);
  const ftp = await startFakeFtp(t, { dirs: ['/uploads'] });

  // 让包含成片的目录不可写：上传照常可读，只有删除本地成片会失败。
  chmodSync(outDir, 0o500);
  let task;
  try {
    const started = await post(server, '/api/transfer', {
      host: ftp.host, port: ftp.port, remoteDir: '/uploads', autoDelete: true,
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    task = await waitTransferTerminal(server);
  } finally {
    chmodSync(outDir, 0o700);
  }

  // 交付结果仍是成功，不回滚已上传到服务器的成片。
  assert.equal(task.status, 'success', JSON.stringify(task));
  assert.equal(task.phase, 'done');
  assert.equal(task.bytes, original.length);
  assert.equal(typeof task.finishedAt, 'string');
  assert.equal(ftp.uploads.length, 1);
  assert.deepEqual(ftp.uploads[0].content, original);
  assert.equal(ftp.commands.some((command) => /^DELE\b/i.test(command)), false);

  // 删除失败单独上报：明确的错误文案 + 路径 + deletedLocal:false。
  assert.equal(task.deletedLocal, false, '删除失败不得谎报已删除');
  assert.equal(typeof task.error, 'string');
  assert.match(task.error, /自动删除失败/);
  assert.match(task.error, /权限|EACCES|permission/i);
  assert.ok(task.error.includes(finalVideo), `错误里应带成片路径：${task.error}`);
  assert.equal(existsSync(finalVideo), true, '删不掉的成片必须留在本地可人工处理');
  assert.deepEqual(readFileSync(finalVideo), original);
  assert.equal((await get(server, '/api/render')).body.task.status, 'success');
  assertBystandersKept(bystanders);
});

test('上传中取消：即使勾选自动删除也绝不删本地成片，重复取消幂等', async (t) => {
  const { server, finalVideo, bystanders } = await renderFinalVideo(t, 'cancel-uploading');
  const original = readFileSync(finalVideo);
  const ftp = await startFakeFtp(t, { dirs: ['/uploads'], uploadDelayMs: 1500 });

  const started = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads', autoDelete: true,
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(await waitFor(() => ftp.commands.some((command) => /^STOR\b/i.test(command))), true);
  assert.equal(ftp.files.has('/uploads/final.mp4'), true);

  const cancel = await post(server, '/api/transfer/cancel');
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal(cancel.body.task.status, 'running');
  assert.ok(cancel.body.task.cancelRequestedAt);

  const task = await waitTransferTerminal(server);
  assert.equal(task.status, 'canceled', JSON.stringify(task));
  assert.equal(task.phase, 'done');
  assert.equal(task.deletedLocal, undefined, '取消绝不触发自动删除');
  assert.equal(task.error, undefined);
  assert.ok(task.canceledAt);
  assert.equal(ftp.uploads.length, 0);
  assert.equal(ftp.files.has('/uploads/final.mp4'), false, '服务器端半成品仍应清理');
  assert.deepEqual(readFileSync(finalVideo), original, '本地成片必须逐字节保留');

  const again = await post(server, '/api/transfer/cancel');
  assert.equal(again.status, 200);
  assert.equal(again.body.task.canceledAt, task.canceledAt);
  assertBystandersKept(bystanders);
});

test('删除阶段取消：先看到 deleting 阶段再取消，本地成片仍保留', async (t) => {
  const { server, finalVideo, bystanders } = await renderFinalVideo(t, 'cancel-deleting');
  const original = readFileSync(finalVideo);
  const ftp = await startFakeFtp(t, { dirs: ['/uploads'] });

  const started = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads', autoDelete: true,
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));

  // 上传已完成、任务进入 deleting 的短暂窗口内发出取消。
  const reachedDeleting = await waitFor(async () => {
    const task = (await get(server, '/api/transfer')).body.task;
    return task?.phase === 'deleting' || task?.status !== 'running';
  }, 10000, 2);
  assert.equal(reachedDeleting, true, '应能观察到 deleting 阶段');
  const beforeCancel = (await get(server, '/api/transfer')).body.task;
  assert.equal(beforeCancel.phase, 'deleting', JSON.stringify(beforeCancel));

  const cancel = await post(server, '/api/transfer/cancel');
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.equal(cancel.body.task.status, 'running');
  assert.ok(cancel.body.task.cancelRequestedAt);

  const task = await waitTransferTerminal(server);
  assert.equal(task.status, 'canceled', JSON.stringify(task));
  assert.equal(task.phase, 'done');
  assert.equal(task.deletedLocal, undefined, '删除阶段到达的取消也不得删本地成片');
  assert.equal(task.error, undefined);
  assert.ok(task.canceledAt);
  assert.equal(existsSync(finalVideo), true);
  assert.deepEqual(readFileSync(finalVideo), original);
  assert.equal(ftp.uploads.length, 1, '上传已经成功，不回滚');
  assertBystandersKept(bystanders);
});

test('未勾选或 autoDelete 为 false：交付成功后本地成片保留，deletedLocal 不设置', async (t) => {
  const { server, finalVideo, bystanders } = await renderFinalVideo(t, 'keep-local');
  const original = readFileSync(finalVideo);
  const ftp = await startFakeFtp(t, { dirs: ['/uploads'] });

  // 缺省一个字段都不带：安全默认必须是不删。
  const first = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads',
  });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const firstTerminal = await waitTransferTerminal(server);
  assert.equal(firstTerminal.status, 'success', JSON.stringify(firstTerminal));
  assert.equal(firstTerminal.phase, 'done');
  assert.equal(firstTerminal.deletedLocal, undefined);
  assert.equal(firstTerminal.error, undefined);
  assert.equal(existsSync(finalVideo), true, '未勾选必须保留本地成片');

  // 显式 false 同样不删。
  const second = await post(server, '/api/transfer', {
    host: ftp.host, port: ftp.port, remoteDir: '/uploads', autoDelete: false,
  });
  assert.equal(second.status, 202, JSON.stringify(second.body));
  const secondTerminal = await waitTransferTerminal(server);
  assert.equal(secondTerminal.status, 'success');
  assert.equal(secondTerminal.deletedLocal, undefined);
  assert.deepEqual(readFileSync(finalVideo), original);
  assert.equal(ftp.uploads.length, 2);
  assertBystandersKept(bystanders);
});
