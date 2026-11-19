/**
 * 渲染任务的 HTTP 接缝测试（#17）：进程内 HTTP 服务 + 真实 CLI 子进程。
 *
 * 只断言外部可见行为：HTTP 状态码与响应体、任务报告与退出码、成片是否落盘。
 * 不注入 spawn 桩、不读取服务端内部任务变量——真出片本身就是「数组传参、不经 shell」的证据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { makeVideo } from './helpers/video.mjs';

const OUT_BASE = path.join(REPO_ROOT, 'out');

/** 起一个临时服务，测试结束自动关闭。 */
async function withServer(t, options, run) {
  const handle = await startEditorServer(options);
  t.after(() => handle.close());
  return run(handle);
}

/**
 * 在仓库 `out/` 下建一个临时工程根。
 *
 * 工程必须写在服务根内，才能让 `project` 以相对路径通过项目路径守卫；
 * `withSpaces` 让工程目录名带空格，若服务端用了 shell 拼字符串，这类路径必然出片失败。
 */
function renderRoot(t, {
  withSpaces = false,
  video = null,
  presetIds = ['douyin-portrait'],
  outputPath = './out/final.mp4',
} = {}) {
  mkdirSync(OUT_BASE, { recursive: true });
  const root = mkdtempSync(path.join(OUT_BASE, withSpaces ? 'render task ' : 'render-task-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = presetIds;
  if (video !== null) {
    project.sourceVideo = { path: path.relative(root, video) };
    project.tcx = { path: path.relative(root, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  }
  project.output = { ...project.output, path: outputPath };
  writeFileSync(path.join(root, 'project.json'), JSON.stringify(project, null, 2));
  return root;
}

async function postRender(server, body) {
  const response = await fetch(`${server.url}/api/render`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function getRender(server) {
  const response = await fetch(`${server.url}/api/render`);
  return { status: response.status, body: await response.json() };
}

/** 轮询到三态之一；真实出片只跑 1 s 素材，等待上限留足余量。 */
async function waitTerminal(server, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await getRender(server);
    if (latest.body.task && latest.body.task.status !== 'running') return latest.body;
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }
  throw new Error(`渲染任务未在 ${timeoutMs} ms 内结束：${JSON.stringify(latest)}`);
}

/** 仓库 out/ 下服务自建的临时进度目录名；用于断言按任务清理。 */
function progressTempDirs() {
  return readdirSync(OUT_BASE).filter((name) => name.startsWith('render-progress-'));
}

/** 进度快照是 #24 的完整三阶段结构；这里只校验机器可读契约的字段与取值范围。 */
function assertProgressSnapshot(snapshot, label) {
  assert.equal(snapshot.type, 'progress', `${label}：type`);
  assert.ok(
    ['hud-frame', 'ffmpeg-encode', 'done'].includes(snapshot.stage),
    `${label}：stage 取值越界：${snapshot.stage}`,
  );
  assert.equal(typeof snapshot.hud.currentFrame, 'number', `${label}：hud.currentFrame`);
  assert.equal(typeof snapshot.hud.totalFrames, 'number', `${label}：hud.totalFrames`);
  assert.ok(snapshot.hud.currentFrame <= snapshot.hud.totalFrames, `${label}：帧数不得超过总数`);
  assert.equal(typeof snapshot.hud.pct, 'number', `${label}：hud.pct`);
  assert.equal(typeof snapshot.ffmpeg.processedTimeMs, 'number', `${label}：ffmpeg.processedTimeMs`);
  assert.equal(typeof snapshot.ffmpeg.totalTimeMs, 'number', `${label}：ffmpeg.totalTimeMs`);
  assert.equal(typeof snapshot.ffmpeg.pct, 'number', `${label}：ffmpeg.pct`);
  assert.ok(
    Number.isFinite(snapshot.overallPct) && snapshot.overallPct >= 0 && snapshot.overallPct <= 100,
    `${label}：overallPct 应在 0–100，实际 ${snapshot.overallPct}`,
  );
}

test('GET /api/render 在无任务时返回 task:null', async (t) => {
  await withServer(t, { root: REPO_ROOT }, async (server) => {
    const { status, body } = await getRender(server);
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true, task: null });
  });
});

test('POST /api/render 的预设不属于项目目标预设时 422，且不占用单例任务', async (t) => {
  const root = renderRoot(t);
  await withServer(t, { root }, async (server) => {
    const { status, body } = await postRender(server, {
      project: 'project.json',
      preset: 'bilibili-landscape',
      out: './out/final.mp4',
    });

    assert.equal(status, 422);
    assert.equal(body.ok, false);
    assert.ok(body.errors.some((error) => /目标预设|预设/.test(error)), JSON.stringify(body.errors));
    assert.deepEqual((await getRender(server)).body, { ok: true, task: null });
  });
});

test('POST /api/render 输出落在仓库根外时 403，且不占用单例任务', async (t) => {
  const root = renderRoot(t);
  await withServer(t, { root }, async (server) => {
    const { status, body } = await postRender(server, {
      project: 'project.json',
      preset: 'douyin-portrait',
      out: '../../../../../../../../tmp/outside-render.mp4',
    });

    assert.equal(status, 403);
    assert.equal(body.ok, false);
    assert.ok(body.errors.some((error) => /越界|仓库/.test(error)), JSON.stringify(body.errors));
    assert.deepEqual((await getRender(server)).body, { ok: true, task: null });
  });
});

test('任务只在服务进程内存：服务重启后查不到旧任务', async (t) => {
  const video = makeVideo({
    key: 'render-task-restart', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  const root = renderRoot(t, {
    video,
    presetIds: ['douyin-portrait', 'bilibili-landscape'],
  });

  const first = await startEditorServer({ root });
  const started = await postRender(first, {
    project: 'project.json', preset: 'bilibili-landscape', out: './out/restart.mp4',
  });
  assert.equal(started.status, 202);
  const finished = (await waitTerminal(first)).task;
  assert.equal(finished.status, 'failure');
  await first.close();

  const second = await startEditorServer({ root });
  t.after(() => second.close());
  assert.deepEqual((await getRender(second)).body, { ok: true, task: null });
});

test('POST 启动真实 CLI 出片：202 运行中 → 成功，报告与退出码从 stdout 捕获，路径带空格也能出片', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-success', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  // 目录名带空格：若服务端把参数拼成 shell 字符串，这一步必然解析出错、出不了片。
  const root = renderRoot(t, { withSpaces: true, video });
  await withServer(t, { root }, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(started.status, 202);
    assert.equal(started.body.ok, true);
    assert.equal(started.body.task.status, 'running');
    assert.equal(started.body.task.project, 'project.json');
    assert.equal(started.body.task.preset, 'douyin-portrait');
    assert.match(started.body.task.out, /out[\\/]final\.mp4$/);
    assert.ok(path.isAbsolute(started.body.task.out));

    const running = await getRender(server);
    assert.equal(running.status, 200);
    assert.ok(['running', 'success'].includes(running.body.task.status));

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success');
    assert.equal(finished.exitCode, 0);
    assert.match(finished.report, /校验通过/);
    assert.match(finished.report, /成片/);
    assert.match(finished.report, /帧数/);
    assert.equal(finished.error, undefined);
    assert.ok(finished.finishedAt, '成功任务应有结束时间');
    assert.equal(finished.startedAt, started.body.task.startedAt);
    assert.ok(existsSync(started.body.task.out), `成片未落盘：${started.body.task.out}`);

    // 报告保留到下一次任务启动：刷新查询（重复 GET）不该把它清掉。
    assert.deepEqual((await getRender(server)).body.task, finished);
  });
});

test('已有任务运行时新请求 409 并带回当前运行中任务', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-busy', width: 1080, height: 1920, seconds: 2, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const payload = { project: 'project.json', preset: 'douyin-portrait', out: './out/busy.mp4' };
    const started = await postRender(server, payload);
    assert.equal(started.status, 202);

    const busy = await postRender(server, payload);
    assert.equal(busy.status, 409);
    assert.equal(busy.body.ok, false);
    assert.ok(busy.body.errors.length > 0);
    assert.equal(busy.body.task.status, 'running');
    assert.equal(busy.body.task.out, started.body.task.out);

    // 等首个任务结束，避免测试收尾后子进程仍在跑。
    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success');
    assert.equal(finished.exitCode, 0);
  });
});

test('已有任务运行时，校验非法的第二个请求也先返回 409 而不是 422', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-busy-invalid', width: 1080, height: 1920, seconds: 2, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/busy-invalid.mp4',
    });
    assert.equal(started.status, 202);

    // 预设根本不存在：忙检查必须先于 project / preset / out 的校验。
    const busy = await postRender(server, {
      project: 'project.json', preset: 'not-a-real-preset', out: './out/busy-invalid.mp4',
    });
    assert.equal(
      busy.status,
      409,
      `已有任务在跑时应先返回 409，实际 ${busy.status}：${JSON.stringify(busy.body)}`,
    );
    assert.equal(busy.body.ok, false);
    assert.equal(busy.body.task.status, 'running');
    assert.equal(busy.body.task.out, started.body.task.out);

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success');
  });
});

test('画幅与画布预设不符：真实 CLI 校验失败，三态为失败并带回退出码、错误与报告', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-mismatch', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  const root = renderRoot(t, {
    video,
    presetIds: ['douyin-portrait', 'bilibili-landscape'],
  });
  await withServer(t, { root }, async (server) => {
    const first = await postRender(server, {
      project: 'project.json', preset: 'bilibili-landscape', out: './out/mismatch.mp4',
    });
    assert.equal(first.status, 202);

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'failure');
    assert.equal(finished.exitCode, 2, `配置/校验失败应为退出码 2，实际报告：${finished.report}`);
    assert.match(finished.error, /错误：/);
    assert.equal(typeof finished.report, 'string');
    // 画幅不符的报告写在 stderr；仅捕获 stdout 会让 report 变成空字符串。
    assert.notEqual(finished.report.trim(), '', '失败任务必须带回非空 CLI 报告');
    assert.match(
      finished.report,
      /源视频[^\n]*期望|画幅|SAR|DAR/,
      `失败报告应包含画幅不符原因，实际：${JSON.stringify(finished.report)}`,
    );
    assert.ok(finished.finishedAt);
    assert.equal(existsSync(first.body.task.out), false, '校验失败不应写出成片');

    // 下一次启动覆盖上一次结果：新任务的报告/开始时间与旧任务不同。
    const second = await postRender(server, {
      project: 'project.json', preset: 'bilibili-landscape', out: './out/mismatch-2.mp4',
    });
    assert.equal(second.status, 202);
    const finishedAgain = (await waitTerminal(server)).task;
    assert.equal(finishedAgain.status, 'failure');
    assert.notEqual(finishedAgain.startedAt, finished.startedAt);
    assert.equal(finishedAgain.out, second.body.task.out);
  });
});

test('输出路径含 .. 但最终落在仓库内时接受并成功出片', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-dotdot', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video, outputPath: './sub/../out/with-dotdot.mp4' });
  await withServer(t, { root }, async (server) => {
    const started = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './sub/../out/with-dotdot.mp4',
    });
    assert.equal(started.status, 202);
    assert.match(started.body.task.out, /out[\\/]with-dotdot\.mp4$/);

    const finished = (await waitTerminal(server)).task;
    assert.equal(finished.status, 'success');
    assert.equal(finished.exitCode, 0);
    assert.ok(existsSync(started.body.task.out));
  });
});

test('任务携带可选 progress 快照：服务端取值单调不减，成功为 done/100，临时进度文件按任务清理', { timeout: 180000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-progress', width: 1080, height: 1920, seconds: 3, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  const before = progressTempDirs();

  await withServer(t, { root }, async (server) => {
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
    progressTempDirs().filter((name) => !before.includes(name)),
    [],
    '成功任务必须清理自己创建的临时进度目录',
  );
});

test('失败任务也清理临时进度目录；新任务不继承上一次渲染的 done 快照', { timeout: 180000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-progress-isolation', width: 1080, height: 1920, seconds: 2, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video, presetIds: ['douyin-portrait', 'bilibili-landscape'] });
  const before = progressTempDirs();
  const leftover = () => progressTempDirs().filter((name) => !before.includes(name));

  await withServer(t, { root }, async (server) => {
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

  assert.deepEqual(leftover(), [], '失败任务也必须清理临时进度目录');
});
