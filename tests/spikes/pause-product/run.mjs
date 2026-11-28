// 产品形态暂停验证驱动器（#37，决策门槛票）：不属于产品代码。
//
// 形态与产品真实链路一致：进程内 `startEditorServer()` 起服务（真实 HTTP 监听），服务按
// `POST /api/render` 以 `detached: true` 启动 `cli/render.mjs --progress --supervised`，
// CLI 再启动 FFmpeg。暂停 / 恢复直接对**服务端自己写进 run 记录**的 pgid 发 `SIGSTOP` / `SIGCONT`，
// 不猜 pid、不读服务端内部变量；服务端状态只通过 `GET /api/render` 观察。
//
// 用法：
//   node tests/spikes/pause-product/run.mjs control
//   node tests/spikes/pause-product/run.mjs paused
// 环境变量：SPIKE_WORK（工作目录，默认 /tmp/mh-pause-product-<时间戳>）、SPIKE_RESULTS（结果目录）。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REPO_ROOT, startEditorServer } from '../../../editor/serve.mjs';

const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = process.env.SPIKE_RESULTS || path.join(SPIKE_DIR, 'results');
const MODE = process.argv[2] || 'control';
if (!['control', 'paused'].includes(MODE)) {
  console.error('用法：node run.mjs control|paused');
  process.exit(2);
}

const FPS = 30;
const SECONDS = 10;
const TOTAL_FRAMES = SECONDS * FPS; // 独立于被测代码：由素材参数推得 300
// 三次暂停：1/3 停 5 s；1/2 短停 0.5 s；5/6 停 10 s。
// 第三次拉长到 10 s，专门回答「进度事件停 10 s 会不会被服务端判死 / 超时」。
const PAUSES = MODE === 'paused'
  ? [{ at: 1 / 3, ms: 5000 }, { at: 1 / 2, ms: 500 }, { at: 5 / 6, ms: 10000 }]
  : [];

const WORK = process.env.SPIKE_WORK || mkdtempSync('/tmp/mh-pause-product-');
const OUT_DIR = path.join(WORK, 'out');
const OUT_NAME = MODE === 'paused' ? 'paused.mp4' : 'control.mp4';
const OUT_PATH = path.join(OUT_DIR, OUT_NAME);

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const now = () => new Date().toISOString();

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 造 10 s 1080×1920 30 fps 的动态素材：画面必须随时间变化，逐帧比对才有意义。 */
function ensureWorkspace() {
  mkdirSync(OUT_DIR, { recursive: true });
  const video = path.join(WORK, 'source.mp4');
  if (!existsSync(video)) {
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `testsrc2=size=1080x1920:rate=${FPS}`,
      '-t', String(SECONDS), '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast',
      video,
    ]);
  }
  const tcx = path.join(WORK, 'activity.tcx');
  if (!existsSync(tcx)) copyFileSync(path.join(REPO_ROOT, 'activity_662602587.tcx'), tcx);

  const project = JSON.parse(readFileSync(path.join(REPO_ROOT, 'tests/fixtures/project.valid.json'), 'utf8'));
  project.targetPresets = ['douyin-portrait'];
  project.sourceVideo = { path: './source.mp4' };
  project.tcx = { path: './activity.tcx' };
  project.output = { ...project.output, path: `./out/${OUT_NAME}` };
  writeFileSync(path.join(WORK, 'project.json'), `${JSON.stringify(project, null, 2)}\n`);
  return { video, tcx, projectPath: path.join(WORK, 'project.json') };
}

async function getRender(server) {
  const response = await fetch(`${server.url}/api/render`);
  return response.json();
}

// runId 不进 HTTP 任务快照（规格 Out of Scope：不引入任务 ID），记录只能按 202 里的 pgid 关联。
function recordFileByPgid(pgid) {
  const dir = path.join(WORK, 'out/.render-state/runs');
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      if (JSON.parse(readFileSync(file, 'utf8')).pgid === pgid) return file;
    } catch { /* 解析不了就不是本次记录 */ }
  }
  return null;
}

function readRecordByPgid(pgid) {
  const file = recordFileByPgid(pgid);
  if (file === null) return { file: `out/.render-state/runs/<pgid-${pgid}>.json`, record: null };
  return { file, record: JSON.parse(readFileSync(file, 'utf8')) };
}

/** 用 libproc 枚举整个进程组：暂停 / 恢复必须覆盖全部成员，而不只是组长。 */
function groupState(pgid) {
  try {
    return JSON.parse(execFileSync('python3', [path.join(SPIKE_DIR, 'procstate.py'), String(pgid)], {
      encoding: 'utf8',
    }));
  } catch (error) {
    return { pgid, error: error.message, rows: [] };
  }
}

function sizeOf(file) {
  try { return statSync(file).size; } catch { return null; }
}

function signal(pgid, name) {
  try {
    process.kill(-pgid, name);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

/** 等任务快照满足条件；返回是否命中（不抛错，便于把超时写成证据）。 */
async function waitTask(server, predicate, timeoutMs, everyMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await getRender(server);
    if (predicate(last.task)) return { hit: true, task: last.task };
    await sleep(everyMs);
  }
  return { hit: false, task: last?.task ?? null };
}

async function main() {
  const { video, tcx, projectPath } = ensureWorkspace();
  const server = await startEditorServer({ root: WORK });
  const result = {
    mode: MODE,
    startedAt: now(),
    env: {
      platform: process.platform,
      node: process.version,
      ffmpeg: execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }).split('\n')[0],
      python: execFileSync('python3', ['-V'], { encoding: 'utf8' }).trim(),
    },
    workspace: WORK,
    media: {
      video, videoSha256: sha256(video),
      tcx, tcxSha256: sha256(tcx),
      fps: FPS, seconds: SECONDS, expectedTotalFrames: TOTAL_FRAMES,
    },
    pauses: PAUSES,
    samples: [],
    pauseRecords: [],
  };

  try {
    const response = await fetch(`${server.url}/api/render`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: path.basename(projectPath), preset: 'douyin-portrait', out: `./out/${OUT_NAME}` }),
    });
    const posted = await response.json();
    result.post = { status: response.status, task: posted.task ?? null, errors: posted.errors ?? null };
    if (response.status !== 202) throw new Error(`POST /api/render 未接受：${response.status} ${JSON.stringify(posted)}`);

    const task = posted.task;
    const { pgid } = task;
    result.pgidFrom202 = pgid;

    // 记录必须由服务端写盘，且 pgid / cliPid 与 202 响应一致——这是本次要验证的标识。
    const firstRecord = await (async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const read = readRecordByPgid(pgid);
        if (read.record !== null) return read;
        await sleep(20);
      }
      return readRecordByPgid(pgid);
    })();
    if (firstRecord.record === null) throw new Error(`没有找到 run 记录：${firstRecord.file}`);
    const runId = firstRecord.record.runId;
    result.runId = runId;
    result.recordAtStart = firstRecord.record;
    result.identifierChecks = {
      taskPgidEquals202: task.pgid === pgid,
      recordCliPidEqualsPgid: firstRecord.record.cliPid === pgid,
      recordPgidEqualsPgid: firstRecord.record.pgid === pgid,
      serviceNotInGroup: firstRecord.record.servicePid !== pgid,
    };
    if (!Object.values(result.identifierChecks).every(Boolean)) {
      throw new Error(`服务端保存的进程组标识不一致：${JSON.stringify(result.identifierChecks)}`);
    }

    // 等进入渲染阶段并拿到真实总帧数；总帧数必须等于独立推算值。
    const rendering = await waitTask(server, (t) => t && t.stage === 'rendering' && Number.isInteger(t.progress?.frame), 60000);
    if (!rendering.hit) throw new Error(`未进入渲染阶段：${JSON.stringify(rendering.task)}`);
    result.totalFramesFromServer = rendering.task.progress.totalFrames;
    if (result.totalFramesFromServer !== TOTAL_FRAMES) {
      throw new Error(`总帧数与独立推算值不符：服务端 ${result.totalFramesFromServer}，期望 ${TOTAL_FRAMES}`);
    }

    // 在渲染中抓一次进程组全貌：组长必须是 CLI，FFmpeg 必须是同组另一个成员。
    await waitTask(server, (t) => t && t.progress.frame >= 10, 30000);
    result.groupDuringRendering = groupState(pgid);
    const groupRows = result.groupDuringRendering.rows;
    result.groupCheck = {
      leaderIsCli: groupRows.some((row) => row.pid === pgid && row.pgid === pgid && row.command === 'node'),
      ffmpegInSameGroup: groupRows.some((row) => row.command === 'ffmpeg' && row.pgid === pgid),
    };
    if (!Object.values(result.groupCheck).every(Boolean)) {
      throw new Error(`进程组成员不符合预期：${JSON.stringify(groupRows)}`);
    }

    const timeline = [];
    let mismatch = null;

    for (let index = 0; index < PAUSES.length; index += 1) {
      const spec = PAUSES[index];
      const target = Math.floor(TOTAL_FRAMES * spec.at);
      const reached = await waitTask(server, (t) => t && t.progress && t.progress.frame >= target, 90000, 50);
      if (!reached.hit) throw new Error(`第 ${index + 1} 次暂停点 ${target} 帧未到达：${JSON.stringify(reached.task)}`);

      const { file: recordFile, record } = readRecordByPgid(pgid);
      const tempPath = record.tempPath;
      const before = {
        at: now(),
        status: reached.task.status,
        stage: reached.task.stage,
        frame: reached.task.progress.frame,
        percent: reached.task.progress.percent,
        tempSize: sizeOf(tempPath),
      };

      // 幂等：同一次暂停里连发两次 SIGSTOP；恢复时连发两次 SIGCONT。
      const stop1 = signal(pgid, 'SIGSTOP');
      await sleep(60);
      const stop2 = signal(pgid, 'SIGSTOP');
      await sleep(400);
      const stopped = {
        at: now(),
        task: await getRender(server).then((body) => body.task),
        group: groupState(pgid),
        tempSize: sizeOf(tempPath),
      };

      // 以「STOP 已确认后」的快照为冻结基线：SIGSTOP 与 GET 之间还有最多一帧的投递延迟，
      // 用发信号前那一帧当基线会把正常投递延迟误判成「暂停时还在推进」。
      const stoppedFrame = stopped.task.progress?.frame ?? before.frame;
      const during = [];
      const deadline = Date.now() + spec.ms;
      while (Date.now() < deadline) {
        await sleep(Math.min(500, Math.max(1, deadline - Date.now())));
        const snapshot = await getRender(server);
        const t = snapshot.task;
        during.push({
          at: now(),
          status: t.status,
          stage: t.stage,
          frame: t.progress?.frame ?? null,
          percent: t.progress?.percent ?? null,
          tempSize: sizeOf(tempPath),
        });
        timeline.push({ pause: index, ...during[during.length - 1] });
        if (t.progress?.frame > stoppedFrame) mismatch = `暂停确认后帧号继续前进：${stoppedFrame} → ${t.progress.frame}`;
        if (t.status !== 'running') mismatch = `暂停期间任务状态变为 ${t.status}`;
      }
      const stopStates = stopped.group.rows.map((row) => row.state);
      if (stopStates.length === 0 || !stopStates.every((state) => state === 'STOP')) {
        mismatch = `第 ${index + 1} 次暂停确认后组内状态不是全员 STOP：${JSON.stringify(stopped.group.rows)}`;
      }
      const still = {
        at: now(),
        task: await getRender(server).then((body) => body.task),
        group: groupState(pgid),
        tempSize: sizeOf(tempPath),
      };

      const cont1 = signal(pgid, 'SIGCONT');
      await sleep(60);
      const cont2 = signal(pgid, 'SIGCONT');
      await sleep(400);
      const resumed = {
        at: now(),
        task: await getRender(server).then((body) => body.task),
        group: groupState(pgid),
        tempSize: sizeOf(tempPath),
      };

      // 恢复必须继续往前走；从暂停时的帧号开始推进，不回退。
      const runStates = resumed.group.rows.map((row) => row.state);
      if (runStates.length === 0 || !runStates.every((state) => state === 'RUN')) {
        mismatch = `第 ${index + 1} 次恢复后组内状态不是全员 RUN：${JSON.stringify(resumed.group.rows)}`;
      }
      if (!still.task || !stopped.task || still.task.progress.frame !== stopped.task.progress.frame) {
        mismatch = `第 ${index + 1} 次暂停期间帧号未冻结`;
      }
      const advanced = await waitTask(server, (t) => t && t.progress && t.progress.frame > stoppedFrame, 8000, 50);
      const lastDuring = still.task.progress?.frame ?? stoppedFrame;

      result.pauseRecords.push({
        index,
        targetFrame: target,
        durationMs: spec.ms,
        recordFile,
        record,
        tempPath,
        before,
        stopSignals: [stop1, stop2],
        stopped,
        during,
        still,
        resumeSignals: [cont1, cont2],
        resumed,
        stoppedFrame,
        signalLatencyFrames: stoppedFrame - before.frame,
        frameFrozenDuringPause: lastDuring === stoppedFrame,
        afterResume: advanced.hit
          ? { hit: true, frame: advanced.task.progress.frame, waitedFrom: lastDuring }
          : { hit: false, frame: advanced.task?.progress?.frame ?? null, waitedFrom: lastDuring },
        serverStateChanges: during.map((point) => `${point.status}/${point.stage}/${point.frame}`),
        monotonic: (() => {
          const frames = during.map((point) => point.frame);
          return frames.every((value, i) => i === 0 || value >= frames[i - 1]);
        })(),
      });
      if (!advanced.hit) mismatch = `第 ${index + 1} 次暂停恢复后 8 s 内帧号没有前进`;

      if (mismatch) break;
    }

    const terminal = await waitTask(server, (t) => t && t.status !== 'running', 180000, 200);
    result.terminal = terminal.task;
    result.terminalReached = terminal.hit;
    result.timeline = timeline;
    result.statusMismatch = mismatch;

    const finalRecord = readRecordByPgid(pgid);
    result.recordAtEnd = finalRecord.record;
    result.recordFile = finalRecord.file;
    result.runsDirListing = readdirSync(path.dirname(finalRecord.file));
    result.output = { path: OUT_PATH, size: sizeOf(OUT_PATH) };
    result.serverHeartbeatAfterTerminal = await (async () => {
      const body = await getRender(server);
      return { ok: body.ok === true, taskStatus: body.task?.status ?? null };
    })();
  } finally {
    // fetch/undici 会保持 keep-alive 连接，只调 close() 服务句柄不会消失，进程会静默退出；
    // 先掐断连接，再给 close 一个上限，确保结果一定落盘。
    result.finishedAt = now();
    const closed = new Promise((resolve) => { server.close(resolve); });
    server.closeAllConnections?.();
    await Promise.race([closed, sleep(1000)]);
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = path.join(RESULTS_DIR, `${MODE}.json`);
    writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
    result.resultFile = file;
    console.log(JSON.stringify({
      mode: MODE,
      resultFile: file,
      runId: result.runId,
      pgidFrom202: result.pgidFrom202,
      record: result.recordAtStart
        ? { cliPid: result.recordAtStart.cliPid, pgid: result.recordAtStart.pgid, phase: result.recordAtStart.phase }
        : null,
      groupDuringRendering: result.groupDuringRendering?.rows ?? [],
      totalFramesFromServer: result.totalFramesFromServer ?? null,
      pauses: result.pauseRecords.map((p) => ({
        index: p.index,
        target: p.targetFrame,
        durationMs: p.durationMs,
        frameBefore: p.before.frame,
        framesDuringPause: p.still.task?.progress?.frame,
        statusDuringPause: [...new Set(p.during.map((d) => d.status))],
        stoppedStates: p.stopped.group.rows.map((r) => `${r.command}:${r.state}`),
        resumedStates: p.resumed.group.rows.map((r) => `${r.command}:${r.state}`),
        afterResumeFrame: p.afterResume.frame,
      })),
      terminal: result.terminal
        ? { status: result.terminal.status, exitCode: result.terminal.exitCode, frame: result.terminal.progress?.frame, percent: result.terminal.progress?.percent, stage: result.terminal.stage, error: result.terminal.error ?? null }
        : null,
      recordAtEnd: result.recordAtEnd ? { phase: result.recordAtEnd.phase, exit: result.recordAtEnd.exit ?? null } : null,
      statusMismatch: result.statusMismatch,
      output: result.output,
    }, null, 2));
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
