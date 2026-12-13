/**
 * 抽帧预览 CLI 产物（issue #42，ADR-0007）。
 *
 * 接缝：真实 CLI 子进程 + 产物事实（PNG 尺寸、manifest、像素）。期望值来自
 * 规格 #30 / 票 #42 与 ffprobe 实测，不用被测代码反推。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { CLI_PATH, REPO_ROOT } from './helpers/cli.mjs';
import { makeVideo, projectWithVideo, videoWorkDir } from './helpers/video.mjs';
import { decodePng } from './golden-compare.mjs';

/** 异步跑 CLI；spawnSync 会卡住事件循环，node:test 超时杀不掉进程。 */
function runCliAsync(args, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI 超过 ${timeoutMs} ms 未结束\n${stderr.slice(-2000)}`));
    }, timeoutMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** lavfi + libx265 现场合成 10 bit 样本（与 #49 的进程级用例同一口径）。 */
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

/** 用同一帧定义（fps 后 select=eq(n)）从视频抽一帧，禁止 -ss 近似 seek。 */
function extractFrame(videoPath, frame, pngPath, fps) {
  const result = spawnSync('ffmpeg', [
    '-v', 'error', '-y',
    '-i', videoPath,
    '-vf', `fps=${fps},select=eq(n\\,${frame})`,
    '-frames:v', '1',
    pngPath,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return pngPath;
}

/** 两图逐像素差异比例：单通道差 > 8/255 计为差异像素（ADR-0001 口径）。 */
function diffRatio(actual, expected) {
  assert.equal(actual.width, expected.width);
  assert.equal(actual.height, expected.height);
  let diff = 0;
  for (let index = 0; index < actual.data.length; index += 4) {
    for (let channel = 0; channel < 4; channel += 1) {
      if (Math.abs(actual.data[index + channel] - expected.data[index + channel]) > 8) {
        diff += 1;
        break;
      }
    }
  }
  return diff / (actual.width * actual.height);
}

test('短素材抽 7 帧：产物数量、命名、尺寸与 manifest 时间点正确', { timeout: 180000 }, async () => {
  const video = makeVideo({
    key: 'preview-cli-base', width: 1080, height: 1920, seconds: 2, fps: 30, color: '0x123456',
  });
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
  });
  const projectDir = path.dirname(projectPath);

  const result = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--preview',
    '--preview-frames', '7',
    '--preview-dir', './out/preview',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /预览完成/);

  const previewDir = path.join(projectDir, 'out/preview');
  const manifest = JSON.parse(readFileSync(path.join(previewDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.preset, 'douyin-portrait');
  assert.equal(manifest.fps, 30);
  assert.equal(manifest.totalFrames, 60);
  assert.deepEqual(manifest.frames.map((entry) => entry.frameIndex), [0, 10, 20, 30, 40, 50, 59]);
  for (const entry of manifest.frames) {
    assert.equal(entry.timeSec, entry.frameIndex / 30);
    assert.equal(entry.path, path.join(previewDir, `frame-${String(entry.frameIndex).padStart(6, '0')}.png`));
    const png = decodePng(readFileSync(entry.path));
    assert.equal(png.width, 1080);
    assert.equal(png.height, 1920);
  }

  // 第 30 帧 HUD 在有效区间内：预览图必须与「源视频同帧」不同（HUD 真的画上去了）。
  const sourceFrame = extractFrame(video, 30, path.join(previewDir, 'source-30.png'), 30);
  const preview30 = decodePng(readFileSync(path.join(previewDir, 'frame-000030.png')));
  const source30 = decodePng(readFileSync(sourceFrame));
  assert.ok(diffRatio(preview30, source30) > 0.001, '预览第 30 帧与源帧完全相同，HUD 没有画上去');
});

test('预览不写正式成片、不产生临时成片、不改 project.json', { timeout: 180000 }, async () => {
  const video = makeVideo({
    key: 'preview-cli-no-side-effect', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x00CED1',
  });
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
  });
  const projectDir = path.dirname(projectPath);
  const projectBefore = readFileSync(projectPath);

  const result = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--preview',
    '--preview-frames', '2',
    '--preview-dir', './out/preview',
  ]);
  assert.equal(result.code, 0, result.stderr);

  // 预览只是请求参数：工程文件逐字节不变。
  assert.deepEqual(readFileSync(projectPath), projectBefore);

  // 产物目录之外不留任何东西：没有正式成片、没有临时成片。
  const outDir = path.join(projectDir, 'out');
  const names = readdirSync(outDir, { recursive: true }).map(String);
  assert.deepEqual(names.filter((name) => name.includes('.partial-')), []);
  assert.equal(existsSync(path.join(outDir, 'final.mp4')), false);
  assert.deepEqual(names.sort(), [
    'preview',
    'preview/manifest.json',
    'preview/frame-000000.png',
    'preview/frame-000029.png',
  ].sort());
});

test('不指定 --preview-dir 时落在 out/preview/<UTC 时间戳>/', { timeout: 180000 }, async () => {
  const video = makeVideo({
    key: 'preview-cli-default-dir', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x654321',
  });
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
  });
  const projectDir = path.dirname(projectPath);

  const result = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--preview',
    '--preview-frames', '2',
  ]);
  assert.equal(result.code, 0, result.stderr);

  const base = path.join(projectDir, 'out/preview');
  assert.ok(existsSync(base));
  const runs = readdirSync(base).filter((name) => existsSync(path.join(base, name, 'manifest.json')));
  assert.equal(runs.length, 1, `默认预览目录数量不对：${JSON.stringify(runs)}`);
  // 目录名是 UTC 时间戳形态（ISO 8601 把冒号 / 点换成短横线）。
  assert.match(runs[0], /^\d{4}-\d{2}-\d{2}T/);
  const manifest = JSON.parse(readFileSync(path.join(base, runs[0], 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.frames.map((entry) => entry.frameIndex), [0, 29]);
});

/**
 * 同一帧号的预览 PNG 与正式渲染结果按 ADR-0001 容差一致（#42 验收项）。
 * 成片按帧号 select 抽帧，预览按同一帧定义合成；比对用共享关键区域定义。
 */
test('预览第 N 帧与正式渲染第 N 帧按容差一致', { timeout: 300000 }, async () => {
  const { registerFonts } = await import('../cli/adapter.mjs');
  const { createCanvas } = await import('../cli/adapter.mjs');
  const { collectCriticalRegions } = await import('../shared/hud.js');
  const { resolvePreset } = await import('../shared/presets.js');
  const { loadDataSource } = await import('../cli/data.mjs');
  const { motionAtFrame } = await import('../data/interpolate.mjs');
  const { compareRgba } = await import('./golden-compare.mjs');

  const fps = 30;
  // 首、中、尾三帧都要成立：预览与正式渲染使用同一帧定义，而不是只碰巧中间一帧对齐。
  const frames = [0, 30, 59];
  const video = makeVideo({
    key: 'preview-cli-compare', width: 1080, height: 1920, seconds: 2, fps, color: '0x2E8B57',
  });
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
    // 用无损编码跑正式出片，把比较落在「同一核心 + 同一合成路径」上；
    // h264 在 HUD 锐利边缘的量化噪声不属于 Golden 判据要证明的东西。
    project.output = { ...project.output, path: './out/final.mov', codec: 'png', pixFmt: 'rgba' };
  });
  const projectDir = path.dirname(projectPath);

  const preview = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--preview',
    '--preview-frames', '3',
    '--preview-dir', './out/preview',
  ]);
  assert.equal(preview.code, 0, preview.stderr);

  const render = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--out', path.join(projectDir, 'out/final.mov'),
  ]);
  assert.equal(render.code, 0, render.stderr);

  const project = JSON.parse(readFileSync(projectPath, 'utf8'));
  const data = loadDataSource(project, projectDir);
  await registerFonts();
  const preset = resolvePreset('douyin-portrait');
  const { ctx } = createCanvas({ width: preset.width, height: preset.height });

  for (const frame of frames) {
    const formalFrame = extractFrame(
      path.join(projectDir, 'out/final.mov'), frame,
      path.join(projectDir, 'out', `formal-${frame}.png`), fps,
    );
    const previewFrame = path.join(projectDir, 'out/preview', `frame-${String(frame).padStart(6, '0')}.png`);

    const metrics = motionAtFrame(data.motion, frame, { fps, alignmentOffsetMs: 0 }).metrics;
    const regions = collectCriticalRegions(ctx, {
      preset,
      components: project.layout.components,
      metrics,
      activity: data.activity,
      weatherSnapshot: project.weatherSnapshot,
      timezone: project.timezone,
    });

    const report = compareRgba(
      decodePng(readFileSync(formalFrame)),
      decodePng(readFileSync(previewFrame)),
      regions,
    );
    assert.ok(report.full.ratio <= 0.01, `帧 ${frame} 全图差异 ${(report.full.ratio * 100).toFixed(4)}% > 1%`);
    assert.ok(
      report.critical.ratio <= 0.002,
      `帧 ${frame} 关键区域差异 ${(report.critical.ratio * 100).toFixed(4)}% > 0.2%`,
    );
  }
});

test('首尾帧落在 HUD 有效区间外时，预览图等于源视频同帧', { timeout: 180000 }, async () => {
  const fps = 30;
  const video = makeVideo({
    key: 'preview-cli-outside', width: 1080, height: 1920, seconds: 2, fps, color: '0x8B2E57',
  });
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
    // 整体前移到运动记录首点之前：所有帧都在有效区间外，HUD 应全透明。
    project.alignmentOffsetMs = -60000;
  });
  const projectDir = path.dirname(projectPath);

  const result = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--preview',
    '--preview-frames', '7',
    '--preview-dir', './out/preview',
  ]);
  assert.equal(result.code, 0, result.stderr);

  const manifest = JSON.parse(readFileSync(path.join(projectDir, 'out/preview/manifest.json'), 'utf8'));
  for (const frame of [manifest.frames[0], manifest.frames.at(-1)]) {
    const source = extractFrame(
      video, frame.frameIndex, path.join(projectDir, 'out', `source-${frame.frameIndex}.png`), fps,
    );
    const ratio = diffRatio(decodePng(readFileSync(frame.path)), decodePng(readFileSync(source)));
    assert.ok(ratio <= 0.01, `帧 ${frame.frameIndex} 区间外应与源帧一致，差异 ${(ratio * 100).toFixed(4)}%`);
  }
});

test('--preview 与 --out 互斥；--preview-frames 不能脱离 --preview 使用', { timeout: 60000 }, async () => {
  const video = makeVideo({
    key: 'preview-cli-conflict', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x111111',
  });
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
  });

  const both = await runCliAsync([
    '--project', projectPath, '--preset', 'douyin-portrait',
    '--preview', '--out', path.join(path.dirname(projectPath), 'out/x.mp4'),
  ]);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /--preview 与 --out 不能同时使用/);

  const orphan = await runCliAsync([
    '--project', projectPath, '--preset', 'douyin-portrait', '--preview-frames', '3',
  ]);
  assert.equal(orphan.code, 2);
  assert.match(orphan.stderr, /只能与 --preview 一起使用/);
});

test('预览 --progress：逐张发 preview-frame 事件，不发 progress，最后独立报告', { timeout: 180000 }, async () => {
  const video = makeVideo({
    key: 'preview-cli-progress', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x2288CC',
  });
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
  });

  const result = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--preview', '--preview-frames', '3',
    '--preview-dir', './out/preview-progress',
    '--progress',
  ]);
  assert.equal(result.code, 0, result.stderr);

  const events = result.stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  for (const event of events) assert.equal(event.version, 1);

  assert.deepEqual(
    events.filter((event) => event.type === 'stage').map((event) => event.stage),
    ['preparing', 'rendering', 'finalizing'],
  );
  const frames = events.filter((event) => event.type === 'preview-frame');
  assert.equal(frames.length, 3, '一帧一张图，各发一条 preview-frame');
  assert.deepEqual(frames.map((event) => event.frameIndex), [0, 15, 29]);
  frames.forEach((event, index) => {
    assert.equal(event.index, index + 1);
    assert.equal(event.total, 3);
    assert.equal(event.timeSec, event.frameIndex / 30);
  });
  assert.equal(events.filter((event) => event.type === 'progress').length, 0, '预览不得发视频帧 progress');
  assert.equal(events.at(-1).type, 'report');
  assert.match(events.at(-1).text, /预览完成/);
});

test('10 bit 预览 --progress：规格提示发 warning 事件，不伪造进度', { timeout: 180000 }, async () => {
  const projectPath = projectWithVideo(make10BitVideo(), (project) => {
    project.targetPresets = ['douyin-portrait'];
  });

  const result = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--preview', '--preview-frames', '2',
    '--preview-dir', './out/preview-warning',
    '--progress',
  ]);
  assert.equal(result.code, 0, result.stderr);

  const events = result.stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  const warnings = events.filter((event) => event.type === 'warning');
  assert.equal(warnings.length, 1, `应恰好一条提示事件：${JSON.stringify(events)}`);
  assert.match(warnings[0].text, /10 bit/);
  assert.match(warnings[0].text, /yuv420p10le/);
  assert.match(warnings[0].text, /出片前需准备 8 bit 副本/);
  for (const field of ['stage', 'frame', 'totalFrames', 'percent', 'index', 'total']) {
    assert.equal(warnings[0][field], undefined, `提示事件不应带 ${field}`);
  }
  assert.equal(events.filter((event) => event.type === 'progress').length, 0, '提示不得伪造视频帧进度');
  assert.equal(events.filter((event) => event.type === 'preview-frame').length, 2);
  // 给机器读的事件之外，原有人读的 stderr 提示保持不动。
  assert.match(result.stderr, /提示：.*出片前需准备 8 bit 副本/);
});
