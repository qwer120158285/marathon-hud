/**
 * 独立验证用：极简「服务」原型，照 `editor/serve.mjs` 的 `launchRender` 形态启动真实 CLI。
 * 不属于产品代码，也不被 `node --test` 发现（文件名不以 .test.mjs 结尾）。
 *
 * 与今天产品的差异（正是本票要定的口径）：
 * - CLI 用 `detached: true` 启动 → 自己成为进程组组长，FFmpeg 落在同一组；
 * - 启动后把 pgid / 服务 pid / 启动时刻 / 目标成片 / 临时文件写进 `out/.render-state/runs/`；
 * - 进程内不装任何 exit 钩子（服务被 SIGKILL 时钩子不执行，兜底不能靠它）；
 * - 启动时先执行一次重启对账（候选 C 的入口，A/B 也共用）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RECORD_VERSION, runsDir, writeRecord } from './record.mjs';
import { reconcile } from './reconcile.mjs';

const env = process.env;
const MODE = env.SPIKE_MODE ?? 'reconcile-only';
const WORK = env.SPIKE_WORK;
const RUN_ID = env.SPIKE_RUN_ID ?? `run-${process.pid}`;
const READY = env.SPIKE_READY ?? '';
const RECONCILE_REPORT = env.SPIKE_RECONCILE_REPORT ?? '';
const SUPERVISOR_REPORT = env.SPIKE_SUPERVISOR_REPORT ?? '';
const WATCHDOG_REPORT = env.SPIKE_WATCHDOG_REPORT ?? '';
const SPIKE_DIR = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = env.SPIKE_REPO ?? path.resolve(SPIKE_DIR, '../../..');
const RENDER_CLI = path.join(REPO_ROOT, 'cli/render.mjs');
const OUT_DIR = path.join(WORK, 'out');
const recordDir = runsDir(WORK);
const recordPath = path.join(recordDir, `${RUN_ID}.json`);

function log(payload) {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), servicePid: process.pid, ...payload })}\n`);
}

mkdirSync(OUT_DIR, { recursive: true });

// 1) 启动对账：服务重启后先按落盘记录收拾上一轮的遗留。
const reconciliation = await reconcile({ recordDir });
if (RECONCILE_REPORT !== '') {
  writeFileSync(RECONCILE_REPORT, `${JSON.stringify(reconciliation, null, 2)}\n`);
}
log({ event: 'reconciled-on-boot', scanned: reconciliation.scanned, actions: reconciliation.actions.length });

if (env.SPIKE_BOOT_ONLY === '1') {
  log({ event: 'boot-only-done' });
  process.exit(0);
}

// 2) 启动渲染：detached 让 CLI 成为进程组组长。
const targetPath = path.join(OUT_DIR, `${RUN_ID}.mp4`);
// 临时文件名保留 .mp4 扩展名：FFmpeg 靠扩展名猜封装格式，`out.mp4.partial-123`
// 会直接报「Unable to find a suitable output format」。后缀带负责写出的服务 pid。
const tempPath = path.join(OUT_DIR, `${RUN_ID}.partial-${process.pid}.mp4`);

const cliEnv = { ...env };
if (MODE === 'ppid-watch' && WATCHDOG_REPORT !== '') {
  cliEnv.NODE_OPTIONS = `--import ${new URL('./watchdog.mjs', import.meta.url).href}`;
  cliEnv.SPIKE_WATCHDOG_REPORT = WATCHDOG_REPORT;
}

const child = spawn(process.execPath, [
  RENDER_CLI,
  '--project', path.join(WORK, 'project.json'),
  '--preset', 'douyin-portrait',
  '--out', tempPath,
], { cwd: REPO_ROOT, env: cliEnv, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
child.unref();

const cliPid = child.pid;
const pgid = cliPid; // detached:true 下 CLI 自己就是组长

if (pgid !== cliPid) {
  log({ event: 'fatal', reason: '进程组组长不等于 CLI pid，拒绝继续' });
  process.exit(1);
}

const record = {
  version: RECORD_VERSION,
  runId: RUN_ID,
  servicePid: process.pid,
  serviceStartedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
  mode: MODE,
  startedAt: new Date().toISOString(),
  phase: 'running',
  projectPath: path.join(WORK, 'project.json'),
  preset: 'douyin-portrait',
  targetPath,
  tempPath,
  cliPid,
  pgid,
  supervisorPid: null,
};
writeRecord(recordPath, record);
log({ event: 'cli-spawned', cliPid, pgid, recordPath, tempPath });

let stdout = '';
let stderr = '';
child.stdout?.on('data', (chunk) => { stdout += chunk; });
child.stderr?.on('data', (chunk) => { stderr += chunk; });

if (MODE === 'supervisor') {
  const supervisor = spawn(process.execPath, [
    path.join(SPIKE_DIR, 'supervisor.mjs'),
    '--record', recordPath,
    '--service-pid', String(process.pid),
    '--report', SUPERVISOR_REPORT,
  ], { cwd: REPO_ROOT, shell: false, detached: true, stdio: 'ignore' });
  supervisor.unref();
  record.supervisorPid = supervisor.pid;
  writeRecord(recordPath, record);
  log({ event: 'supervisor-spawned', supervisorPid: supervisor.pid });
}

child.on('close', (code, signal) => {
  const finished = { ...record, exit: { code, signal }, finishedAt: new Date().toISOString() };
  if (code === 0 && existsSync(tempPath)) {
    try {
      renameSync(tempPath, targetPath);
      finished.phase = 'finished';
    } catch (error) {
      finished.phase = 'failed';
      finished.renameError = error.message;
    }
  } else {
    finished.phase = 'failed';
    finished.exit = { code, signal };
    finished.stderrTail = stderr.slice(-2000);
    finished.stdoutTail = stdout.slice(-500);
  }
  writeRecord(recordPath, finished);
  log({ event: 'cli-closed', code, signal, phase: finished.phase });
});

if (READY !== '') {
  writeFileSync(READY, `${JSON.stringify({ servicePid: process.pid, cliPid, pgid, recordPath, tempPath, targetPath }, null, 2)}\n`);
}

// 服务常驻：与真实服务一样，被 SIGKILL 时不会有任何收尾代码执行。
setInterval(() => {}, 1 << 30);
process.on('SIGTERM', () => process.exit(0));
