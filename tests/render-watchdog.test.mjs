/**
 * CLI 受管启动协议（#36 / ADR-0008）：启动信号 + 父进程存活看门狗。
 *
 * 接缝：真实 CLI 子进程 + 真实父进程脚本 + `kill(-pgid, 0)`。
 * 期望值来源：`docs/service-supervision.md` §2（进程形态、组长自证）与 §5.1（服务被 SIGKILL 后
 * ≤ 1 s 整组消失；这里按 200 ms 轮询 + 进程退出留出 5 s 上限）。
 *
 * 为什么这条测试必须是真的父进程退出：看门狗观察的是 `process.ppid` 与 `kill(ppid, 0)`，
 * 任何在同一个进程里伪造「父进程已死」的做法都绕开了被测行为本身。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { makeVideo } from './helpers/video.mjs';
import { groupAlive, renderRoot, waitFor } from './helpers/render-task.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

const CLI_PATH = path.join(REPO_ROOT, 'cli/render.mjs');

/** 上一版成片的替代物：中断不得动它。 */
const SENTINEL = 'SENTINEL：上一版成片的字节。\n';

/**
 * 短命父进程脚本：以 detached 方式拉起渲染 CLI、发启动信号，等 FFmpeg 真的开始写临时成片
 * （即「渲染进行中」）后自己退出。子进程的 stdout/stderr 直接丢弃，避免父进程死亡时管道断裂
 * 干扰观测——这样「整组消失」只可能来自看门狗，而不是写管道失败。
 */
const PARENT_SCRIPT = `
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const child = spawn(process.execPath, [
  process.env.CLI_PATH,
  '--progress', '--supervised',
  '--project', process.env.PROJECT_PATH,
  '--preset', 'douyin-portrait',
  '--out', process.env.OUT_PATH,
], {
  detached: true,
  stdio: ['pipe', 'ignore', 'ignore'],
  cwd: process.env.REPO_ROOT,
});

child.stdin.on('error', () => { /* 父进程退出后写管道失败属正常 */ });
child.stdin.end('\\n');

// 临时成片出现 = FFmpeg 已打开输出、帧循环正在写帧：此刻写 pid 记录并退出，
// 看门狗才有事可做（否则可能是渲染根本没启动，证不了看门狗）。
const tempPath = path.join(
  path.dirname(process.env.OUT_PATH),
  '.' + path.basename(process.env.OUT_PATH) + '.partial-' + child.pid,
);
const startedAt = Date.now();
const timer = setInterval(() => {
  const sawTemp = existsSync(tempPath);
  if (sawTemp || Date.now() - startedAt > 10000) {
    clearInterval(timer);
    writeFileSync(process.env.PID_FILE, JSON.stringify({
      pid: child.pid, pgid: child.pid, sawTemp, exitedAt: Date.now(),
    }));
    process.exit(0);
  }
}, 50);
`;

test('--supervised 没收到启动信号时不渲染：stdin 关闭即退出，不留产物', { timeout: 30000 }, async (t) => {
  const root = renderRoot(t);
  const outPath = path.join(root, 'out', 'final.mp4');

  const child = spawn(process.execPath, [
    CLI_PATH, '--progress', '--supervised',
    '--project', path.join(root, 'project.json'),
    '--preset', 'douyin-portrait',
    '--out', outPath,
  ], { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'] });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  // 父进程什么都没发就关掉 stdin：CLI 必须什么都不做。
  child.stdin.end();
  const closed = new Promise((resolve) => { child.on('close', (code) => resolve(code)); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  const code = await closed;
  clearTimeout(timer);

  assert.notEqual(code, 0, '没收到启动信号不应成功退出');
  assert.match(stderr, /启动信号/, `stderr 应说清为什么没开始：${stderr}`);
  assert.equal(stdout.trim(), '', '没有启动信号就不该发出任何进度事件（更没有帧）');
});

test('父进程退出后看门狗整组终止：CLI 与其 FFmpeg 在 5 s 内消失，已有成片不变', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'render-watchdog-portrait-10s', width: 1080, height: 1920, seconds: 10, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  const outPath = path.join(root, 'out', 'final.mp4');
  writeFileSync(outPath, SENTINEL);

  const work = mkdtempSync(path.join(tmpdir(), 'marathon-hud-watchdog-'));
  t.after(() => removeQuietly(t, work));
  const parentPath = path.join(work, 'parent.mjs');
  const pidFile = path.join(work, 'child.json');
  writeFileSync(parentPath, PARENT_SCRIPT);
  mkdirSync(path.join(root, 'out'), { recursive: true });

  const parent = spawn(process.execPath, [parentPath], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLI_PATH,
      PROJECT_PATH: path.join(root, 'project.json'),
      OUT_PATH: outPath,
      PID_FILE: pidFile,
      REPO_ROOT,
    },
  });
  let parentStderr = '';
  parent.stderr.on('data', (chunk) => { parentStderr += chunk; });
  const parentClosed = new Promise((resolve) => { parent.on('close', (code) => resolve(code)); });

  // 文件先被创建、随后才写入内容：必须等到能解析出完整 JSON 为止，不能只看「文件存在」。
  // 父进程是在「临时成片已经出现」之后才写这份记录的，所以读到它 = 渲染确实在进行中。
  let childInfo = null;
  const hasPid = await waitFor(() => {
    try {
      childInfo = JSON.parse(readFileSync(pidFile, 'utf8'));
      return Number.isInteger(childInfo?.pgid);
    } catch {
      return false;
    }
  }, { timeoutMs: 30000, intervalMs: 20 });
  assert.ok(hasPid, `父进程没有写出子进程 pid：${parentStderr}`);
  const { pgid, sawTemp } = childInfo;
  assert.equal(sawTemp, true, '父进程退出时渲染应已开始写临时成片（否则证不了看门狗）');
  assert.equal(await parentClosed, 0, `父进程异常退出：${parentStderr}`);

  const gone = await waitFor(() => !groupAlive(pgid), { timeoutMs: 5000, intervalMs: 50 });
  assert.ok(gone, `父进程退出后 5 s 内进程组 ${pgid} 仍存活（看门狗未生效）`);

  // 整组消失 ≠ 成片被换掉：取消/异常退出路径永远不碰已有成片。
  assert.equal(readFileSync(outPath, 'utf8'), SENTINEL, '异常退出不得改动已有成片');
});
