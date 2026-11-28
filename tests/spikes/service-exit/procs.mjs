/** 独立验证用：进程组存活探测与 libproc 快照（npm 零依赖，只用 Node 内置模块）。 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROCSTATE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'procstate.py');

/**
 * 进程组是否还有成员。`kill(-pgid, 0)` 只做权限/存在性检查、不投递信号；
 * EPERM 表示组还在（只是不属于当前用户），ESRCH 才是全部消失。
 */
export function groupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** libproc 快照：pid / ppid / pgid / 状态 / 命令名 / 启动时刻。 */
export function snapshotGroup(pgid) {
  try {
    const text = execFileSync('python3', [PROCSTATE, String(pgid)], { encoding: 'utf8' });
    return JSON.parse(text);
  } catch (error) {
    return { pgid, count: 0, rows: [], error: error.message };
  }
}

export function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** 轮询等待进程组消失；返回耗时毫秒，超时返回 null。 */
export async function waitGroupGone(pgid, timeoutMs, intervalMs = 100) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    if (!groupAlive(pgid)) return Date.now() - startedAt;
    await sleep(intervalMs);
  }
  return null;
}

export function killGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

/**
 * PGID 复用防护：成员里必须有组长本进程，且组长启动时刻与记录一致（±3 s 容忍时钟取整）。
 * 只用「pid 还活着」判断会误杀重启后恰好复用同一 PGID 的新任务。
 */
export function groupMatchesRecord(snapshot, record, toleranceMs = 3000) {
  const leader = snapshot.rows.find((row) => row.pid === record.pgid);
  if (!leader) return { ok: false, reason: '进程组组长不在成员快照中（PGID 已被复用或快照不完整）' };
  if (!leader.startedAt) return { ok: false, reason: '无法取得组长启动时刻，拒绝按猜测清理' };
  const recorded = Date.parse(record.startedAt);
  const observed = Date.parse(leader.startedAt);
  const deltaMs = Math.abs(observed - recorded);
  if (!Number.isFinite(recorded) || deltaMs > toleranceMs) {
    return { ok: false, reason: `组长启动时刻与记录相差 ${deltaMs} ms，判定为 PGID 复用` };
  }
  return { ok: true, command: leader.command, deltaMs };
}
