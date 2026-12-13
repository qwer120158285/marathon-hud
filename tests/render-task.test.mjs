/**
 * 渲染任务的 HTTP 接缝测试（#17）：进程内 HTTP 服务 + 真实 CLI 子进程。
 *
 * 只断言外部可见行为：HTTP 状态码与响应体、任务报告与退出码、成片是否落盘。
 * 不注入 spawn 桩、不读取服务端内部任务变量——真出片本身就是「数组传参、不经 shell」的证据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { makeVideo } from './helpers/video.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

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
  t.after(() => removeQuietly(t, root));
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

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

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
  // ADR 0019：一个工程只有一个画布预设。想让真实 CLI 失败，就做成「横屏素材配竖屏预设」，
  // 而不是再靠「请求里换一个预设」——那条路现在会先在接口层被 422 挡住。
  const video = makeVideo({
    key: 'render-task-restart', width: 1920, height: 1080, seconds: 1, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });

  const first = await startEditorServer({ root });
  const started = await postRender(first, {
    project: 'project.json', preset: 'douyin-portrait', out: './out/restart.mp4',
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

test('运行中暴露阶段与真实进度：百分比单调不减、成功才 100，刷新与新连接看到同一份状态', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'render-task-progress', width: 1080, height: 1920, seconds: 5, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const payload = { project: 'project.json', preset: 'douyin-portrait', out: './out/progress.mp4' };
    const started = await postRender(server, payload);
    assert.equal(started.status, 202);

    // POST 响应与紧接着的 GET 都必须带阶段与三位一体的 progress。
    for (const task of [started.body.task, (await getRender(server)).body.task]) {
      assert.equal(task.status, 'running');
      assert.ok(
        ['preparing', 'rendering', 'finalizing'].includes(task.stage),
        `阶段取值非法：${JSON.stringify(task)}`,
      );
      assert.deepEqual(
        Object.keys(task.progress).sort(),
        ['frame', 'percent', 'totalFrames'],
        `progress 字段不完整：${JSON.stringify(task.progress)}`,
      );
      assert.ok(task.startedAt);
    }

    // 忙时第二次 POST 先返回 409，带回的是同一个任务（开始时间相同），不排队。
    const busy = await postRender(server, payload);
    assert.equal(busy.status, 409);
    assert.equal(busy.body.task.status, 'running');
    assert.equal(busy.body.task.startedAt, started.body.task.startedAt);

    // 连续轮询：百分比只前进不倒退，渲染阶段封顶 99。
    const samples = [];
    let latest = started.body.task;
    const deadline = Date.now() + 90000;
    let lastPercent = -1;
    while (Date.now() < deadline) {
      latest = (await getRender(server)).body.task;
      samples.push(latest);
      if (latest.status !== 'running') break;
      const percent = latest.progress.percent;
      if (Number.isInteger(percent)) {
        assert.ok(percent >= lastPercent, `百分比倒退：${lastPercent} → ${percent}`);
        assert.ok(percent <= 99, `运行中的百分比不得到 100：${percent}`);
        lastPercent = percent;
      }
      await delay(50);
    }

    assert.notEqual(latest.status, 'running', '任务应在超时前结束');
    assert.ok(
      samples.some((task) => task.stage === 'rendering'),
      `5 s 素材应能观察到渲染阶段：${JSON.stringify(samples.map((task) => task.stage))}`,
    );

    // 成功终态：100% 只在成片检查与落定完成后出现，报告仍含成片信息。
    assert.equal(latest.status, 'success');
    assert.equal(latest.progress.percent, 100);
    assert.match(latest.report, /成片/);
    assert.ok(existsSync(started.body.task.out));

    // 新连接（新标签 / 刷新）看到完全相同的服务端状态。
    const again = await getRender(server);
    assert.deepEqual(again.body.task, latest);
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
  // 横屏素材 + 竖屏预设：接口放行（202），拒绝发生在 CLI 的 ffprobe 闸门，
  // 这正是用户在横屏素材上踩到的那条路径（ADR 0003：尺寸不符即拒绝导出）。
  const video = makeVideo({
    key: 'render-task-mismatch', width: 1920, height: 1080, seconds: 1, color: '0x2E8B57',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const first = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/mismatch.mp4',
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
      /合成源[^\n]*期望|画幅|SAR|DAR/,
      `失败报告应包含画幅不符原因，实际：${JSON.stringify(finished.report)}`,
    );
    assert.ok(finished.finishedAt);
    // 失败不是成功：百分比不得被补到 100，阶段与错误原因仍可读。
    assert.notEqual(finished.progress.percent, 100);
    assert.ok(['preparing', 'rendering', 'finalizing'].includes(finished.stage));
    assert.equal(typeof finished.error, 'string');
    assert.notEqual(finished.error.trim(), '');
    assert.equal(existsSync(first.body.task.out), false, '校验失败不应写出成片');

    // 下一次启动覆盖上一次结果：新任务的报告/开始时间与旧任务不同。
    const second = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/mismatch-2.mp4',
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
