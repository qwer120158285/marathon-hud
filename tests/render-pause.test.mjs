/**
 * 暂停与恢复（#38 / ADR-0009「暂停与恢复」一节）。
 *
 * 接缝：HTTP + 真实 CLI 子进程 + 进程事实。断言只依赖 `GET /api/render` 快照、
 * 成片文件与落盘监管记录，不读服务端内部变量、不注入 spawn 桩。
 *
 * 口径：暂停必须真的冻结（帧号零前进、状态不变、不被判失败），恢复必须从原帧接续；
 * 幂等以服务端状态为准；暂停中取消必须先 `SIGCONT` 再 `SIGTERM`，否则 CLI 无法优雅清理。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { probeVideo } from '../cli/ffprobe.mjs';
import { inspectGroupStates } from '../editor/proc-inspect.mjs';
import { startEditorServer } from '../editor/serve.mjs';
import { makeVideo } from './helpers/video.mjs';
import {
  getRender, groupAlive, postCancel, postPause, postRender, postResume, readRunRecordByPgid,
  renderRoot, waitFor, waitTerminal, withServer,
} from './helpers/render-task.mjs';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** 输出目录里的临时成片残留（`*.partial-*`）。 */
const partialFiles = (dir) => readdirSync(dir).filter((name) => name.includes('.partial-'));

/** 渲染阶段且有真实帧号（stage 事件先于第一帧到达是协议内的正常顺序）。 */
async function waitRendering(server, minFrame = 0) {
  return waitFor(async () => {
    const task = (await getRender(server)).body.task;
    return task?.status === 'running' && task.stage === 'rendering'
      && Number.isInteger(task.progress?.frame) && task.progress.frame >= minFrame;
  }, { timeoutMs: 120000, intervalMs: 100 });
}

/**
 * 起服务并在退出时兜底恢复暂停。
 *
 * 断言失败时若渲染组停在 `T` 状态，CLI 的 stdio 管道永远不关，测试进程的事件循环
 * 也就永远不退出（node --test 会一直挂着）。这不是被测产品的行为，而是测试夹具的责任。
 */
async function withPausableServer(t, root, run) {
  return withServer(t, { root }, async (server) => {
    try {
      return await run(server);
    } finally {
      try {
        await fetch(`${server.url}/api/render/resume`, { method: 'POST' });
      } catch {
        // 服务已关闭时忽略：启动对账会在下次启动按记录收拾停止态的进程组。
      }
    }
  });
}

/** 读本次任务的监管记录：runId 不进 HTTP 快照，只能按对外可见的 pgid 关联磁盘事实。 */
const readRecord = (root, pgid) => readRunRecordByPgid(root, pgid);

test('暂停冻结渲染、恢复从原帧接续，暂停期间进度停滞不被判失败', { timeout: 300000 }, async (t) => {
  // 10 s 素材 = 300 帧：几百毫秒的冻结在帧号上一定看得见。
  const video = makeVideo({
    key: 'render-pause-freeze', width: 1080, height: 1920, seconds: 10, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });

  await withPausableServer(t, root, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(started.status, 202);
    assert.equal(started.body.task.paused, false, '新任务快照必须带 paused: false');
    assert.ok(await waitRendering(server, 5), '应观察到带真实帧号的渲染阶段');

    const paused = await postPause(server);
    assert.equal(paused.status, 200);
    assert.equal(paused.body.ok, true);
    assert.equal(paused.body.task.paused, true, `暂停后应带 paused: true：${JSON.stringify(paused.body.task)}`);
    assert.equal(typeof paused.body.task.pausedAt, 'string');
    assert.equal(paused.body.task.status, 'running', '暂停不是终态');
    assert.equal(paused.body.task.stage, 'rendering');

    // 连续采样：暂停期间帧号零前进、阶段与状态不变。
    const frozenA = (await getRender(server)).body.task;
    await delay(1500);
    const frozenB = (await getRender(server)).body.task;
    await delay(2000);
    const frozenC = (await getRender(server)).body.task;
    for (const frozen of [frozenB, frozenC]) {
      assert.equal(frozen.progress.frame, frozenA.progress.frame, '暂停期间不得推进帧号');
      assert.equal(frozen.progress.percent, frozenA.progress.percent, '暂停期间百分比不得变化');
      assert.equal(frozen.status, 'running', '进度停滞不得被判失败');
      assert.equal(frozen.stage, 'rendering');
      assert.equal(frozen.error, undefined);
      assert.equal(frozen.finishedAt, undefined);
      assert.equal(frozen.paused, true);
    }

    // 幂等：再点两次暂停，pausedAt 不变、帧号不变（不重复投递 SIGSTOP）。
    const againA = await postPause(server);
    const againB = await postPause(server);
    for (const response of [againA, againB]) {
      assert.equal(response.status, 200);
      assert.equal(response.body.task.pausedAt, paused.body.task.pausedAt);
      assert.equal(response.body.task.progress.frame, frozenA.progress.frame);
    }

    // 恢复：从原帧接续，帧号严格大于冻结值。
    const resumed = await postResume(server);
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.task.paused, false);
    assert.equal(typeof resumed.body.task.resumedAt, 'string');
    assert.equal(resumed.body.task.pausedAt, paused.body.task.pausedAt, '暂停时刻是历史事实，恢复不清空');

    const advanced = await waitFor(async () => {
      const task = (await getRender(server)).body.task;
      if (task === null) return false;
      return task.status !== 'running' || (task.progress?.frame ?? -1) > frozenA.progress.frame;
    }, { timeoutMs: 60000, intervalMs: 100 });
    assert.ok(advanced, '恢复后帧号应继续前进');

    // 幂等：未暂停时再调 resume 只回快照。
    const resumeAgain = await postResume(server);
    assert.equal(resumeAgain.status, 200);
    assert.equal(resumeAgain.body.task.resumedAt, resumed.body.task.resumedAt);

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success', `暂停恢复后任务应成功：${JSON.stringify(finished)}`);
    assert.equal(finished.progress.percent, 100);
    assert.equal(finished.progress.totalFrames, 300);
    assert.equal(finished.progress.frame, 299);
    assert.equal(finished.paused, false, '终态不得停留在暂停中');
    assert.ok(existsSync(path.join(root, 'out', 'final.mp4')));

    // 记录落成 finished，不因暂停留下异常现场。
    assert.equal(readRecord(root, finished.pgid).phase, 'finished');
  });
});

test('暂停恢复多次后的成片与不暂停对照一致（规格 + 整文件 SHA-256）', { timeout: 300000 }, async (t) => {
  // 6 s = 180 帧：足够在中途暂停两次，又不至于让用例拖太久。
  const video = makeVideo({
    key: 'render-pause-consistency', width: 1080, height: 1920, seconds: 6, color: '0xC71585',
  });
  const root = renderRoot(t, { video });
  const controlPath = path.join(root, 'out', 'control.mp4');
  const pausedPath = path.join(root, 'out', 'paused.mp4');

  await withPausableServer(t, root, async (server) => {
    const control = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/control.mp4',
    });
    assert.equal(control.status, 202);
    const controlTask = (await waitTerminal(server)).task;
    assert.equal(controlTask.status, 'success');

    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/paused.mp4',
    });
    assert.equal(started.status, 202);

    // 两次暂停：渲染中段与尾段各一次，覆盖「暂停点前后」的帧。
    for (const minFrame of [20, 120]) {
      assert.ok(await waitRendering(server, minFrame), `应能暂停在 ${minFrame} 帧之后`);
      const paused = await postPause(server);
      assert.equal(paused.body.task.paused, true);
      await delay(800);
      const resumed = await postResume(server);
      assert.equal(resumed.body.task.paused, false);
    }

    const pausedTask = (await waitTerminal(server)).task;
    assert.equal(pausedTask.status, 'success');
    assert.equal(pausedTask.progress.percent, 100);

    // 规格来自 ffprobe 实测（独立事实源），不是渲染器自述。
    const controlSpec = probeVideo(controlPath);
    const pausedSpec = probeVideo(pausedPath);
    assert.deepEqual(pausedSpec, controlSpec, '成片规格必须与不暂停对照一致');

    // 渲染路径不因暂停改变帧内容：整文件同 SHA-256（票 07 的实测结论）。
    assert.equal(sha256(pausedPath), sha256(controlPath), '暂停恢复后的成片应与不暂停对照逐字节相同');
  });
});

test('暂停中取消：先 SIGCONT 再 SIGTERM，取消仍能优雅收尾', { timeout: 300000 }, async (t) => {
  const SENTINEL = 'SENTINEL：上一次成功成片的字节，暂停中取消不得改写。\n';
  const video = makeVideo({
    key: 'render-pause-cancel', width: 1080, height: 1920, seconds: 10, color: '0x4682B4',
  });
  const root = renderRoot(t, { video });
  const outPath = path.join(root, 'out', 'final.mp4');
  writeFileSync(outPath, SENTINEL);

  await withPausableServer(t, root, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(started.status, 202);
    const { pgid } = started.body.task;
    assert.ok(await waitRendering(server, 5));

    const paused = await postPause(server);
    assert.equal(paused.body.task.paused, true);
    const frozenFrame = paused.body.task.progress.frame;

    const cancel = await postCancel(server);
    assert.equal(cancel.status, 200);
    const finished = (await waitTerminal(server)).task;

    assert.equal(finished.status, 'canceled', `暂停中取消应能正常取消：${JSON.stringify(finished)}`);
    assert.equal(finished.paused, false, '取消后不得停留在暂停态');
    assert.ok(finished.lastProgress.frame >= frozenFrame);
    assert.equal(groupAlive(pgid), false, '取消后不得留下渲染进程组');
    assert.deepEqual(partialFiles(path.join(root, 'out')), [], '取消后不得残留临时成片');
    assert.equal(readFileSync(outPath, 'utf8'), SENTINEL, '取消不得改动已有成片');

    // 关键证据：SIGTERM 在 3 s 等待内就生效（退化成 SIGKILL 说明 SIGCONT 没先发）。
    const record = readRecord(root, pgid);
    assert.equal(record.phase, 'aborted');
    assert.equal(record.cancel?.forcedKill, false, `暂停中取消不应退化成 SIGKILL：${JSON.stringify(record.cancel)}`);
    assert.ok(record.cancel?.clearedAfterMs < 3000, `SIGTERM 应在等待窗口内生效：${record.cancel?.clearedAfterMs}`);
  });
});

test('边界：无任务 / 已终态 / 未暂停时调恢复，都只回 200 + 当前快照', { timeout: 300000 }, async (t) => {
  const video = makeVideo({
    key: 'render-pause-edge', width: 1080, height: 1920, seconds: 1, color: '0x4682B4',
  });
  const root = renderRoot(t, { video });

  await withPausableServer(t, root, async (server) => {
    // 从来没有任务：200 + task:null，不是 404，也不投递信号。
    const nonePause = await postPause(server);
    const noneResume = await postResume(server);
    for (const response of [nonePause, noneResume]) {
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { ok: true, task: null });
    }

    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/edge.mp4',
    });
    assert.equal(started.status, 202);
    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success');

    // 已终态：只回快照，不把状态倒回 running、不补 pausedAt。
    const paused = await postPause(server);
    assert.equal(paused.status, 200);
    assert.equal(paused.body.task.status, 'success');
    assert.equal(paused.body.task.paused, false);
    assert.equal(paused.body.task.pausedAt, undefined);

    // 未暂停时恢复：200，不新增 resumedAt。
    const resumed = await postResume(server);
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.task.status, 'success');
    assert.equal(resumed.body.task.resumedAt, undefined);
    assert.equal(resumed.body.task.finishedAt, finished.finishedAt);

    // 只接受 POST：GET 拿不到暂停接口。
    const wrongMethod = await fetch(`${server.url}/api/render/pause`);
    assert.equal(wrongMethod.status, 405);
  });
});

test('服务优雅关闭时先释放暂停：渲染组不会被永久留在停止态', { timeout: 300000 }, async (t) => {
  // 3 s 素材：关闭服务后只剩「渲染自然跑完」这一条收尾路径，组必须能自己消失。
  const video = makeVideo({
    key: 'render-pause-close', width: 1080, height: 1920, seconds: 3, color: '0x8A2BE2',
  });
  const root = renderRoot(t, { video });
  const handle = await startEditorServer({ root });
  let closed = false;
  t.after(async () => {
    if (!closed) await handle.close();
  });

  try {
    const started = await postRender(handle, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(started.status, 202);
    const { pgid } = started.body.task;
    assert.ok(await waitRendering(handle, 5));

    const paused = await postPause(handle);
    assert.equal(paused.body.task.paused, true);
    const stopped = inspectGroupStates(pgid);
    assert.ok(stopped.members.some((item) => item.state === 'stop'), '暂停后组内应有停止态成员');

    await handle.close();
    closed = true;

    // 关闭时先 SIGCONT：不再有停止态成员，渲染照常跑完、进程组自己消失。
    const resumed = await waitFor(
      () => !inspectGroupStates(pgid).members.some((item) => item.state === 'stop'),
      { timeoutMs: 5000, intervalMs: 50 },
    );
    assert.ok(resumed, `关闭服务后不得留下停止态进程：${JSON.stringify(inspectGroupStates(pgid))}`);

    const gone = await waitFor(() => !groupAlive(pgid), { timeoutMs: 120000, intervalMs: 100 });
    assert.ok(gone, '释放暂停后渲染组应按既有路径收尾');
    assert.ok(existsSync(path.join(root, 'out', 'final.mp4')), '释放后渲染应正常完成并落成片');
    assert.deepEqual(partialFiles(path.join(root, 'out')), [], '不得残留临时成片');
  } finally {
    if (!closed) await handle.close();
  }
});
