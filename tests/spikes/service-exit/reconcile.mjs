/**
 * 独立验证用：候选 C / 重启对账原型（服务启动时调用）。不属于产品代码。
 *
 * 算法（也是产品口径的原型）：
 * 1. 扫 `out/.render-state/runs/*.json`；
 * 2. 跳过已是终态（finished / aborted / reconciled）；跳过 servicePid 仍存活的记录
 *    （那可能是另一个仍在运行的服务实例）；
 * 3. 进程组还活着时，先做「组长 pid + 启动时刻」身份核对，核对通过才 SIGKILL 整组，
 *    再轮询确认整组消失；
 * 4. 只删除记录里的 `<目标名>.partial-<pid>` 临时文件；
 * 5. 组没清掉 → 记录写 `cleanup-failed` 并保留临时文件与全部现场，不谎报成功。
 */
import { existsSync, unlinkSync } from 'node:fs';
import { listRecordFiles, readRecord, SETTLED_PHASES, tempNameMatchesTarget, writeRecord } from './record.mjs';
import { groupAlive, groupMatchesRecord, killGroup, snapshotGroup, waitGroupGone } from './procs.mjs';

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function removeTemp(record) {
  const temp = record.tempPath;
  if (typeof temp !== 'string' || !existsSync(temp)) return { removed: false, reason: '临时文件不存在' };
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

export async function reconcile({ recordDir, currentServicePid = process.pid, log = () => {} }) {
  const actions = [];
  const files = listRecordFiles(recordDir);
  for (const file of files) {
    let record;
    try {
      record = readRecord(file);
    } catch (error) {
      actions.push({ file, skipped: true, reason: `记录不是合法 JSON：${error.message}` });
      continue;
    }
    if (SETTLED_PHASES.has(record.phase)) {
      actions.push({ file, skipped: true, reason: `已是终态 ${record.phase}` });
      continue;
    }
    if (record.servicePid === currentServicePid || processAlive(record.servicePid)) {
      actions.push({ file, skipped: true, reason: `服务进程 ${record.servicePid} 仍存活，交给它自己收尾` });
      continue;
    }

    const action = { file, runId: record.runId, pgid: record.pgid, groupAliveBefore: groupAlive(record.pgid) };
    if (action.groupAliveBefore) {
      const membersBefore = snapshotGroup(record.pgid);
      action.membersBefore = membersBefore.rows.map((row) => ({ pid: row.pid, command: row.command, state: row.state }));
      const identity = groupMatchesRecord(membersBefore, record);
      action.identity = identity;
      if (identity.ok) {
        action.kill = killGroup(record.pgid, 'SIGKILL');
        if (action.kill.ok) {
          action.clearedAfterMs = await waitGroupGone(record.pgid, 5000);
        }
      } else {
        // 不能确认这组是不是当初那组，就不动它；保留记录，等人工处理。
        action.kill = { ok: false, reason: identity.reason };
      }
    }
    const groupCleared = !groupAlive(record.pgid);
    if (groupCleared) {
      action.temp = removeTemp(record);
      record.phase = 'reconciled';
    } else {
      action.diagnostics = snapshotGroup(record.pgid);
      record.phase = 'cleanup-failed';
    }
    record.reconciledAt = new Date().toISOString();
    record.reconcile = action;
    try {
      writeRecord(file, record);
    } catch (error) {
      action.recordWriteError = error.message;
    }
    actions.push(action);
    log(`对账：${record.runId} pgid=${record.pgid} 组存活=${action.groupAliveBefore} → ${record.phase}`);
  }
  return {
    scanned: files.length,
    reconciled: actions.filter((item) => item.groupAliveBefore !== undefined).length,
    cleanupFailed: actions.filter((item) => item.membersBefore !== undefined && item.kill?.ok !== true).length,
    actions,
  };
}
