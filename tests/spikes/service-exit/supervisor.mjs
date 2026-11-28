/**
 * 独立验证用：候选 B「独立 supervisor 进程」原型。不属于产品代码。
 *
 * 由服务以 `detached: true` 启动（自成进程组，不在 CLI 的组里），因此服务被 SIGKILL 后
 * 它仍然存活。它只盯「服务进程是否还活着」：服务没了就杀掉 CLI 进程组、删临时文件、
 * 把落盘记录改成终态。supervisor 自己退出时不需要任何 exit 钩子参与兜底逻辑。
 */
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { readRecord, tempNameMatchesTarget, writeRecord } from './record.mjs';
import { groupMatchesRecord, killGroup, snapshotGroup, waitGroupGone } from './procs.mjs';

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

const recordPath = arg('--record');
const servicePid = Number(arg('--service-pid'));
const reportPath = arg('--report');
const intervalMs = Number(arg('--interval', '200'));
const maxLifetimeMs = Number(arg('--max-lifetime-ms', String(10 * 60 * 1000)));
const startedAt = Date.now();

function writeReport(payload) {
  if (!reportPath) return;
  try {
    writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    // 报告写不进去不能让 supervisor 变成僵尸进程；调用方会从记录里看出缺失。
  }
}

function serviceAlive() {
  try {
    process.kill(servicePid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function removeTemp(record) {
  const temp = record.tempPath;
  if (typeof temp !== 'string' || !existsSync(temp)) return { removed: false, reason: '临时文件不存在' };
  // 只删本任务记录里「目标名.partial-<pid>.<扩展名>」形态，绝不按通配符擦目录。
  if (!tempNameMatchesTarget(temp, record.targetPath)) {
    return { removed: false, reason: '临时文件名与记录的目标名不匹配，保留待人工判断' };
  }
  try {
    unlinkSync(temp);
    return { removed: true };
  } catch (error) {
    return { removed: false, reason: error.message };
  }
}

async function handleServiceGone() {
  let record;
  try {
    record = readRecord(recordPath);
  } catch (error) {
    writeReport({ role: 'supervisor', error: `记录不可读：${error.message}`, detectedAfterMs: Date.now() - startedAt });
    process.exit(1);
  }
  if (record.phase !== 'running') {
    writeReport({ role: 'supervisor', skipped: true, reason: `记录已是 ${record.phase}`, detectedAfterMs: Date.now() - startedAt });
    process.exit(0);
  }

  const membersBefore = snapshotGroup(record.pgid);
  const identity = groupMatchesRecord(membersBefore, record);
  const kill = identity.ok ? killGroup(record.pgid, 'SIGKILL') : { ok: false, reason: identity.reason };
  const clearedAfterMs = identity.ok ? await waitGroupGone(record.pgid, 5000) : null;
  const temp = identity.ok ? removeTemp(record) : { removed: false, reason: '进程组未确认终止，保留临时文件' };

  record.phase = identity.ok && clearedAfterMs !== null ? 'aborted' : 'cleanup-failed';
  record.abortedAt = new Date().toISOString();
  record.supervisor = {
    pid: process.pid,
    detectedAfterMs: Date.now() - startedAt,
    membersBefore: membersBefore.rows.map((row) => ({ pid: row.pid, command: row.command, state: row.state })),
    identity,
    kill,
    clearedAfterMs,
    temp,
  };
  try {
    writeRecord(recordPath, record);
  } catch (error) {
    writeReport({ role: 'supervisor', error: `记录回写失败：${error.message}` });
  }

  writeReport({ role: 'supervisor', fired: true, ...record.supervisor });
  process.exit(0);
}

const timer = setInterval(() => {
  if (!serviceAlive()) {
    clearInterval(timer);
    handleServiceGone().catch((error) => {
      writeReport({ role: 'supervisor', error: error.message });
      process.exit(1);
    });
    return;
  }
  if (Date.now() - startedAt > maxLifetimeMs) {
    clearInterval(timer);
    writeReport({ role: 'supervisor', skipped: true, reason: '超过最长监视时长，supervisor 自行退出' });
    process.exit(0);
  }
}, intervalMs);

// 首轮先确认一次，避免服务在 supervisor 启动前就已死亡。
if (!serviceAlive()) {
  clearInterval(timer);
  await handleServiceGone();
}
