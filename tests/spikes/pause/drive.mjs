// 独立暂停验证驱动器：不属于产品代码，仅用于本次技术验证。
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SPIKE = process.env.SPIKE_DIR || path.dirname(fileURLToPath(import.meta.url));
const MODE = process.env.SPIKE_MODE;
const OUT_NAME = process.env.SPIKE_OUT;
const PAUSES = JSON.parse(process.env.SPIKE_PAUSES || '[]');
const TOTAL = Number(process.env.SPIKE_TOTAL);

const outPath = path.join(SPIKE, 'out', OUT_NAME);
const child = spawn(process.execPath, [
  path.join(SPIKE, 'cli/render.mjs'),
  '--project', path.join(SPIKE, 'project.json'),
  '--preset', 'douyin-portrait',
  '--out', outPath,
], { cwd: SPIKE, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });

const pgid = child.pid;
const events = [];
const plainLogs = [];
let stderr = '';
let buffer = '';

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { /* 普通日志 */ }
    if (parsed && parsed.version === 1 && parsed.type === 'progress') {
      events.push({ frame: parsed.frame, totalFrames: parsed.totalFrames, at: new Date().toISOString() });
    } else {
      plainLogs.push(line);
    }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => { stderr += chunk; });

const snapshots = [];
const pauseRecords = [];
let exitDone = false;
let monitorError = null;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function fileSize() {
  try { return statSync(outPath).size; } catch { return null; }
}
function snapshot(tag) {
  let text;
  try {
    text = execFileSync('python3', [path.join(SPIKE, 'procstate.py'), String(pgid)], { encoding: 'utf8' });
  } catch (error) {
    text = `PROC_ERROR: ${error.message}`;
  }
  const record = { tag, at: new Date().toISOString(), text };
  snapshots.push(record);
  return text;
}

let resolveExit;
const exitPromise = new Promise((resolve) => { resolveExit = resolve; });
child.on('close', (code, signal) => resolveExit({ code, signal }));

async function monitor() {
  for (let i = 0; i < PAUSES.length; i += 1) {
    const spec = PAUSES[i];
    const target = Math.floor(TOTAL * spec.at);
    while (events.length === 0 || events[events.length - 1].frame < target) {
      if (exitDone) throw new Error(`子进程在暂停点 ${i} 之前退出`);
      await sleep(20);
    }
    const before = {
      eventCount: events.length,
      lastFrame: events[events.length - 1].frame,
      size: fileSize(),
    };
    process.kill(-pgid, 'SIGSTOP');
    await sleep(200);
    const stopText = snapshot(`stop-${i}`);
    const settle = {
      eventCount: events.length,
      lastFrame: events[events.length - 1].frame,
      size: fileSize(),
    };
    await sleep(spec.ms);
    const during = {
      eventCount: events.length,
      lastFrame: events[events.length - 1].frame,
      size: fileSize(),
    };
    const stillText = snapshot(`still-${i}`);
    process.kill(-pgid, 'SIGCONT');
    await sleep(200);
    const resumeText = snapshot(`resume-${i}`);
    pauseRecords.push({
      index: i,
      targetFrame: target,
      durationMs: spec.ms,
      before,
      settle,
      during,
      eventsDuringPause: during.eventCount - settle.eventCount,
      sizeGrowthBytes: (during.size ?? 0) - (settle.size ?? 0),
      stopText,
      stillText,
      resumeText,
    });
  }
}

const monitorPromise = MODE === 'paused'
  ? monitor().catch((error) => { monitorError = error.message; })
  : Promise.resolve();

const exit = await exitPromise;
exitDone = true;
await monitorPromise;

const frames = events.map((event) => event.frame);
const gaps = [];
const duplicates = [];
for (let i = 1; i < frames.length; i += 1) {
  if (frames[i] === frames[i - 1]) duplicates.push(frames[i]);
  else if (frames[i] !== frames[i - 1] + 1) gaps.push([frames[i - 1], frames[i]]);
}

const result = {
  mode: MODE,
  pgid,
  outPath,
  totalFrames: TOTAL,
  exit,
  monitorError,
  eventCount: events.length,
  firstFrame: frames[0] ?? null,
  lastFrame: frames[frames.length - 1] ?? null,
  gaps,
  duplicates,
  pauseRecords,
  snapshots,
  plainLogs: plainLogs.slice(-30),
  stderrTail: stderr.slice(-2000),
  events,
};
writeFileSync(path.join(SPIKE, 'results', `${MODE}.json`), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({
  mode: MODE, pgid, exit, eventCount: events.length,
  firstFrame: result.firstFrame, lastFrame: result.lastFrame,
  gapCount: gaps.length, duplicateCount: duplicates.length,
  pauseRecords: pauseRecords.map((r) => ({
    index: r.index, target: r.targetFrame, durationMs: r.durationMs,
    lastFrameBefore: r.before.lastFrame, eventsDuringPause: r.eventsDuringPause,
    sizeGrowthBytes: r.sizeGrowthBytes,
  })),
  monitorError,
}, null, 2));
