/**
 * 抽帧预览的 HTTP 接缝（issue #42）：进程内服务 + 真实 CLI 子进程。
 *
 * 只断言外部可见行为：状态码、任务快照、产物是否可读、正式渲染报告是否被影响。
 * 不注入 spawn 桩，也不读服务端内部变量。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  getRender, postJson, postRender, renderRoot, waitFor, withServer,
} from './helpers/render-task.mjs';
import { makeVideo, videoWorkDir } from './helpers/video.mjs';

/** 1×1 透明 PNG：只用于证明端点按字节原样返回，不引入编码器依赖。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** lavfi + libx265 现场合成 10 bit 样本（进程级 CLI 用例的同一口径）。 */
function make10BitVideo() {
  const file = path.join(videoWorkDir(), 'spec48-main10-1080x1920.mp4');
  if (!existsSync(file)) {
    const result = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x123456:s=1080x1920:r=30',
      '-t', '1', '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast',
      '-x265-params', 'log-level=none', file,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, `合成 10 bit 样本失败：${result.stderr}`);
  }
  return file;
}

const getPreview = async (server) => {
  const response = await fetch(`${server.url}/api/preview`);
  return { status: response.status, body: await response.json() };
};

const postPreview = (server, body) => postJson(server, '/api/preview', body);

/** 轮询到预览终态；预览只处理指定帧，等待上限留足余量。 */
async function waitPreviewTerminal(server, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  while (Date.now() < deadline) {
    latest = await getPreview(server);
    if (latest.body.task && latest.body.task.status !== 'running') return latest.body;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  throw new Error(`预览任务未在 ${timeoutMs} ms 内结束：${JSON.stringify(latest?.body)}`);
}

test('GET /api/preview 在无任务时返回 task:null', async (t) => {
  const root = renderRoot(t);
  await withServer(t, { root }, async (server) => {
    const { status, body } = await getPreview(server);
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true, task: null });
  });
});

test('GET /api/preview/image 只认 out/preview/ 下的 PNG，越界一律 403', async (t) => {
  const root = renderRoot(t);
  // 仓库根内的合法 PNG（但不是预览产物）与工程配置，都不该被这个端点读到。
  writeFileSync(path.join(root, 'stray.png'), PNG_BYTES);
  const previewDir = path.join(root, 'out/preview/2026-01-01T00-00-00-000Z');
  mkdirSync(previewDir, { recursive: true });
  const framePath = path.join(previewDir, 'frame-000000.png');
  writeFileSync(framePath, PNG_BYTES);

  // 端点只接受相对服务根（本用例就是临时工程根）的路径。
  const rootRelative = (absolute) => path.relative(root, absolute).split(path.sep).join('/');
  const imageUrl = (requested) => `/api/preview/image?path=${encodeURIComponent(requested)}`;

  await withServer(t, { root }, async (server) => {
    const ok = await fetch(`${server.url}${imageUrl(rootRelative(framePath))}`);
    assert.equal(ok.status, 200, imageUrl(rootRelative(framePath)));
    assert.match(ok.headers.get('content-type') ?? '', /image\/png/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG_BYTES);

    const rejected = [
      rootRelative(path.join(root, 'stray.png')), // 仓库根内的 PNG，但在 out/preview 之外
      rootRelative(path.join(root, 'project.json')), // 工程配置
      '../project.json', // 词法越界
      '/etc/passwd', // 绝对路径
      'tests/golden/frame.png', // 基准图目录
      '', // 缺参数不能退化成默认 project.json
    ];
    for (const requested of rejected) {
      const response = await fetch(`${server.url}${imageUrl(requested)}`);
      assert.equal(response.status, 403, `越界请求应 403：${JSON.stringify(requested)}`);
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.match(body.errors.join(' '), /out\/preview/);
    }
  });
});

test('POST /api/preview 默认 7 张：202 → 成功 → 每张图可读', { timeout: 180000 }, async (t) => {
  const video = makeVideo({
    key: 'preview-task-default', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x1E90FF',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const started = await postPreview(server, { project: 'project.json', preset: 'douyin-portrait' });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(started.body.ok, true);
    assert.equal(started.body.task.status, 'running');

    const finished = await waitPreviewTerminal(server);
    const { task } = finished;
    assert.equal(task.status, 'success', JSON.stringify(task));
    assert.equal(task.preset, 'douyin-portrait');
    assert.equal(task.frames, 7);
    assert.match(task.dir, /^out\/preview\//);
    assert.equal(task.images.length, 7);
    assert.deepEqual(task.images.map((image) => image.frameIndex), [0, 5, 10, 15, 20, 25, 29]);
    assert.match(task.report, /预览完成/);
    // 预览活动流（ADR-0013）：开始、阶段切换、逐张完成与终态都随时间线保存。
    assert.ok(Array.isArray(task.events));
    assert.equal(task.events[0].kind, 'start');
    assert.deepEqual(
      task.events.filter((event) => event.kind === 'stage').map((event) => event.stage),
      ['preparing', 'rendering', 'finalizing'],
    );
    assert.equal(task.events.filter((event) => event.kind === 'frame').length, 7);
    assert.equal(task.events.at(-1).kind, 'success');
    for (const event of task.events) assert.match(event.at, /^\d{4}-\d{2}-\d{2}T/);
    // manifest 事实：帧号与视频时间点一一对应。
    assert.equal(task.manifest.totalFrames, 30);
    for (const image of task.images) assert.equal(image.timeSec, image.frameIndex / 30);

    for (const image of task.images) {
      const response = await fetch(`${server.url}${image.url}`);
      assert.equal(response.status, 200, image.url);
      assert.match(response.headers.get('content-type') ?? '', /image\/png/);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.length > 100, `${image.url} 内容过小`);
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    }

    // 预览不写正式渲染任务：GET /api/render 仍是 null。
    assert.deepEqual((await getRender(server)).body, { ok: true, task: null });
  });
});

test('POST /api/preview frames=3 时只产出 3 张', { timeout: 120000 }, async (t) => {
  const video = makeVideo({
    key: 'preview-task-three', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x20B2AA',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const started = await postPreview(server, {
      project: 'project.json', preset: 'douyin-portrait', frames: 3,
    });
    assert.equal(started.status, 202);

    const { task } = await waitPreviewTerminal(server);
    assert.equal(task.status, 'success', JSON.stringify(task));
    assert.equal(task.images.length, 3);
    assert.deepEqual(task.images.map((image) => image.frameIndex), [0, 15, 29]);
  });
});

test('抽帧数量非法时 422，且不占用单例任务', async (t) => {
  const video = makeVideo({
    key: 'preview-task-invalid', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x8A2BE2',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const { status, body } = await postPreview(server, {
      project: 'project.json', preset: 'douyin-portrait', frames: 0,
    });
    assert.equal(status, 422);
    assert.equal(body.ok, false);
    assert.match(body.errors.join(' '), /正整数/);
    assert.deepEqual((await getPreview(server)).body, { ok: true, task: null });
  });
});

test('正式渲染运行中 POST /api/preview 409；预览运行中 POST /api/render 409', { timeout: 240000 }, async (t) => {
  const video = makeVideo({
    key: 'preview-task-busy', width: 1080, height: 1920, seconds: 3, fps: 30, color: '0xB22222',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const render = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(render.status, 202);

    // 渲染刚起步时预览必须立刻 409，并带回正在跑的任务快照。
    const blockedPreview = await postPreview(server, {
      project: 'project.json', preset: 'douyin-portrait',
    });
    assert.equal(blockedPreview.status, 409);
    assert.equal(blockedPreview.body.task.status, 'running');

    // 等渲染结束（不取消，避免引入取消路径的时序）。
    const renderDone = await waitFor(async () => {
      const { body } = await getRender(server);
      return body.task && body.task.status !== 'running' ? body : null;
    }, { timeoutMs: 180000, intervalMs: 250 });
    assert.ok(renderDone, '渲染任务未结束');
    assert.equal((await getRender(server)).body.task.status, 'success');

    // 预览用 30 张拉长运行时间，确保随后的渲染请求撞上单例。
    const preview = await postPreview(server, {
      project: 'project.json', preset: 'douyin-portrait', frames: 30,
    });
    assert.equal(preview.status, 202);

    const blockedRender = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final-2.mp4',
    });
    assert.equal(blockedRender.status, 409);
    assert.equal(blockedRender.body.task.status, 'running');

    // 预览在跑时，新的预览同样 409（共用同一槽位，不排队）。
    const blockedPreviewAgain = await postPreview(server, {
      project: 'project.json', preset: 'douyin-portrait', frames: 2,
    });
    assert.equal(blockedPreviewAgain.status, 409);

    const previewDone = await waitPreviewTerminal(server);
    assert.equal(previewDone.task.status, 'success', JSON.stringify(previewDone.task));
  });
});

test('预览失败不影响上一次正式渲染的报告与成片', { timeout: 240000 }, async (t) => {
  const video = makeVideo({
    key: 'preview-task-isolation', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x2F4F4F',
  });
  const root = renderRoot(t, { video });

  // 同一目录里放一个源视频缺失的工程：CLI 会以退出码 4 失败。
  const broken = JSON.parse(readFileSync(path.join(root, 'project.json'), 'utf8'));
  broken.sourceVideo = { path: './missing.mp4' };
  writeFileSync(path.join(root, 'broken.json'), JSON.stringify(broken, null, 2));

  await withServer(t, { root }, async (server) => {
    const render = await postRender(server, {
      project: 'project.json', preset: 'douyin-portrait', out: './out/final.mp4',
    });
    assert.equal(render.status, 202);
    const settled = await waitFor(async () => {
      const { body } = await getRender(server);
      return body.task !== null && body.task.status !== 'running';
    }, { timeoutMs: 180000, intervalMs: 250 });
    assert.ok(settled, '渲染任务未结束');
    const renderDone = (await getRender(server)).body.task;
    assert.equal(renderDone.status, 'success');
    const reportBefore = renderDone.report;
    const outBefore = renderDone.out;

    const preview = await postPreview(server, {
      project: 'broken.json', preset: 'douyin-portrait', frames: 3,
    });
    assert.equal(preview.status, 202);
    const previewDone = await waitPreviewTerminal(server);
    assert.equal(previewDone.task.status, 'failure');
    assert.match(previewDone.task.error, /源视频|missing|ffprobe|不存在/);

    // 预览失败后，正式渲染的最近一次报告与成片路径原样保留。
    const after = (await getRender(server)).body;
    assert.equal(after.task.status, 'success');
    assert.equal(after.task.report, reportBefore);
    assert.equal(after.task.out, outBefore);
    assert.ok(readFileSync(outBefore).length > 0, '正式成片不应被预览失败影响');
  });
});

test('预览运行中：逐张出图与活动流同源，进度不伪造百分比', { timeout: 180000 }, async (t) => {
  const video = makeVideo({
    key: 'preview-task-streaming', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x8A2BE2',
  });
  const root = renderRoot(t, { video });
  await withServer(t, { root }, async (server) => {
    const started = await postPreview(server, {
      project: 'project.json', preset: 'douyin-portrait', frames: 7,
    });
    assert.equal(started.status, 202);

    // 轮询到至少出现第一张图时，活动流里应已有对应的 frame 事件。
    const deadline = Date.now() + 120000;
    let mid;
    while (Date.now() < deadline) {
      mid = (await getPreview(server)).body.task;
      if ((mid?.images?.length ?? 0) > 0) break;
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
    assert.ok((mid?.images?.length ?? 0) > 0, '运行中迟迟没有出现第一张预览图');
    assert.equal(mid.status, 'running');
    const frameEvents = mid.events.filter((event) => event.kind === 'frame');
    assert.equal(frameEvents.length, mid.images.length, '每张图都对应一条活动流事件');
    assert.equal(frameEvents[0].frameIndex, mid.images[0].frameIndex);
    // 预览的 progress 永远不伪造渲染百分比：抽帧阶段不靠 stage 编造进度。
    assert.ok(mid.progress.percent === null || mid.progress.percent === 100 || mid.progress.percent === 0);

    const { task } = await waitPreviewTerminal(server);
    assert.equal(task.status, 'success');
    assert.equal(task.images.length, 7);
    assert.equal(task.events.filter((event) => event.kind === 'frame').length, 7);
  });
});

test('10 bit 预览快照保存规格提示，刷新 GET 后仍可回放且不改帧进度', { timeout: 180000 }, async (t) => {
  const root = renderRoot(t, { video: make10BitVideo() });
  await withServer(t, { root }, async (server) => {
    const started = await postPreview(server, {
      project: 'project.json', preset: 'douyin-portrait', frames: 2,
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));

    const { task } = await waitPreviewTerminal(server);
    assert.equal(task.status, 'success', JSON.stringify(task));
    const warnings = task.events.filter((event) => event.kind === 'warning');
    assert.equal(warnings.length, 1, `应恰好一条提示活动：${JSON.stringify(task.events)}`);
    assert.match(warnings[0].text, /10 bit/);
    assert.match(warnings[0].text, /yuv420p10le/);
    assert.match(warnings[0].text, /出片前需准备 8 bit 副本/);
    assert.match(warnings[0].at, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(
      task.events.findIndex((event) => event.kind === 'warning')
        < task.events.findIndex((event) => event.kind === 'frame'),
      '规格提示应在逐张出图之前进入活动流',
    );

    // 提示与帧进度各走各的通道：图片数与帧号语义不变，百分比没有被提示伪造。
    assert.deepEqual(task.images.map((image) => image.frameIndex), [0, 29]);
    assert.equal(task.events.filter((event) => event.kind === 'frame').length, 2);
    assert.equal(task.progress.frame, null);
    assert.ok([null, 0, 100].includes(task.progress.percent));

    // 页面刷新等价于重新 GET：任务内存快照里的提示活动仍逐字返回。
    const refreshed = await getPreview(server);
    assert.equal(refreshed.status, 200);
    assert.deepEqual(refreshed.body.task.events, task.events);
    assert.deepEqual(refreshed.body.task.images.map((image) => image.frameIndex), [0, 29]);
    assert.equal(refreshed.body.task.progress.frame, null);
  });
});
