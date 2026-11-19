/**
 * 渲染任务 HTTP 接缝的共享夹具（ticket #17 / #25）。
 *
 * 只封装「起服务、建临时工程、发请求、等终态、断言进度快照」这些外部动作，
 * 不读取服务端内部变量；拆成两个测试文件是为了让每份文件的真实出片总时长
 * 保持在 `--test-timeout` 之内。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../../editor/serve.mjs';
import { readValidProject } from './cli.mjs';

export const OUT_BASE = path.join(REPO_ROOT, 'out');

/**
 * 起一个临时服务，测试结束自动关闭。
 *
 * 每个服务使用**独立的进度根**：并行跑测试时，别的测试文件的渲染任务
 * 不会出现在本服务的 `out/` 扫描结果里，清理断言只核对本服务自己的目录。
 */
export async function withServer(t, options, run) {
  mkdirSync(OUT_BASE, { recursive: true });
  const progressRoot = mkdtempSync(path.join(OUT_BASE, 'render-progress-root-'));
  let handle;
  try {
    handle = await startEditorServer({ ...options, progressRoot });
  } catch (error) {
    rmSync(progressRoot, { recursive: true, force: true });
    throw error;
  }
  t.after(async () => {
    await handle.close();
    rmSync(progressRoot, { recursive: true, force: true });
  });
  return run(handle, { progressRoot });
}

/**
 * 在仓库 `out/` 下建一个临时工程根。
 *
 * 工程必须写在服务根内，才能让 `project` 以相对路径通过项目路径守卫；
 * `withSpaces` 让工程目录名带空格，若服务端用了 shell 拼字符串，这类路径必然出片失败。
 */
export function renderRoot(t, {
  withSpaces = false,
  video = null,
  presetIds = ['douyin-portrait'],
  outputPath = './out/final.mp4',
} = {}) {
  mkdirSync(OUT_BASE, { recursive: true });
  const root = mkdtempSync(path.join(OUT_BASE, withSpaces ? 'render task ' : 'render-task-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = presetIds;
  if (video !== null) {
    project.sourceVideo = { path: path.relative(root, video) };
    project.tcx = { path: path.relative(root, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  }
  project.output = { ...project.output, path: outputPath };
  writeFileSync(path.join(root, 'project.json'), JSON.stringify(project, null, 2));
  return root;
}

export async function postRender(server, body) {
  const response = await fetch(`${server.url}/api/render`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

export async function getRender(server) {
  const response = await fetch(`${server.url}/api/render`);
  return { status: response.status, body: await response.json() };
}

/** 轮询到三态之一；真实出片只跑 1 s 素材，等待上限留足余量。 */
export async function waitTerminal(server, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await getRender(server);
    if (latest.body.task && latest.body.task.status !== 'running') return latest.body;
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
  throw new Error(`渲染任务未在 ${timeoutMs} ms 内结束：${JSON.stringify(latest)}`);
}

/**
 * 指定进度根下的临时进度目录名；用于断言按任务清理。
 * 测试必须传入服务自己的进度根，不能扫描仓库级 `out/`（并行时会串台）。
 */
export function progressTempDirs(progressRoot = OUT_BASE) {
  if (!existsSync(progressRoot)) return [];
  return readdirSync(progressRoot).filter((name) => name.startsWith('render-progress-'));
}

/** 进度快照是 #24 的完整三阶段结构；这里只校验机器可读契约的字段与取值范围。 */
export function assertProgressSnapshot(snapshot, label) {
  assert.equal(snapshot.type, 'progress', `${label}：type`);
  assert.ok(
    ['hud-frame', 'ffmpeg-encode', 'done'].includes(snapshot.stage),
    `${label}：stage 取值越界：${snapshot.stage}`,
  );
  assert.equal(typeof snapshot.hud.currentFrame, 'number', `${label}：hud.currentFrame`);
  assert.equal(typeof snapshot.hud.totalFrames, 'number', `${label}：hud.totalFrames`);
  assert.ok(snapshot.hud.currentFrame <= snapshot.hud.totalFrames, `${label}：帧数不得超过总数`);
  assert.equal(typeof snapshot.hud.pct, 'number', `${label}：hud.pct`);
  assert.equal(typeof snapshot.ffmpeg.processedTimeMs, 'number', `${label}：ffmpeg.processedTimeMs`);
  assert.equal(typeof snapshot.ffmpeg.totalTimeMs, 'number', `${label}：ffmpeg.totalTimeMs`);
  assert.equal(typeof snapshot.ffmpeg.pct, 'number', `${label}：ffmpeg.pct`);
  assert.ok(
    Number.isFinite(snapshot.overallPct) && snapshot.overallPct >= 0 && snapshot.overallPct <= 100,
    `${label}：overallPct 应在 0–100，实际 ${snapshot.overallPct}`,
  );
}
