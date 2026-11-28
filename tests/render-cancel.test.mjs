/**
 * 取消渲染任务（#36 / ADR-0009 取消一节、docs/service-supervision.md §4、§6）。
 *
 * 接缝：HTTP + 文件系统事实 + 真实进程。不注入 spawn 桩、不读服务端内部任务变量——
 * 断言只依赖 `GET /api/render` 的快照、输出目录里的文件与落盘记录。
 *
 * 口径（Q32）：SIGTERM 整组 → 等待 → 超时 SIGKILL → 确认整组退出 → 删本次临时文件 →
 * 才把状态置 canceled；已有成片一个字节都不动；清理失败要显式 failure，不谎报取消完成。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { makeVideo } from './helpers/video.mjs';
import {
  getRender, groupAlive, postCancel, postRender, renderRoot, waitFor, waitTerminal, withServer,
} from './helpers/render-task.mjs';

/** 上一版成片的替代物：逐字节比对，任何取消路径都不得改动它。 */
const SENTINEL = 'SENTINEL：上一次成功成片的字节，取消不得改写。\n';

/** 输出目录里的临时成片残留（`*.partial-*`）。 */
function partialFiles(dir) {
  return readdirSync(dir).filter((name) => name.includes('.partial-'));
}

/** 轮询到任务进入某个阶段（渲染阶段才有真实帧进度，取消要在这之后才有意义）。 */
async function waitStage(server, stage, timeoutMs = 120000) {
  const reached = await waitFor(async () => {
    const task = (await getRender(server)).body.task;
    return task?.status === 'running' && task.stage === stage;
  }, { timeoutMs, intervalMs: 100 });
  return reached;
}

test('取消：SIGTERM 整组 → 确认退出 → 清理临时产物 → 才进 canceled，已有成片不变', { timeout: 300000 }, async (t) => {
  // 10 s 素材 = 300 帧，足够在渲染中途取消，而不是被「刚好跑完」蒙混过去。
  const video = makeVideo({
    key: 'render-cancel-portrait-10s', width: 1080, height: 1920, seconds: 10, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  const outPath = path.join(root, 'out', 'final.mp4');
  writeFileSync(outPath, SENTINEL);

  await withServer(t, { root }, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(started.status, 202);
    const { runId, pgid } = started.body.task;
    assert.equal(typeof pgid, 'number');

    // 等到「渲染阶段且有真实帧号」：stage 事件先于第一帧 progress 到达是协议内的正常顺序，
    // 取消要发生在真正出帧之后，这条断言才代表「中途取消」。
    const rendering = await waitFor(async () => {
      const task = (await getRender(server)).body.task;
      return task?.status === 'running' && task.stage === 'rendering'
        && Number.isInteger(task.progress?.frame);
    }, { timeoutMs: 120000, intervalMs: 100 });
    assert.ok(rendering, '10 s 素材应能观察到带真实帧号的渲染阶段');

    // 取消：返回当前快照（仍在 running，但带 cancelRequestedAt），信号在后台按顺序执行。
    const cancel = await postCancel(server);
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.ok, true);
    assert.equal(cancel.body.task.status, 'running');
    assert.ok(cancel.body.task.cancelRequestedAt, '取消请求应立刻落在任务快照上');

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'canceled', `取消后应为 canceled：${JSON.stringify(finished)}`);
    assert.ok(finished.canceledAt, '取消终态应有 canceledAt');
    assert.ok(finished.finishedAt, '取消终态应有结束时间');
    assert.ok(Number.isInteger(finished.lastProgress?.frame), '应保留最后进度快照');
    assert.ok(finished.lastProgress.frame < 300, `取消时不该已渲染完 300 帧：${finished.lastProgress.frame}`);
    assert.ok(
      finished.progress.percent === null || finished.progress.percent < 100,
      `取消任务的百分比不得是 100：${JSON.stringify(finished.progress)}`,
    );

    // 进程组确实没了、临时产物清干净、已有成片逐字节不变。
    assert.equal(groupAlive(pgid), false, '取消后不得留下渲染进程组');
    assert.deepEqual(partialFiles(path.join(root, 'out')), [], '取消后不得残留临时成片');
    assert.equal(readFileSync(outPath, 'utf8'), SENTINEL, '取消不得改动已有成片');

    // 记录落成 aborted，不留 running 残局。
    const record = JSON.parse(readFileSync(
      path.join(root, 'out/.render-state/runs', `${runId}.json`),
      'utf8',
    ));
    assert.equal(record.phase, 'aborted');
    assert.ok(record.finishedAt);

    // 重复取消：幂等，状态不倒退、canceledAt 不变，永不 4xx/5xx。
    const again1 = await postCancel(server);
    const again2 = await postCancel(server);
    for (const response of [again1, again2]) {
      assert.equal(response.status, 200);
      assert.equal(response.body.task.status, 'canceled');
      assert.equal(response.body.task.canceledAt, finished.canceledAt);
      assert.equal(response.body.task.lastProgress.frame, finished.lastProgress.frame);
    }

    // 取消后可以立即开新任务：单例槽位已释放（不是被卡在 running）。
    const restart = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/after-cancel.mp4',
    });
    assert.equal(restart.status, 202, '取消完成后应能启动新任务');
    await waitTerminal(server);
  });
});

test('取消的终态边界：无任务、任务成功后都只返回 200 + 当前状态，不投递信号', { timeout: 300000 }, async (t) => {
  const video = makeVideo({
    key: 'render-cancel-edge', width: 1080, height: 1920, seconds: 1, color: '0x4682B4',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    // 从来没有任务：200 + task:null，不是 404。
    const none = await postCancel(server);
    assert.equal(none.status, 200);
    assert.deepEqual(none.body, { ok: true, task: null });

    // 跑完一个小任务，再取消：状态仍是 success，不许被改成 canceled。
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/edge.mp4',
    });
    assert.equal(started.status, 202);
    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success');

    const cancel = await postCancel(server);
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.task.status, 'success');
    assert.equal(cancel.body.task.canceledAt, undefined);
    assert.equal(cancel.body.task.finishedAt, finished.finishedAt);
    assert.ok(existsSync(path.join(root, 'out', 'edge.mp4')));
  });
});

test('取消期间清理失败：进 failure 而不是谎报 canceled，临时产物位置保留可诊断', { timeout: 300000 }, async (t) => {
  const video = makeVideo({
    key: 'render-cancel-cleanup-fail', width: 1080, height: 1920, seconds: 10, color: '0x8A2BE2',
  });
  const root = renderRoot(t, { video });
  const outDir = path.join(root, 'out');
  const outPath = path.join(outDir, 'final.mp4');
  writeFileSync(outPath, SENTINEL);

  await withServer(t, { root }, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(started.status, 202);
    const { pgid } = started.body.task;
    assert.ok(await waitStage(server, 'rendering'));

    // 构造「临时路径删不掉」：CLI/FFmpeg 已经打开了临时文件，这里把路径换成非空目录。
    // 已打开的文件描述符仍指向被 unlink 的 inode（渲染不受影响），但取消时的清理必然失败。
    const tempPath = path.join(outDir, `.final.mp4.partial-${pgid}`);
    const tempSeen = await waitFor(() => existsSync(tempPath), { timeoutMs: 120000, intervalMs: 50 });
    assert.ok(tempSeen, `渲染中应存在临时成片：${tempPath}`);
    unlinkSync(tempPath);
    mkdirSync(tempPath);
    writeFileSync(path.join(tempPath, 'occupied.txt'), '占用临时路径，模拟清理失败\n');

    const cancel = await postCancel(server);
    assert.equal(cancel.status, 200);

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'failure', `清理失败不得谎报取消完成：${JSON.stringify(finished)}`);
    assert.match(finished.error, /清理失败/);
    assert.match(finished.error, /partial/);
    assert.equal(groupAlive(pgid), false, '渲染进程本身仍应被终止');
    assert.equal(readFileSync(outPath, 'utf8'), SENTINEL, '清理失败也不得动已有成片');
    // 清理失败的现场保留：那个目录还在，错误里给了路径。
    assert.ok(existsSync(tempPath), '删不掉的临时产物应保留现场');
    assert.ok(finished.lastProgress, '清理失败也要保留最后进度快照');
    assert.ok(typeof finished.logs === 'string' && finished.logs.length > 0, '应保留 stderr 日志');
  });
});
