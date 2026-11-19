/**
 * CLI `--progress-file` 的进程边界测试（spec #19 / ticket #24）。
 *
 * 只断言外部可观测行为：退出码、stdout / stderr 文本、进度文件内容与成片是否落盘。
 * 期望值来源：
 * - spec 的 NDJSON 形状与「不传则零输出、stdout 与退出码逐字节不变」；
 * - 进度文件生命周期三条：截断旧内容、父目录递归创建、不可写时渲染前失败；
 * - 「只有成片通过 6 项检查才 done」用假 ffprobe 制造「FFmpeg 退出 0 但规格不符」的真实反例。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CLI_PATH, REPO_ROOT, readValidProject } from './helpers/cli.mjs';
import { makeVideo } from './helpers/video.mjs';
import { parseProgressEvents } from '../cli/progress.mjs';

/** 与 tests/e2e-render.test.mjs 同法：异步 spawn，避免超时杀不掉子进程。 */
function runCliAsync(args, { timeoutMs = 120000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT, env });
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

/** 临时工程：1080×1920 源视频 + 真实 TCX + 合法的 project.json。 */
function makeProject({ videoKey, seconds, dirName = 'marathon-hud-progress-cli-' }) {
  const videoPath = makeVideo({
    key: videoKey,
    width: 1080,
    height: 1920,
    seconds,
    fps: 30,
  });

  const dir = mkdtempSync(path.join(tmpdir(), dirName));
  mkdirSync(path.join(dir, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = ['douyin-portrait'];
  project.sourceVideo = { path: path.relative(dir, videoPath) };
  project.tcx = { path: path.relative(dir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  project.output = { path: './out/final.mp4', fps: 30, codec: 'libx264', pixFmt: 'yuv420p' };

  const projectPath = path.join(dir, 'project.json');
  writeFileSync(projectPath, JSON.stringify(project, null, 2));
  return { dir, projectPath, outputPath: path.join(dir, 'out', 'final.mp4'), videoPath };
}

function readProgress(filePath) {
  return parseProgressEvents(readFileSync(filePath, 'utf8'));
}

/** 每条事件都必须是完整快照。 */
function assertCompleteSnapshots(events) {
  for (const event of events) {
    assert.equal(event.type, 'progress');
    assert.ok(['hud-frame', 'ffmpeg-encode', 'done'].includes(event.stage));
    assert.ok(Number.isFinite(event.hud.currentFrame));
    assert.ok(Number.isFinite(event.hud.totalFrames));
    assert.ok(Number.isFinite(event.hud.pct));
    assert.ok(Number.isFinite(event.ffmpeg.processedTimeMs));
    assert.ok(Number.isFinite(event.ffmpeg.totalTimeMs));
    assert.ok(Number.isFinite(event.ffmpeg.pct));
    assert.ok(Number.isFinite(event.overallPct));
  }
}

test('成功出片：NDJSON 完整快照、单调不减、最后一条才 done/100，且文件保留', { timeout: 180000 }, async () => {
  const { projectPath, outputPath, videoPath, dir } = makeProject({
    videoKey: 'progress-cli-portrait',
    seconds: 3,
  });
  const progressFile = path.join(dir, 'state', 'progress.ndjson');

  const { code, stdout, stderr } = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--progress-file', progressFile,
  ]);

  assert.equal(code, 0, stderr);
  assert.match(stdout, /成片\s+/, '不传参数时的中文报告仍要正常输出');
  assert.equal(existsSync(progressFile), true, '显式传入的进度文件必须在渲染后保留');
  assert.equal(existsSync(outputPath), true);

  const events = readProgress(progressFile);
  assert.ok(events.length >= 2, `事件太少：${events.length}`);
  assertCompleteSnapshots(events);

  const sourceDurationSec = (() => {
    const probe = spawnSync('ffprobe', [
      '-v', 'error', '-show_format', '-print_format', 'json', videoPath,
    ], { encoding: 'utf8' });
    return Number(JSON.parse(probe.stdout).format.duration);
  })();
  for (const event of events) {
    assert.equal(event.hud.totalFrames, 90);
    assert.ok(
      Math.abs(event.ffmpeg.totalTimeMs - sourceDurationSec * 1000) <= 34,
      `FFmpeg 总时长应取源视频 format.duration，实际 ${event.ffmpeg.totalTimeMs} ms`,
    );
  }

  let previous = -1;
  for (const event of events) {
    assert.ok(event.overallPct >= previous, `总体进度回退：${previous} → ${event.overallPct}`);
    assert.ok(event.overallPct <= 99 || event.stage === 'done');
    previous = event.overallPct;
  }

  assert.equal(events[0].stage, 'hud-frame');
  assert.ok(events.some((event) => event.stage === 'ffmpeg-encode'), '3 s 素材应观察到编码阶段');

  const last = events[events.length - 1];
  assert.equal(last.stage, 'done');
  assert.equal(last.overallPct, 100);
  assert.equal(last.hud.currentFrame, 90);
  assert.equal(events.filter((event) => event.stage === 'done').length, 1);
});

test('不传 --progress-file 时 stdout、stderr 与退出码逐字节一致', { timeout: 180000 }, async () => {
  const { projectPath, dir } = makeProject({ videoKey: 'progress-cli-same', seconds: 1 });
  const progressFile = path.join(dir, 'progress.ndjson');
  const baseArgs = ['--project', projectPath, '--preset', 'douyin-portrait'];

  const withFlag = await runCliAsync([...baseArgs, '--progress-file', progressFile]);
  const withoutFlag = await runCliAsync(baseArgs);

  assert.equal(withFlag.code, withoutFlag.code);
  assert.equal(withFlag.stdout, withoutFlag.stdout, '进度通道不得往 stdout 写任何字节');
  assert.equal(withFlag.stderr, withoutFlag.stderr);
});

test('进度文件每次截断：旧内容与新任务绝不混在一起，父目录缺失可递归创建', { timeout: 180000 }, async () => {
  const { projectPath, dir } = makeProject({ videoKey: 'progress-cli-truncate', seconds: 1 });
  const progressFile = path.join(dir, 'deep', 'missing', 'progress.ndjson');

  const { code, stderr } = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--progress-file', progressFile,
  ]);
  assert.equal(code, 0, stderr);
  const firstRun = readProgress(progressFile);
  assert.equal(firstRun.at(-1).stage, 'done');

  // 塞一行旧任务残留 + 垃圾内容，再跑一次：旧行必须消失。
  writeFileSync(progressFile, `${readFileSync(progressFile, 'utf8')}{"type":"progress","stage":"done","overallPct":100,"stale":true}\n旧任务残留\n`);
  const second = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--progress-file', progressFile,
  ]);
  assert.equal(second.code, 0, second.stderr);

  const text = readFileSync(progressFile, 'utf8');
  assert.equal(text.includes('旧任务残留'), false);
  assert.equal(text.includes('"stale"'), false);
  const events = parseProgressEvents(text);
  assert.ok(events.length >= 2);
  assert.equal(events.at(-1).stage, 'done');
});

test('--dry-run 不启动 FFmpeg：不创建进度文件，stdout 与不传参数一致', { timeout: 120000 }, async () => {
  const { projectPath, dir } = makeProject({ videoKey: 'progress-cli-dry', seconds: 1 });
  const progressFile = path.join(dir, 'dry-run-progress.ndjson');
  const baseArgs = ['--project', projectPath, '--preset', 'douyin-portrait', '--dry-run'];

  const plain = await runCliAsync(baseArgs);
  const withFlag = await runCliAsync([...baseArgs, '--progress-file', progressFile]);

  assert.equal(withFlag.code, 0, withFlag.stderr);
  assert.equal(withFlag.stdout, plain.stdout);
  assert.equal(existsSync(progressFile), false, '--dry-run 没有编码阶段，不该假装写进度');
});

test('不可写的进度文件路径：渲染启动前以退出码 2 失败，成片不产生', { timeout: 60000 }, async () => {
  const { projectPath, outputPath, dir } = makeProject({ videoKey: 'progress-cli-unwritable', seconds: 1 });
  const occupied = path.join(dir, 'occupied');
  writeFileSync(occupied, 'not a directory');

  const { code, stderr } = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--progress-file', path.join(occupied, 'progress.ndjson'),
  ]);

  assert.equal(code, 2);
  assert.match(stderr, /错误：无法创建进度文件/);
  assert.equal(existsSync(outputPath), false, '失败必须发生在渲染启动之前');
});

test('FFmpeg 失败退出：不产生 done 事件，退出码仍为 3', { timeout: 120000 }, async () => {
  const { projectPath, dir } = makeProject({ videoKey: 'progress-cli-fail', seconds: 1 });
  const progressFile = path.join(dir, 'progress.ndjson');

  // 成片写到不存在的深层目录：FFmpeg 启动后立刻失败。
  const { code, stderr } = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--out', path.join(dir, 'no-such-dir', 'final.mp4'),
    '--progress-file', progressFile,
  ]);

  assert.equal(code, 3, stderr);
  const events = readProgress(progressFile);
  assert.ok(events.length > 0, '失败前也应留下已发生的进度');
  assert.equal(events.some((event) => event.stage === 'done'), false, '失败不得伪装成完成');
  assert.equal(events.some((event) => event.overallPct === 100), false);
});

test('FFmpeg 退出 0 但成片规格不符：不发 done，以退出码 3 失败', { timeout: 180000 }, async () => {
  const { projectPath, dir, outputPath } = makeProject({
    videoKey: 'progress-cli-bad-output',
    seconds: 1,
  });
  const progressFile = path.join(dir, 'progress.ndjson');

  // 假 ffprobe：对源视频放行（走真 ffprobe），对成片返回明显错误的时长。
  const realFfprobe = spawnSync('which', ['ffprobe'], { encoding: 'utf8' }).stdout.trim();
  const binDir = path.join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const fakeProbe = path.join(binDir, 'ffprobe');
  writeFileSync(fakeProbe, [
    '#!/bin/sh',
    'case "$*" in',
    `  *${outputPath}*)`,
    '    echo \'{"streams":[{"codec_type":"video","width":1080,"height":1920,"avg_frame_rate":"30/1","duration":"60.000000"}],"format":{"duration":"60.000000"}}\'',
    '    exit 0',
    '    ;;',
    'esac',
    `exec ${realFfprobe} "$@"`,
    '',
  ].join('\n'));
  chmodSync(fakeProbe, 0o755);

  const { code, stderr } = await runCliAsync([
    '--project', projectPath,
    '--preset', 'douyin-portrait',
    '--progress-file', progressFile,
  ], { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } });

  assert.equal(code, 3, stderr);
  assert.match(stderr, /成片时长/);
  const events = readProgress(progressFile);
  assert.equal(events.some((event) => event.stage === 'done'), false);
  assert.equal(events.some((event) => event.overallPct === 100), false);
  // 成片本身是 FFmpeg 正常写出的，只是没通过校验；文件仍存在但不算完工。
  assert.equal(existsSync(outputPath), true);
});
