/**
 * 独立验证用：服务异常退出（SIGKILL）兜底方案的对照实验编排脚本。不属于产品代码。
 *
 * 对三种候选各跑一遍「服务 → 真实 CLI → FFmpeg」：
 * A. ppid-watch     CLI 内父进程存活监视（经 NODE_OPTIONS=--import 注入）
 * B. supervisor     独立 supervisor 进程监视服务存活
 * C. reconcile-only 不做进程内兜底，只靠服务重启后的对账
 * 外加一次 control-success（A 形态下正常跑完），确认看门狗不误触、记录终态与原子替换正确。
 *
 * 环境变量：SPIKE_REPO / SPIKE_WORK / SPIKE_KILL_DELAY_MS / SPIKE_OBSERVE_MS
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupAlive, sleep, snapshotGroup } from './procs.mjs';
import { readRecord } from './record.mjs';

const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.SPIKE_REPO ?? path.resolve(SPIKE_DIR, '../../..');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const WORK_ROOT = process.env.SPIKE_WORK ?? `/tmp/service-exit-spike-${STAMP}`;
const OBSERVE_MS = Number(process.env.SPIKE_OBSERVE_MS ?? 8000);
const CHECKPOINTS = [500, 1000, 2000, 4000, 8000].filter((ms) => ms <= OBSERVE_MS);
const ASSET_DIR = process.env.SPIKE_ASSETS ?? path.join(REPO, 'assets');
const ASSET = path.join(ASSET_DIR, 'run.mp4');
const TCX = path.join(REPO, 'activity_662602587.tcx');

const SCENARIOS = [
  { key: 'A-ppid-watch', mode: 'ppid-watch', kill: true, label: '候选 A：CLI 内父进程存活监视' },
  { key: 'B-supervisor', mode: 'supervisor', kill: true, label: '候选 B：独立 supervisor 进程' },
  { key: 'C-reconcile-only', mode: 'reconcile-only', kill: true, label: '候选 C：仅重启对账（无进程内兜底）' },
  { key: 'control-success', mode: 'ppid-watch', kill: false, label: '对照：不杀服务，正常跑完' },
].filter((item) => process.env.SPIKE_ONLY === undefined || process.env.SPIKE_ONLY.split(',').includes(item.key));

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function fileSize(file) {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 每个场景一份独立工作目录与配置副本：绝对路径指向仓库素材，不复制大文件。 */
function prepareWorkDir(scenario) {
  const work = path.join(WORK_ROOT, scenario.key);
  mkdirSync(path.join(work, 'out'), { recursive: true });
  const fixture = JSON.parse(readFileSync(path.join(REPO, 'tests/fixtures/project.valid.json'), 'utf8'));
  const project = {
    ...fixture,
    sourceVideo: {
      path: ASSET,
      probed: { width: 1080, height: 1920, sar: '1:1', dar: '9:16', rotation: 0, durationSec: 12 },
    },
    tcx: { ...fixture.tcx, path: TCX },
    // 30 fps / 12 s → 360 帧；实测单次渲染约 20 s，足够在 8 s 观测窗内保持存活。
    output: { ...fixture.output, path: './out/final.mp4', fps: 30 },
  };
  writeFileSync(path.join(work, 'project.json'), `${JSON.stringify(project, null, 2)}\n`);
  return work;
}

function spawnService(scenario, work, { runId, bootOnly = false, ready, reconcileReport }) {
  const env = {
    ...process.env,
    SPIKE_MODE: bootOnly ? 'reconcile-only' : scenario.mode,
    SPIKE_WORK: work,
    SPIKE_RUN_ID: runId,
    SPIKE_READY: ready,
    SPIKE_RECONCILE_REPORT: reconcileReport,
    SPIKE_SUPERVISOR_REPORT: path.join(work, 'supervisor-report.json'),
    SPIKE_WATCHDOG_REPORT: path.join(work, 'watchdog-report.json'),
    SPIKE_BOOT_ONLY: bootOnly ? '1' : '0',
  };
  const child = spawn(process.execPath, [path.join(SPIKE_DIR, 'service.mjs')], {
    cwd: REPO, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.split('\n').filter(Boolean)) {
      try {
        logs.push(JSON.parse(line));
      } catch {
        logs.push({ raw: line });
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  let exitInfo = null;
  child.on('close', (code, signal) => { exitInfo = { code, signal }; });
  return { child, logs, stderr: () => stderr, exit: () => exitInfo };
}

async function waitFor(predicate, timeoutMs, intervalMs = 100) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await sleep(intervalMs);
  }
  return null;
}

/** 重启服务（只做启动对账、不启动新渲染）并取回对账报告。 */
async function bootReconcile(work, runId) {
  const ready = path.join(work, 'boot-ready.txt');
  const report = path.join(work, 'reconcile-report.json');
  const service = spawnService(
    { mode: 'reconcile-only' },
    work,
    { runId: `${runId}-boot`, bootOnly: true, ready, reconcileReport: report },
  );
  await waitFor(() => service.exit(), 30000);
  return { report: readJson(report), logs: service.logs, stderr: service.stderr() };
}

async function runScenario(scenario) {
  const work = prepareWorkDir(scenario);
  const runId = `${scenario.key}-run`;
  const ready = path.join(work, 'ready.json');
  const reconcileReport = path.join(work, 'reconcile-report.json');
  const service = spawnService(scenario, work, { runId, ready, reconcileReport });

  const readyInfo = await waitFor(() => (existsSync(ready) ? readJson(ready) : null), 30000);
  if (readyInfo === null) {
    return { key: scenario.key, label: scenario.label, fatal: '服务未在 30 s 内就绪', logs: service.logs, stderr: service.stderr() };
  }
  const { servicePid, cliPid, pgid, recordPath, tempPath, targetPath } = readyInfo;

  // 等 CLI + FFmpeg 都起来，确保杀掉服务时组里确实有两个进程。
  const groupReady = await waitFor(() => {
    const snap = snapshotGroup(pgid);
    const hasFfmpeg = snap.rows?.some((row) => row.command.includes('ffmpeg'));
    return snap.count >= 2 && hasFfmpeg ? snap : null;
  }, 60000, 200);
  if (groupReady === null) {
    return {
      key: scenario.key,
      label: scenario.label,
      fatal: '60 s 内未见 CLI + FFmpeg 同时存活',
      record: readRecord(recordPath),
      logs: service.logs,
      stderr: service.stderr(),
    };
  }

  const beforeKill = {
    at: new Date().toISOString(),
    members: groupReady.rows.map((row) => ({ pid: row.pid, ppid: row.ppid, pgid: row.pgid, command: row.command, state: row.state })),
    tempSize: fileSize(tempPath),
    targetExists: existsSync(targetPath),
  };

  const result = {
    key: scenario.key,
    label: scenario.label,
    mode: scenario.mode,
    workDir: work,
    servicePid, cliPid, pgid, recordPath, tempPath, targetPath,
    recordAtStart: readRecord(recordPath),
    beforeKill,
  };

  // 记录可核对：记录里的 pgid 必须等于观测到的 CLI pid，且组内全员 pgid 一致。
  const record = readRecord(recordPath);
  result.recordCheck = {
    pgidMatchesCliPid: record.pgid === cliPid,
    cliPidInGroup: groupReady.rows.some((row) => row.pid === cliPid),
    allMembersSamePgid: groupReady.rows.every((row) => row.pgid === record.pgid),
    pgid: record.pgid,
    memberPids: groupReady.rows.map((row) => row.pid),
  };

  if (!scenario.kill) {
    // 对照：正常跑完，验证看门狗不误触、终态记录与原子替换。
    const finished = await waitFor(() => {
      const current = readRecord(recordPath);
      return current.phase === 'finished' ? current : null;
    }, 180000, 200);
    result.normalCompletion = {
      finished: finished !== null,
      record: finished,
      watchdogReport: readJson(path.join(work, 'watchdog-report.json')),
      targetSize: fileSize(targetPath),
      tempExists: existsSync(tempPath),
    };
    const boot = await bootReconcile(work, runId);
    result.afterRestartReconcile = { report: boot.report, record: readRecord(recordPath) };
    result.final = {
      groupAlive: groupAlive(pgid),
      tempExists: existsSync(tempPath),
      targetExists: existsSync(targetPath),
    };
    service.child.kill('SIGTERM');
    return result;
  }

  // 杀服务：只 SIGKILL 服务本身，看 CLI / FFmpeg 会不会变成孤儿。
  const killAt = Date.now();
  process.kill(servicePid, 'SIGKILL');
  result.kill = { signal: 'SIGKILL', target: 'service', servicePid, at: new Date(killAt).toISOString() };

  const samples = [];
  const checkpoints = [];
  let firstDead = null;
  let nextCheckpoint = 0;
  while (Date.now() - killAt < OBSERVE_MS) {
    const elapsed = Date.now() - killAt;
    const alive = groupAlive(pgid);
    samples.push({ tMs: elapsed, groupAlive: alive });
    if (!alive && firstDead === null) firstDead = elapsed;
    if (alive) firstDead = null; // 只认「从此不再复活」的时刻
    // 到达检查点时用 libproc 取一次成员快照（多花约 100 ms，不影响结论）。
    if (nextCheckpoint < CHECKPOINTS.length && elapsed >= CHECKPOINTS[nextCheckpoint]) {
      checkpoints.push({ atMs: CHECKPOINTS[nextCheckpoint], snapshotMs: elapsed, ...snapshotGroup(pgid) });
      nextCheckpoint += 1;
    }
    await sleep(100);
  }
  result.observation = {
    observeWindowMs: OBSERVE_MS,
    samples,
    groupClearedAfterMs: groupAlive(pgid) ? null : firstDead,
    groupAliveAtWindowEnd: groupAlive(pgid),
    checkpoints,
    tempSizeAtWindowEnd: fileSize(tempPath),
    targetExistsAtWindowEnd: existsSync(targetPath),
  };
  result.serviceLogs = service.logs;
  result.serviceStderr = service.stderr();
  result.supervisorReport = readJson(path.join(work, 'supervisor-report.json'));
  result.watchdogReport = readJson(path.join(work, 'watchdog-report.json'));
  result.recordAfterKill = readRecord(recordPath);

  // 重启服务：对账应能识别遗留并清理。
  const boot = await bootReconcile(work, runId);
  result.afterRestartReconcile = {
    report: boot.report,
    record: readRecord(recordPath),
  };
  result.final = {
    groupAlive: groupAlive(pgid),
    members: snapshotGroup(pgid).rows.map((row) => ({ pid: row.pid, command: row.command, state: row.state })),
    tempExists: existsSync(tempPath),
    targetExists: existsSync(targetPath),
  };
  return result;
}

mkdirSync(WORK_ROOT, { recursive: true });

const meta = {
  startedAt: new Date().toISOString(),
  platform: process.platform,
  release: run('uname', ['-r']),
  node: process.version,
  ffmpeg: run('ffmpeg', ['-version']).split('\n')[0],
  python: run('python3', ['--version']),
  repo: REPO,
  workRoot: WORK_ROOT,
  observeWindowMs: OBSERVE_MS,
  assets: { runMp4: { path: ASSET, bytes: fileSize(ASSET), sha256: sha256(ASSET) }, tcx: { path: TCX, sha256: sha256(TCX) } },
};

const results = [];
for (const scenario of SCENARIOS) {
  process.stderr.write(`\n[spike] ${scenario.key} (${scenario.label}) …\n`);
  const startedAt = Date.now();
  // 每个场景都要独占：上一场景若有残留，跨场景污染数据。
  const result = await runScenario(scenario);
  result.durationMs = Date.now() - startedAt;
  results.push(result);
  process.stderr.write(`[spike] ${scenario.key} 完成，用时 ${(result.durationMs / 1000).toFixed(1)} s\n`);
}

const current = {
  meta,
  finishedAt: new Date().toISOString(),
  scenarios: results,
};
const workFile = path.join(WORK_ROOT, 'results.json');
writeFileSync(workFile, `${JSON.stringify(current, null, 2)}\n`);
// 归档件只在显式要求时覆盖，避免重跑一次就把复核用的原始结果替换掉。
const outFile = path.join(SPIKE_DIR, 'expected/results.json');
const archive = process.env.SPIKE_WRITE_EXPECTED === '1';
if (archive) {
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(current, null, 2)}\n`);
}

const summary = results.map((item) => ({
  key: item.key,
  beforeKillMembers: item.beforeKill?.members.length ?? null,
  recordCheck: item.recordCheck ?? null,
  clearedAfterMs: item.observation?.groupClearedAfterMs ?? null,
  aliveAtEnd: item.observation?.groupAliveAtWindowEnd ?? null,
  watchdogFired: item.watchdogReport?.fired ?? null,
  supervisorFired: item.supervisorReport?.fired ?? null,
  reconcilePhase: item.afterRestartReconcile?.record?.phase ?? null,
  finalGroupAlive: item.final?.groupAlive ?? null,
  finalTempExists: item.final?.tempExists ?? null,
  finalTargetExists: item.final?.targetExists ?? null,
  fatal: item.fatal ?? null,
}));
writeFileSync(path.join(WORK_ROOT, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify({ workRoot: WORK_ROOT, resultsFile: workFile, archivedTo: archive ? outFile : null, summary }, null, 2));
process.exit(summary.some((item) => item.fatal) ? 1 : 0);
