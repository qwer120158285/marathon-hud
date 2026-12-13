/**
 * 渲染任务控制类测试的共用夹具（#36 取消 / 进程组监管 / 启动对账）。
 *
 * 只提供「起一个真实服务 + 造一个临时工程 + 轮询 HTTP」这类接线，不替被测代码做任何判断：
 * 断言仍写在各个用例里，且只依赖 HTTP 响应与文件系统事实。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../../editor/serve.mjs';
import { readValidProject } from './cli.mjs';

const OUT_BASE = path.join(REPO_ROOT, 'out');

/**
 * 在仓库 `out/` 下建临时工程根（工程必须落在服务根内才能通过路径守卫）。
 *
 * 清理失败不改变用例结论：`out/` 下的临时工程只是测试卫生问题。
 * 有些环境会给批量删除加阈值（例如 WorkBuddy 的 node-safe-delete shim 在单个 turn 内
 * 累计删除超过 50 项时直接拒绝），而一次渲染任务本身就会写下几十个预览帧。
 * 此时保留目录、打一条诊断说明位置，绝不把「清理被拦」变成「断言失败」——
 * 断言该失败的地方仍然会失败。
 */
export function renderRoot(t, { video = null, outputPath = './out/final.mp4', withSpaces = false } = {}) {
  mkdirSync(OUT_BASE, { recursive: true });
  const root = mkdtempSync(path.join(OUT_BASE, withSpaces ? 'render task ' : 'render-task-'));
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      t.diagnostic(`临时工程未清理（${error.code ?? error.message}）：${root}`);
    }
  });
  mkdirSync(path.join(root, 'out'), { recursive: true });

  const project = readValidProject();
  // ADR 0019：画布预设只在根级 preset 声明。
  project.preset = 'douyin-portrait';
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

/**
 * 按进程组 id 找本次任务的落盘监管记录。
 *
 * `runId` 是内部对账用的任务标识，不进入 HTTP 任务快照（规格 Out of Scope：不引入任务 ID）；
 * 所以测试从对外可见的 `pgid` 与磁盘事实关联，而不是从响应里取文件名。
 */
export function readRunRecordByPgid(root, pgid) {
  const dir = path.join(root, 'out/.render-state/runs');
  if (!existsSync(dir)) throw new Error(`没有落盘监管记录目录：${dir}`);
  const matches = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(path.join(dir, name), 'utf8')))
    .filter((record) => record.pgid === pgid);
  if (matches.length !== 1) {
    throw new Error(`pgid=${pgid} 对应 ${matches.length} 条监管记录（应恰好 1 条）`);
  }
  return matches[0];
}
