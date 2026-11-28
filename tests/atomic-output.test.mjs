/**
 * 临时成片与原子替换（issue #34 / docs/adr/0006 修订 2「取消与输出保护」）。
 *
 * 口径：使用者启动渲染后，目标成片在整条链路全部通过前始终是上一次成功的成片；
 * 只有新成片通过全部检查才一次性替换；失败与中断都不删不覆盖已有成片。
 *
 * 接缝：真实 CLI 子进程 + 文件系统事实（文件内容、临时文件名与所在目录、退出码、stderr）。
 * 不 stub FFmpeg、不读模块内部变量——这里断言的全是使用者能观察到的东西。
 *
 * 期望值来源：
 * - 临时成片命名与落点：CONTEXT §4.5（`<dir>/.<basename>.partial-<pid>`，同目录）；
 * - 成片规格（宽高 / 帧数 / 时长）：画布预设 + `output.fps` × 源视频时长，用 ffprobe 实测；
 * - 「失败 / 中断不碰已有成片」：哨兵内容的逐字节比对。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CLI_PATH, REPO_ROOT, readValidProject } from './helpers/cli.mjs';
import { makeVideo } from './helpers/video.mjs';
import { resolvePreset } from '../shared/presets.js';

const PRESET = resolvePreset('douyin-portrait');

/** 上一版成片的替代物：只要它还在，就说明「旧成片没被动过」。 */
const SENTINEL = 'SENTINEL：上一次成功成片的字节，绝不能被失败或中断的这一次改写。\n';

/**
 * 临时工程目录：源视频 + TCX + project.json，成片固定写到 `out/final.mp4`。
 * 与 e2e 用例同形，但这里更关心「成片目录里还有什么文件」。
 */
function makeProject({ videoPath, output = './out/final.mp4', fps = 30 }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'marathon-hud-atomic-'));
  mkdirSync(path.join(dir, 'out'), { recursive: true });

  const project = readValidProject();
  project.targetPresets = ['douyin-portrait'];
  project.sourceVideo = { path: path.relative(dir, videoPath) };
  project.tcx = { path: path.relative(dir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  project.output = { path: output, fps, codec: 'libx264', pixFmt: 'yuv420p' };

  const projectPath = path.join(dir, 'project.json');
  writeFileSync(projectPath, JSON.stringify(project, null, 2));
  return { dir, projectPath, outputPath: path.resolve(dir, output) };
}

/** 异步跑 CLI：`spawnSync` 会卡住事件循环，中断用例必须能并发控制子进程。 */
function spawnCli(args) {
  const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { out.stdout += chunk; });
  child.stderr.on('data', (chunk) => { out.stderr += chunk; });

  const closed = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal, ...out }));
  });
  return { child, closed };
}

/** 跑完一次 CLI，带超时（挂住就杀掉，而不是让 node:test 干等）。 */
async function runCli(args, { timeoutMs = 120000 } = {}) {
  const { child, closed } = spawnCli(args);
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const result = await closed;
  clearTimeout(timer);
  assert.notEqual(result.signal, 'SIGKILL', `CLI 超过 ${timeoutMs} ms 未结束\n${result.stderr}`);
  return result;
}

/** 目录里所有临时成片残留（`*.partial-*`）。 */
function partialFiles(dir) {
  return readdirSync(dir).filter((name) => name.includes('.partial-'));
}

/** 轮询等待条件成立；超时返回 false，由调用方给出可诊断断言。 */
async function waitFor(predicate, { timeoutMs = 120000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
  }
  return false;
}

/** ffprobe 实测成片规格：宽高、帧数（逐帧数出来的）、时长。 */
function probeOutput(filePath) {
  const result = spawnSync('ffprobe', [
    '-v', 'error',
    '-count_frames',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,nb_read_frames',
    '-show_entries', 'format=duration',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `ffprobe 无法读取成片 ${filePath}：${result.stderr}`);
  const json = JSON.parse(result.stdout);
  const stream = (json.streams ?? [])[0];
  assert.ok(stream !== undefined, `成片里没有视频流：${filePath}`);
  return {
    width: Number(stream.width),
    height: Number(stream.height),
    frames: Number(stream.nb_read_frames),
    durationSec: Number(json.format?.duration),
  };
}

/** 成片必须能完整解码。 */
function assertDecodable(filePath) {
  const result = spawnSync('ffmpeg', ['-v', 'error', '-i', filePath, '-f', 'null', '-'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `成片无法解码：${result.stderr}`);
  assert.equal(result.stderr.trim(), '', `解码时报错：${result.stderr}`);
}

/** 4 s 竖屏素材：够长，能稳定观察到「临时成片存在、而目标成片还没被换掉」的窗口。 */
function longPortraitVideo() {
  return makeVideo({
    key: 'atomic-portrait-green-4s',
    width: PRESET.width,
    height: PRESET.height,
    seconds: 4,
    fps: 30,
    color: '0x2E8B57',
  });
}

test('成功渲染：临时成片存在期间目标成片仍是上一版，全部通过后一次性替换', { timeout: 240000 }, async () => {
  const videoPath = longPortraitVideo();
  const { dir, projectPath, outputPath } = makeProject({ videoPath });
  const targetDir = path.dirname(outputPath);
  writeFileSync(outputPath, SENTINEL);

  try {
    const { child, closed } = spawnCli(['--project', projectPath, '--preset', 'douyin-portrait']);

    // 渲染进行中：临时成片已经出现，而目标成片必须还是哨兵内容。
    let observedPartial = null;
    let replacedTooEarly = false;
    await waitFor(() => {
      const partials = partialFiles(targetDir);
      if (partials.length === 0) return false;
      observedPartial = partials[0];
      if (readFileSync(outputPath, 'utf8') !== SENTINEL) replacedTooEarly = true;
      return true;
    });

    const result = await closed;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      observedPartial !== null,
      `渲染过程中没有观察到临时成片（期望 ${targetDir}/.final.mp4.partial-<pid>）`,
    );
    assert.equal(observedPartial, `.final.mp4.partial-${child.pid}`, '临时成片命名或落点不符合口径');
    assert.equal(replacedTooEarly, false, '临时成片还没通过检查，目标成片就已经被改写了');

    // 报告只暴露目标成片路径：临时文件名是内部细节。
    assert.ok(result.stdout.includes(outputPath), `报告里没有成片路径：\n${result.stdout}`);
    assert.doesNotMatch(result.stdout, /partial/, '报告里不应出现临时成片文件名');
    assert.doesNotMatch(result.stderr, /partial/, '成功路径不应在 stderr 里提到临时成片');

    // 目标成片换成了合法的新成片：规格与预设一致，帧数 = round(4 s × 30 fps)。
    assert.notEqual(readFileSync(outputPath, 'utf8'), SENTINEL);
    const probe = probeOutput(outputPath);
    assert.equal(probe.width, PRESET.width);
    assert.equal(probe.height, PRESET.height);
    assert.equal(probe.frames, 120, '帧数必须等于 round(4 × 30)');
    assert.ok(Math.abs(probe.durationSec - 4) < 0.1, `时长应为 4 s，实际 ${probe.durationSec}`);
    assertDecodable(outputPath);

    // 一次性替换：目录里不留任何临时成片。
    assert.deepEqual(partialFiles(targetDir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('渲染失败：目标成片逐字节不变，退出码非 0，stderr 可诊断，临时成片被清理', { timeout: 240000 }, async () => {
  const videoPath = makeVideo({
    key: 'e2e-portrait-green',
    width: PRESET.width,
    height: PRESET.height,
    seconds: 1,
    fps: 30,
    color: '0x2E8B57',
  });
  const { dir, projectPath, outputPath } = makeProject({ videoPath });
  const targetDir = path.dirname(outputPath);
  writeFileSync(outputPath, SENTINEL);

  // 损坏的源视频：`+faststart` 把 moov 放到文件头，截掉尾部后 ffprobe 仍报完整时长
  // （导出前校验通过），但 FFmpeg 解码到中途必然失败——一次「临时成片已经写出」的失败。
  const faststart = path.join(dir, 'faststart-source.mp4');
  const brokenSource = path.join(dir, 'broken-source.mp4');
  const remux = spawnSync('ffmpeg', [
    '-v', 'error', '-y', '-i', videoPath, '-c', 'copy', '-movflags', '+faststart', faststart,
  ], { encoding: 'utf8' });
  assert.equal(remux.status, 0, remux.stderr);
  const bytes = readFileSync(faststart);
  writeFileSync(brokenSource, bytes.subarray(0, Math.floor(bytes.length * 0.45)));

  const project = JSON.parse(readFileSync(projectPath, 'utf8'));
  project.sourceVideo = { path: path.relative(dir, brokenSource) };
  writeFileSync(projectPath, JSON.stringify(project, null, 2));

  try {
    const { code, stderr } = await runCli(['--project', projectPath, '--preset', 'douyin-portrait']);

    assert.notEqual(code, 0, '损坏的源视频不应成功出片');
    assert.equal(readFileSync(outputPath, 'utf8'), SENTINEL, '失败时不得删除或覆盖已有成片');
    // 可诊断：说得清是 FFmpeg 哪一步挂的，而不是「未知错误」。
    assert.match(stderr, /错误：/, `stderr 里没有错误说明：\n${stderr}`);
    assert.match(stderr, /ffmpeg|FFmpeg/, `stderr 里没有指出 FFmpeg 环节：\n${stderr}`);
    assert.deepEqual(partialFiles(targetDir), [], '失败后不得残留临时成片');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('渲染中断：SIGTERM 后目标成片不变、临时成片被清理，进程以非 0 退出码结束', { timeout: 240000 }, async () => {
  const videoPath = longPortraitVideo();
  const { dir, projectPath, outputPath } = makeProject({ videoPath });
  const targetDir = path.dirname(outputPath);
  writeFileSync(outputPath, SENTINEL);

  try {
    const { child, closed } = spawnCli(['--project', projectPath, '--preset', 'douyin-portrait']);

    // 临时成片出现 = FFmpeg 已经打开输出文件、帧循环正在写帧：此刻才是真正的「渲染进行中」。
    const seen = await waitFor(() => partialFiles(targetDir).length > 0);
    assert.ok(seen, `渲染没有开始写临时成片（${targetDir}/.final.mp4.partial-<pid>）`);

    // 同目录同文件系统：临时成片就在目标成片旁边，rename 才可能是原子操作。
    const partialName = partialFiles(targetDir)[0];
    assert.equal(partialName, `.final.mp4.partial-${child.pid}`);
    assert.equal(path.dirname(path.join(targetDir, partialName)), targetDir);
    assert.ok(existsSync(path.join(targetDir, partialName)));

    child.kill('SIGTERM');
    const result = await closed;

    assert.equal(typeof result.code, 'number', `进程被信号 ${result.signal} 杀掉，没有走自己的收尾逻辑`);
    assert.notEqual(result.code, 0, '中断不能算成功');
    assert.equal(readFileSync(outputPath, 'utf8'), SENTINEL, '中断时不得删除或覆盖已有成片');
    assert.deepEqual(partialFiles(targetDir), [], '中断后不得残留临时成片');
    assert.match(result.stderr, /中断|取消|SIGTERM/, `stderr 里没有中断说明：\n${result.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--out 指向全新路径时正常新建，且目录里不留临时成片', { timeout: 240000 }, async () => {
  const videoPath = makeVideo({
    key: 'e2e-portrait-green',
    width: PRESET.width,
    height: PRESET.height,
    seconds: 1,
    fps: 30,
    color: '0x2E8B57',
  });
  const { dir, projectPath } = makeProject({ videoPath });
  const fresh = path.join(dir, 'out', 'brand-new.mp4');

  try {
    const { code, stderr } = await runCli([
      '--project', projectPath, '--preset', 'douyin-portrait', '--out', fresh,
    ]);

    assert.equal(code, 0, stderr);
    assert.ok(existsSync(fresh), '--out 指定的新文件没有写出来');
    const probe = probeOutput(fresh);
    assert.equal(probe.frames, 30);
    assert.equal(probe.width, PRESET.width);
    assert.deepEqual(partialFiles(path.dirname(fresh)), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
