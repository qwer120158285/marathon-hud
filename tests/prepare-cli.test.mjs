/**
 * 8 bit 派生物转码入口（ticket #51 / ADR 0022）。
 *
 * 接缝：
 * - 纯计划函数：只吃注入的探测结果 / 文件大小，断言决策、路径、参数与估算形状；
 * - 进程接缝：注入 fake spawn 与 fake probe，断言命令行、失败环节与临时文件保护；
 * - 端到端：现场合成 10 bit + 音轨样本，真跑 CLI，再走一次出片门禁。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { probeVideo } from '../cli/ffprobe.mjs';
import {
  CANCEL_EXIT_CODE,
  PREPARE_BASELINE,
  PrepareFailure,
  preparePlan,
  preparePlanReport,
  runPrepare,
} from '../cli/prepare.mjs';
import { createProgressEmitter } from '../cli/progress.mjs';
import { DERIVED_DIR, PREPARE_ENCODE_ARGS } from '../cli/prepare-plan.mjs';
import { CLI_PATH, REPO_ROOT } from './helpers/cli.mjs';
import { makeVideo, projectWithVideo, videoWorkDir } from './helpers/video.mjs';

const PROJECT_DIR = '/tmp/marathon-hud-prepare-plan';
const PROJECT = { sourceVideo: { path: 'assets/DJI_0063_D.MP4' } };
const PREPARE_CLI_PATH = path.join(REPO_ROOT, 'cli/prepare.mjs');

const SDR_10BIT = {
  width: 1080,
  height: 1920,
  sar: '1:1',
  dar: '9:16',
  rotation: 0,
  durationSec: 1,
  codecName: 'hevc',
  pixFmt: 'yuv420p10le',
  bitDepth: 10,
  frameRate: 30,
  frameRateText: '30/1',
  colorTransfer: 'bt709',
  colorPrimaries: 'bt709',
  audioStreamCount: 1,
};

test('准备计划：10 bit BT.709 SDR 需要转码，派生物路径带 .8bit，参数来自 prepare-plan', () => {
  const plan = preparePlan({
    project: PROJECT,
    projectDir: PROJECT_DIR,
    sourceProbe: SDR_10BIT,
    sourceSizeBytes: 9_100_000_000,
  });

  assert.equal(plan.action, 'transcode');
  assert.equal(plan.sourcePath, path.join(PROJECT_DIR, 'assets/DJI_0063_D.MP4'));
  assert.equal(plan.derivedRelativePath, path.posix.join(DERIVED_DIR, 'DJI_0063_D.8bit.MP4'));
  assert.equal(plan.derivedPath, path.join(PROJECT_DIR, plan.derivedRelativePath));
  assert.deepEqual(plan.encodeArgs, PREPARE_ENCODE_ARGS);
  assert.match(plan.command, /-c:v libx264/);
  assert.match(plan.command, /-crf 14/);
  assert.match(plan.command, /-pix_fmt yuv420p/);
  assert.match(plan.command, /-c:a copy/);
  assert.match(plan.command, /-map 0:v:0/);
  assert.match(plan.command, /-map 0:a\?/);
  assert.doesNotMatch(plan.command, /-map 0(?![:\?])/, '不能 -map 0 映射全部流：data / mjpeg 副流毒死 MP4 封装');
  assert.ok(plan.args.includes('-progress'), '真实进度必须走 -progress');
});

test('准备计划：已是 8 bit 的源视频无需转码，并给出可读理由', () => {
  const plan = preparePlan({
    project: PROJECT,
    projectDir: PROJECT_DIR,
    sourceProbe: { ...SDR_10BIT, pixFmt: 'yuv420p', bitDepth: 8, codecName: 'h264' },
    sourceSizeBytes: 9_100_000_000,
  });

  assert.equal(plan.action, 'skip');
  assert.match(plan.reason, /已是 8 bit/);
  assert.match(plan.reason, /无需转码/);
});

test('准备计划：HLG / PQ 传输或 BT.2020 原色被拒绝并说明不支持 HDR', () => {
  // ffprobe 的色彩字段写法不统一（`smpte2084` / `smpte-2084` / `SMPTE2084` / `arib_std_b67`），
  // 判定必须归一化后比较，否则这些变体会被当成 SDR 悄悄转出偏色副本。
  for (const changed of [
    { colorTransfer: 'arib-std-b67' },
    { colorTransfer: 'arib_std_b67' },
    { colorTransfer: 'smpte2084' },
    { colorTransfer: 'smpte-2084' },
    { colorTransfer: 'SMPTE2084' },
    { colorPrimaries: 'bt2020' },
    { colorPrimaries: 'bt2020nc' },
    { colorPrimaries: 'BT.2020' },
  ]) {
    const plan = preparePlan({
      project: PROJECT,
      projectDir: PROJECT_DIR,
      sourceProbe: { ...SDR_10BIT, ...changed },
      sourceSizeBytes: 9_100_000_000,
    });

    assert.equal(plan.action, 'reject', `应拒绝 ${JSON.stringify(changed)}`);
    assert.match(plan.reason, /暂不支持 HDR 素材/);
    assert.match(plan.reason, /不做 tone mapping|未做 tone mapping/);
  }
});

test('准备计划：BT.709 SDR 的分隔符变体不被误判为 HDR', () => {
  for (const changed of [
    { colorTransfer: 'BT.709', colorPrimaries: 'BT.709' },
    { colorTransfer: 'bt_709', colorPrimaries: 'bt-709' },
  ]) {
    const plan = preparePlan({
      project: PROJECT,
      projectDir: PROJECT_DIR,
      sourceProbe: { ...SDR_10BIT, ...changed },
      sourceSizeBytes: 9_100_000_000,
    });

    assert.equal(plan.action, 'transcode', `SDR 不该被拒：${JSON.stringify(changed)}`);
  }
});

test('准备计划的估时与占用来自 ADR 0022 基线，按实测时长与文件大小缩放', () => {
  const baseline = {
    ...PREPARE_BASELINE,
    durationSec: 2248.479567,
    sourceBytes: 9_100_000_000,
  };
  const plan = preparePlan({
    project: PROJECT,
    projectDir: PROJECT_DIR,
    sourceProbe: { ...SDR_10BIT, durationSec: baseline.durationSec },
    sourceSizeBytes: baseline.sourceBytes,
    baseline,
  });

  const { estimate } = plan;
  assert.equal(estimate.baselineFrames, baseline.frames);
  assert.ok(Math.abs(estimate.durationScale - 1) < 0.001);
  assert.ok(Math.abs(estimate.sizeScale - 1) < 0.001);
  assert.ok(Math.abs(estimate.timeMinutes[0] - baseline.timeMinutes[0]) < 0.1);
  assert.ok(Math.abs(estimate.timeMinutes[1] - baseline.timeMinutes[1]) < 0.1);
  assert.ok(Math.abs(estimate.diskGb[0] - baseline.diskGb[0]) < 0.1);
  assert.ok(Math.abs(estimate.diskGb[1] - baseline.diskGb[1]) < 0.1);
  for (const value of [...estimate.timeMinutes, ...estimate.diskGb]) {
    assert.ok(Number.isFinite(value) && value > 0, `估算值必须是正数：${value}`);
  }
});

/** 每次用例独立的工程目录；返回注入 runPrepare 所需的工程对象。 */
function tempProject(mutate = () => {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-prepare-'));
  const project = {
    sourceVideo: { path: 'assets/source.MP4', probed: { durationSec: 1 } },
    preset: 'douyin-portrait',
  };
  mutate(project, dir);
  return { dir, project, projectPath: path.join(dir, 'project.json') };
}

const VERIFIED_8BIT = { ...SDR_10BIT, pixFmt: 'yuv420p', bitDepth: 8, codecName: 'h264' };

/**
 * 假 FFmpeg：记录命令行，供调用方决定成功、失败或被信号终止。
 * 使用 EventEmitter 满足 startFfmpeg 的 stdin / stdout / stderr / close 契约。
 */
function fakeFfmpeg({ mode = 'success', onCall = () => {}, onKill = () => {} } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    onCall(calls.length);
    const child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), {
      write: () => true,
      end: () => {},
      destroy: () => {},
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (signal) => { onKill(signal); child.emit('close', null, signal); };
    setImmediate(() => {
      if (mode === 'fail') {
        child.stderr.emit('data', Buffer.from('encoder exploded'));
        child.emit('close', 1, null);
      } else if (mode === 'wait') {
        // 等测试发取消信号；不主动 close。
      } else {
        writeFileSync(args[args.length - 1], 'FAKE-DERIVED');
        child.stdout.emit('data', Buffer.from('out_time_us=1000000\n'));
        child.emit('close', 0, null);
      }
    });
    return child;
  };
  return { spawnImpl, calls };
}

/** 收集 NDJSON 事件的 progress emitter。 */
function capturingProgress() {
  const lines = [];
  return {
    lines,
    events: () => lines.map((line) => JSON.parse(line)),
    emitter: createProgressEmitter({ enabled: true, stream: { write: (line) => lines.push(line) } }),
  };
}

/** runPrepare 的公共注入参数，断言失败环节时只替换其中一项。 */
function baseRunOptions({ projectPath, project, dir }, overrides = {}) {
  const saved = [];
  const progress = capturingProgress();
  return {
    projectPath,
    project,
    projectDir: dir,
    sourceProbe: SDR_10BIT,
    sourceSizeBytes: 9_100_000_000,
    probe: () => VERIFIED_8BIT,
    spawnImpl: fakeFfmpeg().spawnImpl,
    saveProjectImpl: (file, updated) => { saved.push({ file, updated }); return updated; },
    progress: progress.emitter,
    pid: 4242,
    now: () => new Date('2026-12-13T01:02:03.000Z'),
    signals: new EventEmitter(),
    saved,
    progressCapture: progress,
    ...overrides,
  };
}

test('假进程成功：命令行精确、临时文件在同目录、原子替换并写入 prepared 记录', async () => {
  const fixture = tempProject();
  const { spawnImpl, calls } = fakeFfmpeg();
  const options = baseRunOptions(fixture, {
    spawnImpl,
    probe: (file) => (file.includes('partial-') ? VERIFIED_8BIT : SDR_10BIT),
  });

  const result = await runPrepare(options);

  assert.equal(result.code, 0);
  const derived = path.join(fixture.dir, DERIVED_DIR, 'source.8bit.MP4');
  const temp = path.join(fixture.dir, DERIVED_DIR, '.source.8bit.MP4.partial-4242');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'ffmpeg');
  assert.deepEqual(calls[0].args, [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y',
    '-i', path.join(fixture.dir, 'assets/source.MP4'),
    ...PREPARE_ENCODE_ARGS,
    '-f', 'mp4', temp,
  ]);
  assert.equal(existsSync(temp), false, '成功后临时文件必须被 rename 掉');
  assert.equal(readFileSync(derived, 'utf8'), 'FAKE-DERIVED');
  assert.equal(options.saved.length, 1);

  const prepared = options.saved[0].updated.sourceVideo.prepared;
  assert.equal(prepared.path, path.posix.join(DERIVED_DIR, 'source.8bit.MP4'));
  assert.equal(prepared.sourceDurationSec, 1);
  assert.equal(prepared.durationSec, 1);
  assert.equal(prepared.bitDepth, 8);
  assert.equal(prepared.createdAt, '2026-12-13T01:02:03.000Z');
  assert.match(prepared.params, /-pix_fmt yuv420p/);
  assert.equal(options.saved[0].updated.sourceVideo.path, 'assets/source.MP4', '源槽位不能被改写');

  const events = options.progressCapture.events();
  assert.deepEqual(
    events.filter((event) => event.type === 'stage').map((event) => event.stage),
    ['preparing', 'rendering', 'finalizing'],
  );
  const progress = events.filter((event) => event.type === 'progress');
  assert.equal(progress.length, 1, '唯一的数值进度必须来自真实 ffmpeg -progress');
  assert.equal(progress[0].frame, 30);
  assert.equal(progress[0].totalFrames, 30);
  assert.ok(events.every((event) => !Object.hasOwn(event, 'percent')), '不得伪造总百分比');
  assert.equal(events.at(-1).type, 'report');

  rmSync(fixture.dir, { recursive: true, force: true });
});

test('已是 8 bit 时 fake spawn 完全不启动，只给出可读说明', async () => {
  const fixture = tempProject();
  const { spawnImpl, calls } = fakeFfmpeg();
  const options = baseRunOptions(fixture, { spawnImpl, sourceProbe: VERIFIED_8BIT });

  const result = await runPrepare(options);

  assert.equal(result.code, 0);
  assert.equal(calls.length, 0);
  assert.equal(options.saved.length, 0);
  assert.match(result.report, /无需转码/);
  assert.equal(
    options.progressCapture.events().filter((event) => event.type === 'stage').length,
    1,
  );

  rmSync(fixture.dir, { recursive: true, force: true });
});

test('失败归属：探测 / 编码 / 验证 / 落记录分别落到 probe / encode / verify / commit', async () => {
  const cases = [
    ['probe', { probe: () => { throw new Error('ffprobe boom'); } }],
    ['encode', { spawnImpl: fakeFfmpeg({ mode: 'fail' }).spawnImpl }],
    ['verify', { probe: () => ({ ...VERIFIED_8BIT, pixFmt: 'yuv420p10le' }) }],
    ['commit', { saveProjectImpl: () => { throw new Error('save failed'); } }],
  ];

  for (const [stage, override] of cases) {
    const fixture = tempProject();
    const options = baseRunOptions(fixture, override);
    if (stage === 'probe') delete options.sourceProbe;
    if (stage === 'verify') {
      options.probe = (file) => (file.includes('partial-')
        ? { ...VERIFIED_8BIT, pixFmt: 'yuv420p10le' }
        : SDR_10BIT);
    }

    await assert.rejects(
      () => runPrepare(options),
      (error) => error instanceof PrepareFailure && error.stage === stage,
      `失败环节应为 ${stage}`,
    );
    if (stage !== 'commit') assert.equal(options.saved.length, 0);
    assert.equal(
      options.progressCapture.events().some((event) => event.type === 'report'),
      false,
      '失败时不能发 report 事件',
    );
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('清理临时文件失败只作为警告，不改变主失败结论，也不碰已有派生物', async () => {
  const fixture = tempProject();
  const derivedDir = path.join(fixture.dir, DERIVED_DIR);
  const derived = path.join(derivedDir, 'source.8bit.MP4');
  const sentinel = 'OLD-DERIVED-MUST-SURVIVE';
  mkdirSync(derivedDir, { recursive: true });
  writeFileSync(derived, sentinel);
  const options = baseRunOptions(fixture, {
    spawnImpl: fakeFfmpeg({ mode: 'fail' }).spawnImpl,
    discardTempImpl: () => ({ removed: false, error: new Error('unlink denied') }),
  });

  let failure = null;
  try {
    await runPrepare(options);
    assert.fail('本次转码应当失败');
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof PrepareFailure);
  assert.equal(failure.stage, 'encode');
  assert.equal(failure.exitCode, 3);
  assert.ok(failure.warnings.some((warning) => /unlink denied/.test(warning)));

  assert.equal(readFileSync(derived, 'utf8'), sentinel);
  assert.deepEqual(
    readdirSync(derivedDir).filter((name) => name.includes('partial-')),
    [],
    '假清理没有真的删除；真实清理失败时残留物是已知警告，主结论仍是 encode 失败',
  );
  rmSync(fixture.dir, { recursive: true, force: true });
});

test('SIGTERM 取消：停止子进程、清掉临时文件，既有派生物逐字节不变', async () => {
  const fixture = tempProject();
  const derivedDir = path.join(fixture.dir, DERIVED_DIR);
  const derived = path.join(derivedDir, 'source.8bit.MP4');
  const sentinel = 'OLD-DERIVED-MUST-SURVIVE';
  mkdirSync(derivedDir, { recursive: true });
  writeFileSync(derived, sentinel);
  const signals = new EventEmitter();
  let killed = null;
  const { spawnImpl } = fakeFfmpeg({
    mode: 'wait',
    onKill: (signal) => { killed = signal; },
  });
  const options = baseRunOptions(fixture, { spawnImpl, signals });

  const pending = runPrepare(options);
  await new Promise((resolve) => setImmediate(resolve));
  signals.emit('SIGTERM');

  await assert.rejects(
    () => pending,
    (error) => error instanceof PrepareFailure && error.stage === 'encode' && error.signal === 'SIGTERM',
  );
  assert.equal(killed, 'SIGTERM');
  assert.equal(readFileSync(derived, 'utf8'), sentinel);
  assert.deepEqual(
    readdirSync(derivedDir).filter((name) => name.includes('partial-')),
    [],
  );
  assert.equal(signals.listenerCount('SIGTERM'), 0, '取消后监听器必须解绑');
  rmSync(fixture.dir, { recursive: true, force: true });
});

test('取消与失败的退出码可区分：SIGINT → 130、SIGTERM → 143，编码失败仍是 3', async () => {
  for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const fixture = tempProject();
    const signals = new EventEmitter();
    const { spawnImpl } = fakeFfmpeg({ mode: 'wait' });

    const pending = runPrepare(baseRunOptions(fixture, { spawnImpl, signals }));
    await new Promise((resolve) => setImmediate(resolve));
    signals.emit(signal);

    await assert.rejects(
      () => pending,
      (error) => error instanceof PrepareFailure
        && error.signal === signal
        && error.exitCode === expected,
      `${signal} 应映射到退出码 ${expected}`,
    );
    assert.equal(CANCEL_EXIT_CODE[signal], expected);
    rmSync(fixture.dir, { recursive: true, force: true });
  }

  const fixture = tempProject();
  const failing = fakeFfmpeg({ mode: 'fail' });
  await assert.rejects(
    () => runPrepare(baseRunOptions(fixture, { spawnImpl: failing.spawnImpl })),
    (error) => error instanceof PrepareFailure && error.exitCode === 3,
    '真实转码失败不能借用取消的退出码',
  );
  rmSync(fixture.dir, { recursive: true, force: true });
});

test('--plan 计划报告：动作、路径、估时（秒与字节）与可照抄命令一屏给全', () => {
  const plan = preparePlan({
    project: PROJECT,
    projectDir: PROJECT_DIR,
    sourceProbe: SDR_10BIT,
    sourceSizeBytes: 9_100_000_000,
  });
  const report = preparePlanReport(plan);

  assert.equal(report.action, 'transcode');
  assert.equal(report.derivedPath, path.posix.join(DERIVED_DIR, 'DJI_0063_D.8bit.MP4'));
  assert.equal(report.source, plan.sourcePath);
  assert.match(report.command, /-pix_fmt yuv420p/);
  assert.deepEqual(report.estimate.timeMinutes, plan.estimate.timeMinutes);
  assert.equal(report.estimate.seconds[0], Math.round(plan.estimate.timeMinutes[0] * 60));
  assert.equal(report.estimate.bytes[1], Math.round(plan.estimate.diskGb[1] * 1e9));
  assert.ok(report.estimate.seconds[0] > 0 && report.estimate.bytes[0] > 0);
});

test('--plan 只出计划：已是 8 bit 时退出 0，不写派生物、不改工程', { timeout: 120000 }, () => {
  const video = makeVideo({ key: 'spec48-plan-8bit', width: 1080, height: 1920, seconds: 1 });
  const projectPath = projectWithVideo(video, (project) => {
    project.preset = 'douyin-portrait';
  });
  const projectDir = path.dirname(projectPath);
  const before = readFileSync(projectPath, 'utf8');

  const result = spawnSync(process.execPath, [
    PREPARE_CLI_PATH, '--project', projectPath, '--plan',
  ], { cwd: projectDir, encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.action, 'skip');
  assert.match(report.reason, /无需转码/);
  assert.equal(result.stderr, '');
  assert.equal(existsSync(path.join(projectDir, DERIVED_DIR)), false, '计划阶段不能产出文件');
  assert.equal(readFileSync(projectPath, 'utf8'), before, '计划阶段不能改工程');
});

test('--plan 与 --progress 互斥：剧本错误退出 2', () => {
  const result = spawnSync(process.execPath, [
    PREPARE_CLI_PATH, '--project', '/nonexistent/project.json', '--plan', '--progress',
  ], { encoding: 'utf8' });

  assert.equal(result.status, 2, result.stderr);
});

/** 现场合成约 1 s 的 10 bit SDR + 音轨样本；pix_fmt 由 libx265 10bit 构建产出。 */
function make10BitWithAudio() {
  const file = path.join(videoWorkDir(), 'spec48-prepare-main10-audio.mp4');
  if (!existsSync(file)) {
    const result = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x123456:s=1080x1920:r=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1',
      '-t', '1',
      '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast',
      '-x265-params', 'log-level=none',
      '-c:a', 'aac', '-shortest',
      file,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, `合成 10 bit 带音轨样本失败：${result.stderr}`);
  }
  return file;
}

test('端到端：真实 10 bit 带音轨样本转码成功，出片门禁随后通过', { timeout: 240000 }, () => {
  const video = make10BitWithAudio();
  const source = probeVideo(video);
  assert.equal(source.bitDepth, 10, '样本必须是真的 10 bit，而不是手写 JSON 冒充');
  assert.ok(source.audioStreamCount >= 1, '样本必须带音轨，才能验证 -c:a copy');

  const projectPath = projectWithVideo(video, (project) => {
    project.preset = 'douyin-portrait';
    project.output.path = './out/final.mp4';
  });
  const projectDir = path.dirname(projectPath);
  const originalSourcePath = JSON.parse(readFileSync(projectPath, 'utf8')).sourceVideo.path;

  const prepared = spawnSync(process.execPath, [
    PREPARE_CLI_PATH, '--project', projectPath, '--progress',
  ], { cwd: projectDir, encoding: 'utf8' });

  assert.equal(prepared.status, 0, prepared.stderr);
  const events = prepared.stdout.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  assert.deepEqual(
    events.filter((event) => event.type === 'stage').map((event) => event.stage),
    ['preparing', 'rendering', 'finalizing'],
  );
  assert.equal(events.at(-1).type, 'report');
  assert.ok(events.every((event) => !Object.hasOwn(event, 'percent')), '不伪造总百分比');
  const progress = events.filter((event) => event.type === 'progress');
  assert.ok(progress.length > 0, '真转码应至少有一条来自 ffmpeg -progress 的数值进度');

  const projectAfter = JSON.parse(readFileSync(projectPath, 'utf8'));
  assert.equal(projectAfter.sourceVideo.path, originalSourcePath, '源视频槽位不能改成派生物');
  const record = projectAfter.sourceVideo.prepared;
  assert.ok(record !== undefined, 'project.json 必须写入 prepared 记录');
  assert.match(record.path, /\.8bit\.mp4$/);
  assert.ok(Math.abs(record.sourceDurationSec - source.durationSec) <= 1);
  assert.equal(record.bitDepth, 8);
  assert.ok(typeof record.createdAt === 'string');
  assert.match(record.params, /-pix_fmt yuv420p/);

  const derived = path.join(projectDir, record.path);
  assert.equal(existsSync(derived), true);
  const derivedProbe = probeVideo(derived);
  assert.equal(derivedProbe.pixFmt, 'yuv420p');
  assert.equal(derivedProbe.bitDepth, 8);
  assert.ok(Math.abs(derivedProbe.durationSec - source.durationSec) <= 1);
  assert.ok(derivedProbe.audioStreamCount >= 1, '音轨必须在派生物里存活');
  assert.deepEqual(
    readdirSync(path.join(projectDir, DERIVED_DIR)).filter((name) => name.includes('partial-')),
    [],
    '成功后不能在派生目录留下半成品',
  );

  const finalPath = path.join(projectDir, 'out/final.mp4');
  const render = spawnSync(process.execPath, [
    CLI_PATH,
    '--project', projectPath, '--preset', 'douyin-portrait',
    '--out', finalPath,
  ], { cwd: projectDir, encoding: 'utf8' });
  assert.equal(render.status, 0, `派生物就绪后出片仍被拒：${render.stderr}`);
  assert.equal(existsSync(finalPath), true);
});
