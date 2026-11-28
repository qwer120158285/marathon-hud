/**
 * 渲染任务控制类测试的共用夹具（#36 取消 / 进程组监管 / 启动对账）。
 *
 * 只提供「起一个真实服务 + 造一个临时工程 + 轮询 HTTP」这类接线，不替被测代码做任何判断：
 * 断言仍写在各个用例里，且只依赖 HTTP 响应与文件系统事实。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../../editor/serve.mjs';
import { readValidProject } from './cli.mjs';

const OUT_BASE = path.join(REPO_ROOT, 'out');

/** 在仓库 `out/` 下建临时工程根（工程必须落在服务根内才能通过路径守卫）。 */
export function renderRoot(t, { video = null, outputPath = './out/final.mp4', withSpaces = false } = {}) {
  mkdirSync(OUT_BASE, { recursive: true });
  const root = mkdtempSync(path.join(OUT_BASE, withSpaces ? 'render task ' : 'render-task-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = ['douyin-portrait'];
  if (video !== null) {
    project.sourceVideo = { path: path.relative(root, video) };
    project.tcx = { path: path.relative(root, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  }
  project.output = { ...project.output, path: outputPath };
  writeFileSync(path.join(root, 'project.json'), JSON.stringify(project, null, 2));
  return root;
}

export async function withServer(t, options, run) {
  const handle = await startEditorServer(options);
  t.after(() => handle.close());
  return run(handle);
}

export async function postJson(server, pathname, body) {
  const response = await fetch(`${server.url}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? '' : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { ok: false, raw: text };
  }
  return { status: response.status, body: parsed };
}

export const postRender = (server, body) => postJson(server, '/api/render', body);
export const postCancel = (server) => postJson(server, '/api/render/cancel');
export const postPause = (server) => postJson(server, '/api/render/pause');
export const postResume = (server) => postJson(server, '/api/render/resume');

export async function getRender(server) {
  const response = await fetch(`${server.url}/api/render`);
  return { status: response.status, body: await response.json() };
}

/** 进程组是否还有成员：ESRCH 表示整组消失，EPERM 表示还在但不属于当前用户。 */
export function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export async function waitFor(predicate, { timeoutMs = 120000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
  }
  return false;
}

/** 轮询到任务终态；超时抛出带最后快照的错误。 */
export async function waitTerminal(server, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = (await getRender(server)).body;
    if (latest.task && latest.task.status !== 'running') return latest;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  throw new Error(`渲染任务未在 ${timeoutMs} ms 内结束：${JSON.stringify(latest)}`);
}
