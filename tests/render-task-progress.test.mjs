/**
 * 渲染任务进度通道的 HTTP 接缝测试（#25）：进程内 HTTP 服务 + 真实 CLI 子进程。
 *
 * 只断言外部可见行为：GET /api/render 上的可选 progress 快照、三态不变、
 * 临时进度目录按任务清理，以及新任务不继承上一次渲染的 done 快照。
 * 与 render-task.test.mjs 分文件，避免真实出片总时长撞上 `--test-timeout`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';

import { startEditorServer } from '../editor/serve.mjs';
import {
  OUT_BASE,
  assertProgressSnapshot,
  getRender,
  postRender,
  progressTempDirs,
  renderRoot,
  waitTerminal,
  withServer,
} from './helpers/render-task.mjs';
import { makeVideo } from './helpers/video.mjs';

test('任务携带可选 progress 快照：服务端取值单调不减，成功为 done/100，临时进度文件按任务清理', { timeout: 180000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-progress', width: 1080, height: 1920, seconds: 3, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  let progressRoot;

  await withServer(t, { root }, async (server, context) => {
    progressRoot = context.progressRoot;
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/progress.mp4',
    });
    assert.equal(started.status, 202);
    assert.equal('progress' in started.body.task, false, '刚启动的任务不该带任何旧进度快照');

    const observations = [];
    const deadline = Date.now() + 150000;
    let latest = null;
    while (Date.now() < deadline) {
      latest = (await getRender(server)).body.task;
      if (latest?.progress) observations.push({ status: latest.status, snapshot: latest.progress });
      if (latest !== null && latest.status !== 'running') break;
      await new Promise((resolve) => { setTimeout(resolve, 60); });
    }

    assert.equal(latest.status, 'success', `任务未成功结束：${JSON.stringify(latest)}`);
    assert.equal(latest.exitCode, 0);
    assert.ok(
      observations.some((entry) => entry.status === 'running'),
      '轮询应在运行中读到至少一份进度快照（进度字段不是只在终态才出现）',
    );

    let previousPct = -1;
    for (const { status, snapshot } of observations) {
      assertProgressSnapshot(snapshot, `status=${status}`);
      assert.ok(
        snapshot.overallPct >= previousPct,
        `服务端返回的 overallPct 不得倒退：${previousPct} → ${snapshot.overallPct}`,
      );
      previousPct = snapshot.overallPct;
      if (status === 'running') {
        assert.ok(
          snapshot.overallPct < 100 || snapshot.stage === 'done',
          `运行中不得提前展示 100%（只有 done 事件可以）：${JSON.stringify(snapshot)}`,
        );
      }
    }

    assert.equal(latest.progress?.stage, 'done');
    assert.equal(latest.progress?.overallPct, 100);
    assert.equal(latest.progress?.hud.pct, 100);
  });

  assert.deepEqual(
    progressTempDirs(progressRoot),
    [],
    '成功任务必须清理自己创建的临时进度目录',
  );
});

test('失败任务也清理临时进度目录；新任务不继承上一次渲染的 done 快照', { timeout: 180000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-progress-isolation', width: 1080, height: 1920, seconds: 2, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video, presetIds: ['douyin-portrait', 'bilibili-landscape'] });
  let progressRoot;

  await withServer(t, { root }, async (server, context) => {
    progressRoot = context.progressRoot;
    const leftover = () => progressTempDirs(progressRoot);
    // 第一次成功：终态带有 done/100 快照。
    const first = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/first.mp4',
    });
    assert.equal(first.status, 202);
    const firstDone = (await waitTerminal(server)).task;
    assert.equal(firstDone.status, 'success');
    assert.equal(firstDone.progress?.stage, 'done');
    assert.equal(firstDone.progress?.overallPct, 100);
    assert.deepEqual(leftover(), [], '成功任务应清理临时进度目录');

    // 第二次：画幅不符，快速失败；启动响应里绝不能带上一任务的 done 快照。
    const second = await postRender(server, {
      project: 'project.json', preset: 'bilibili-landscape', out: './out/second.mp4',
    });
    assert.equal(second.status, 202);
    assert.equal(
      'progress' in second.body.task,
      false,
      `新任务不得继承上一次渲染的进度：${JSON.stringify(second.body.task.progress)}`,
    );

    const failed = (await waitTerminal(server)).task;
    assert.equal(failed.status, 'failure');
    assert.equal(failed.exitCode, 2);
    if (failed.progress !== undefined) {
      assert.notEqual(failed.progress.stage, 'done', '失败任务不得出现 done 阶段');
      assert.ok(failed.progress.overallPct < 100, '失败任务不得出现 100%');
    }
  });

  assert.deepEqual(progressTempDirs(progressRoot), [], '失败任务也必须清理临时进度目录');
});

test('服务关闭时中止运行中的任务并清理临时进度目录', { timeout: 60000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-progress-shutdown', width: 1080, height: 1920, seconds: 4, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  const progressRoot = mkdtempSync(path.join(OUT_BASE, 'render-progress-root-'));
  const server = await startEditorServer({ root, progressRoot });

  try {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/shutdown.mp4',
    });
    assert.equal(started.status, 202);
    assert.equal(
      progressTempDirs(progressRoot).length,
      1,
      '任务启动后应存在本任务独占的临时进度目录',
    );
  } finally {
    await server.close();
  }

  assert.deepEqual(
    progressTempDirs(progressRoot),
    [],
    '服务关闭时必须删除未完成任务的临时进度目录',
  );
  rmSync(progressRoot, { recursive: true, force: true });
});