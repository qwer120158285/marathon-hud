/**
 * 启动对账（#36 / ADR-0008、docs/service-supervision.md §5）。
 *
 * 服务被 SIGKILL 或崩溃时，CLI 的看门狗可能还没来得及跑，磁盘上就会留下「记录还写着 running、
 * 临时成片还在长」的残局。对账是收拾残局的那一层：**读记录 → 核对身份 → 杀残留组 → 确认消失
 * 才删临时文件**，全程幂等，且宁可留一个可诊断的孤儿也不误杀无关进程（pgid 会被复用）。
 *
 * 三重身份核对（缺一不可）：组长 pid 存活且 pid === pgid、组长启动时刻与记录相差 ≤ 3 s、
 * 组长命令行包含记录里的 `commandMatch`。任一项不通过 → 不动这组进程，记录写 `cleanup-failed`。
 */
import { existsSync, unlinkSync } from 'node:fs';
import {
  groupAlive, inspectLeader, processAlive, signalGroup, verifyLeaderIdentity, waitGroupGone,
} from './proc-inspect.mjs';
import {
  PRUNABLE_PHASES,
  RUN_RECORD_VERSION,
  SETTLED_PHASES,
  isTempOfTarget,
  listRunRecordFiles,
  readRunRecord,
  runsDirOf,
  updateRunRecord,
} from './render-runs.mjs';

/** 杀组后等待整组消失的上限：与 §5 第 5 步的 5 s 预算一致。 */
export const RECONCILE_KILL_WAIT_MS = 5000;

/**
 * 已收尾记录保留条数（§5「记录保留」）：只回收 `finished` / `reconciled`，
 * `cleanup-failed` 与解析不了的记录一律保留到人工确认。
 */
export const RUN_RECORD_RETENTION = 50;

/**
 * 删本次临时成片。只认「同目录 + 同目标名 + .partial-<pid>」这一种形态；
 * 文件名对不上就保留，交给人工判断——绝不按通配符擦目录。
 */
export function removeRunTempFile(record) {
  const tempPath = record?.tempPath;
  const targetPath = record?.targetPath;
  if (typeof tempPath !== 'string' || tempPath === '') {
    return { removed: false, reason: '记录里没有临时文件路径' };
  }
  if (!existsSync(tempPath)) return { removed: false, reason: '临时文件已不存在' };
  if (!isTempOfTarget(tempPath, targetPath)) {
    return { removed: false, reason: '临时文件名与记录的目标成片不匹配，保留待人工判断' };
  }
  try {
    unlinkSync(tempPath);
    return { removed: true };
  } catch (error) {
    return { removed: false, reason: error.message };
  }
}

/**
 * 对一条记录执行对账。返回动作证据（写回记录的 `reconcile` 字段）。
 * @returns {Promise<{ skipped?: boolean, reason?: string, phase?: string, action?: object }>}
 */
async function reconcileRecord({ file, record, currentServicePid, log }) {
  if (SETTLED_PHASES.has(record.phase)) {
    return { skipped: true, reason: `已是终态 ${record.phase}` };
  }
  if (record.version !== RUN_RECORD_VERSION) {
    return { skipped: true, reason: `记录格式版本 ${record.version} 不认识，跳过` };
  }
  // 另一个仍在运行的服务实例（或本进程自己）的记录：它自己收尾，不要抢。
  if (record.servicePid === currentServicePid || processAlive(record.servicePid)) {
    return { skipped: true, reason: `服务进程 ${record.servicePid} 仍存活，交给它自己收尾` };
  }

  const action = {
    at: new Date().toISOString(),
    pgid: record.pgid,
    groupAliveBefore: groupAlive(record.pgid),
  };

  if (action.groupAliveBefore) {
    const leader = inspectLeader(record.pgid);
    action.identity = verifyLeaderIdentity(leader, record);
    if (action.identity.ok) {
      action.kill = signalGroup(record.pgid, 'SIGKILL');
      if (action.kill.ok) {
        action.clearedAfterMs = await waitGroupGone(record.pgid, RECONCILE_KILL_WAIT_MS);
      }
    }
  }

  const groupCleared = !groupAlive(record.pgid);
  let phase;
  if (groupCleared) {
    // 进程组确认消失之后才碰临时文件：它可能还在被写。
    action.temp = removeRunTempFile(record);
    phase = 'reconciled';
  } else {
    // 组没清掉（身份对不上或信号无效）：保留临时文件与现场，绝不谎报清理成功。
    action.diagnostics = inspectLeader(record.pgid);
    if (!action.identity) {
      action.identity = { ok: false, reason: '组仍存活但身份核对未通过' };
    }
    phase = 'cleanup-failed';
  }

  const patch = { phase, reconciledAt: action.at, reconcile: action };
  try {
    updateRunRecord(file, patch);
  } catch (error) {
    action.recordWriteError = error.message;
    log(`对账：${record.runId ?? file} 记录回写失败：${error.message}`);
  }

  if (phase === 'cleanup-failed') {
    log(`对账：${record.runId ?? file} 未能收尾（${action.identity?.reason ?? '进程组仍存活'}），`
      + `已标记 cleanup-failed，临时文件保留：${record.tempPath ?? '（未记录）'}`);
  } else {
    log(`对账：${record.runId ?? file} pgid=${record.pgid} 清理完成`
      + `（组存活=${action.groupAliveBefore}，临时文件=${action.temp?.removed ? '已删除' : action.temp?.reason ?? '无需删除'}）`);
  }
  return { phase, action };
}

/**
 * 回收过期的已收尾记录：`runId` 以时间开头，文件名排序即时间序，删最旧的到只剩 `keep` 条。
 *
 * 只回收 `PRUNABLE_PHASES`（`finished` / `reconciled`）；解析不了、`failed` / `aborted` /
 * `cleanup-failed` 一律不碰——它们都可能是诊断资产。
 */
function pruneSettledRecords(runsDir, keep) {
  const prunable = [];
  for (const file of listRunRecordFiles(runsDir)) {
    try {
      const { phase } = readRunRecord(file);
      if (PRUNABLE_PHASES.has(phase)) prunable.push(file);
    } catch {
      // 坏记录：保留待人工判断。
    }
  }

  let pruned = 0;
  for (const file of prunable.slice(0, Math.max(0, prunable.length - keep))) {
    try {
      unlinkSync(file);
      pruned += 1;
    } catch {
      // 删不掉就留着，不影响对账结论。
    }
  }
  return pruned;
}

/**
 * 扫描并处理一个文档根下的全部监管记录。逐条独立处理：一条失败不影响其余。
 *
 * @param {{ root: string, currentServicePid?: number, currentServiceStartedAt?: string,
 *           log?: (message: string) => void }} options
 * @returns {Promise<{ runsDir: string, scanned: number, reconciled: number,
 *                     cleanupFailed: number, skipped: number, pruned: number,
 *                     actions: object[] }>}
 */
export async function reconcileRuns({
  root,
  currentServicePid = process.pid,
  currentServiceStartedAt = undefined,
  log = (message) => { console.error(message); },
}) {
  const runsDir = runsDirOf(root);
  const files = listRunRecordFiles(runsDir);
  const actions = [];
  let reconciled = 0;
  let cleanupFailed = 0;
  let skipped = 0;

  for (const file of files) {
    let record;
    try {
      record = readRunRecord(file);
    } catch (error) {
      skipped += 1;
      actions.push({ file, skipped: true, reason: `记录不是合法 JSON：${error.message}` });
      log(`对账：跳过 ${file}（不是合法 JSON：${error.message}）`);
      continue;
    }

    // 同一代服务留下的记录（本进程启动时刻一致）一定不可能是「上一代服务的残局」，
    // 但为了不误杀仍在跑的任务，仍然按 servicePid 判断，只额外把启动时刻写进证据。
    const result = await reconcileRecord({
      file, record, currentServicePid, log,
    }).catch((error) => ({ phase: 'cleanup-failed', error }));
    if (result.skipped) {
      skipped += 1;
      actions.push({ file, skipped: true, reason: result.reason });
      continue;
    }
    if (result.phase === 'cleanup-failed') cleanupFailed += 1;
    else reconciled += 1;
    actions.push({ file, ...result });
  }

  return {
    runsDir,
    serviceStartedAt: currentServiceStartedAt,
    scanned: files.length,
    reconciled,
    cleanupFailed,
    skipped,
    pruned: pruneSettledRecords(runsDir, RUN_RECORD_RETENTION),
    actions,
  };
}
