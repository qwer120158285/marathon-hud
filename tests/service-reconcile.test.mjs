/**
 * 服务启动对账（#36 / ADR-0008、docs/service-supervision.md §5）。
 *
 * 接缝：真实进程组（`sleep`）+ 真实落盘记录 + HTTP。断言只依赖外部事实：
 * 进程组还在不在（`kill(-pgid, 0)`）、临时文件还在不在、记录被改成了什么。
 *
 * 为什么记录由 `writeRunRecord` 写：记录是**磁盘契约**，测试要造的是「上一代服务留下的残局」，
 * 用产品里的写入函数造出来的才是同一种形状；这不注入任何服务端内部状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { RUN_RECORD_VERSION, runRecordPathOf, writeRunRecord } from '../editor/render-runs.mjs';
import { parsePsLeaderOutput } from '../editor/proc-inspect.mjs';
import { groupAlive, postRender, renderRoot, waitFor, withServer } from './helpers/render-task.mjs';

/** 造一个「上一代服务」的残留进程组：detached 后它就是自己的组长（pid === pgid）。 */
function spawnLeftoverGroup(t, command = 'sleep', args = ['60']) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  t.after(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已经没了 */ }
  });
  return child.pid;
}

/** 一条「上一代服务没来得及收尾」的记录：phase 停在 running，服务进程已死。 */
function leftoverRecord(root, {
  runId, pgid, startedAt = new Date().toISOString(), commandMatch,
}) {
  const targetPath = path.join(root, 'out', 'final.mp4');
  const tempPath = path.join(root, 'out', `.final.mp4.partial-${pgid}`);
  writeFileSync(tempPath, 'PARTIAL：未完成的临时成片\n');
  writeRunRecord(runRecordPathOf(root, runId), {
    version: RUN_RECORD_VERSION,
    runId,
    phase: 'running',
    // 上一代服务已经死了：用一个绝不会存活的 pid，避免对账把我们自己当成「仍活着的服务」。
    servicePid: 2147483647,
    serviceStartedAt: new Date(Date.now() - 60000).toISOString(),
    cliPid: pgid,
    pgid,
    startedAt,
    commandMatch,
    projectPath: path.join(root, 'project.json'),
    preset: 'douyin-portrait',
    targetPath,
    tempPath,
  });
  return { targetPath, tempPath, recordPath: runRecordPathOf(root, runId) };
}

/** 第一个 POST 会触发对账；用一个最小请求体（422 即可），不真出片。 */
const triggerReconcile = (server) => postRender(server, { project: 'project.json' });

test('启动对账：身份核对通过即杀残留组，确认消失后才删临时文件', { timeout: 60000 }, async (t) => {
  const root = renderRoot(t);
  const pgid = spawnLeftoverGroup(t);
  const { tempPath, recordPath, targetPath } = leftoverRecord(root, {
    runId: 'run-leftover-match',
    pgid,
    // 记录的是 sleep 的真实命令行（组长 argv 就是 `sleep 60`）。
    commandMatch: 'sleep 60',
  });
  assert.ok(groupAlive(pgid));

  await withServer(t, { root }, async (server) => {
    const response = await triggerReconcile(server);
    assert.equal(response.status, 422);

    const gone = await waitFor(() => !groupAlive(pgid), { timeoutMs: 5000, intervalMs: 50 });
    assert.ok(gone, `残留进程组 ${pgid} 未被清理`);
    assert.equal(existsSync(tempPath), false, '确认进程组消失后应删掉本次临时成片');
    assert.equal(existsSync(targetPath), false, '对账不得创建成片');

    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.equal(record.phase, 'reconciled');
    assert.ok(record.reconciledAt);
    assert.equal(record.reconcile.groupAliveBefore, true);
    assert.equal(record.reconcile.identity.ok, true);
    assert.equal(record.reconcile.temp.removed, true);
  });
});

test('启动对账：命令行对不上（pgid 被复用）时不杀进程，记录写 cleanup-failed 并保留现场', { timeout: 60000 }, async (t) => {
  const root = renderRoot(t);
  const pgid = spawnLeftoverGroup(t);
  const { tempPath, recordPath } = leftoverRecord(root, {
    runId: 'run-leftover-mismatch',
    pgid,
    // 记录说这是渲染 CLI，但组里其实是 sleep：判为 pgid 复用，绝不按猜测清理。
    commandMatch: path.join('cli', 'render.mjs'),
  });

  await withServer(t, { root }, async (server) => {
    const response = await triggerReconcile(server);
    assert.equal(response.status, 422);

    const recorded = await waitFor(() => {
      try {
        return JSON.parse(readFileSync(recordPath, 'utf8')).phase === 'cleanup-failed';
      } catch {
        return false;
      }
    }, { timeoutMs: 5000, intervalMs: 50 });
    assert.ok(recorded, '对账应在记录里留下 cleanup-failed');

    assert.ok(groupAlive(pgid), '身份对不上时不得杀掉该进程组');
    assert.ok(existsSync(tempPath), '组还在跑，临时文件必须保留（它可能还在被写）');

    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    assert.equal(record.reconcile.identity.ok, false);
    assert.match(record.reconcile.identity.reason, /命令行|复用|不符/);
    assert.equal(record.reconcile.temp, undefined, '没确认消失就不该尝试删文件');

    // 临时文件内容保持原样：对账没动它。
    assert.match(readFileSync(tempPath, 'utf8'), /PARTIAL/);
    assert.ok(statSync(tempPath).size > 0);
  });
});

test('启动对账幂等：已终态的记录不再处理，重复触发也不杀进程、不改记录', { timeout: 60000 }, async (t) => {
  const root = renderRoot(t);
  const pgid = spawnLeftoverGroup(t);
  const { recordPath, tempPath } = leftoverRecord(root, {
    runId: 'run-leftover-settled',
    pgid,
    commandMatch: 'sleep 60',
  });
  // 手工改成终态：这才是「上一次正常完成」的记录，哪怕进程组（被复用的）还活着也不能碰。
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  writeRunRecord(recordPath, { ...record, phase: 'finished', finishedAt: new Date().toISOString() });

  await withServer(t, { root }, async (server) => {
    await triggerReconcile(server);
    await triggerReconcile(server);

    assert.ok(groupAlive(pgid), '终态记录代表的任务早已结束，不得据此杀进程');
    assert.ok(existsSync(tempPath));
    assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).phase, 'finished');
  });
});

test('对账前的记录解析：非法 JSON 只跳过不中断其余记录', { timeout: 60000 }, async (t) => {
  const root = renderRoot(t);
  const pgid = spawnLeftoverGroup(t);
  const { recordPath, tempPath } = leftoverRecord(root, {
    runId: 'run-leftover-with-garbage',
    pgid,
    commandMatch: 'sleep 60',
  });
  writeFileSync(path.join(path.dirname(recordPath), 'run-broken.json'), '{ 这不是 JSON');

  await withServer(t, { root }, async (server) => {
    await triggerReconcile(server);

    const gone = await waitFor(() => !groupAlive(pgid), { timeoutMs: 5000, intervalMs: 50 });
    assert.ok(gone, '一条坏记录不应妨碍其余记录的对账');
    assert.equal(existsSync(tempPath), false);
    assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).phase, 'reconciled');
    // 坏记录原样保留，留给人看。
    assert.match(readFileSync(path.join(path.dirname(recordPath), 'run-broken.json'), 'utf8'), /不是 JSON/);
  });
});

test('ps 输出解析：lstart 五段之后整行都是命令行（含空格与参数）', () => {
  const parsed = parsePsLeaderOutput(
    '  51234   51234 Fri Nov 28 06:30:56 2026 /usr/local/bin/node /repo/cli/render.mjs --progress --out /repo/out/final.mp4\n',
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.pid, 51234);
  assert.equal(parsed.pgid, 51234);
  assert.ok(!Number.isNaN(Date.parse(parsed.startedAt)));
  assert.match(parsed.commandLine, /cli\/render\.mjs --progress/);
  assert.equal(parsePsLeaderOutput('').ok, false);
  assert.equal(parsePsLeaderOutput('garbage line').ok, false);
});
