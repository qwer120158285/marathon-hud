/**
 * 10 bit 素材的预览 CLI 进程级验收（#49）。
 *
 * 接缝：真实 CLI 子进程 + 现场合成的 HEVC Main10 样本 + 产物事实。
 * 预览必须成功写出 PNG 与 manifest，stderr 给出含色深结论的提示；
 * 同一素材走 --out 仍在 ffprobe 环节被拒（不启动真实编码）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { CLI_PATH } from './helpers/cli.mjs';
import { projectWithVideo, videoWorkDir } from './helpers/video.mjs';

/** lavfi + libx265 现场合成约 1 s 的 10 bit 样本（pix_fmt 由 x265 的 10bit 构建产出）。 */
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

  const probe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'json', file,
  ], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const stream = JSON.parse(probe.stdout).streams[0];
  assert.equal(stream.codec_name, 'hevc');
  assert.equal(stream.pix_fmt, 'yuv420p10le');
  return file;
}

test('10 bit 素材抽帧预览成功、写出 PNG 与 manifest，并给出色深提示；出片仍被拒', { timeout: 180000 }, () => {
  const video = make10BitVideo();
  const projectPath = projectWithVideo(video, (project) => {
    project.targetPresets = ['douyin-portrait'];
  });
  const projectDir = path.dirname(projectPath);

  const preview = spawnSync(process.execPath, [
    CLI_PATH,
    '--project', projectPath, '--preset', 'douyin-portrait',
    '--preview', '--preview-frames', '2', '--preview-dir', './out/preview',
  ], { cwd: projectDir, encoding: 'utf8' });

  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /预览完成/);

  const previewDir = path.join(projectDir, 'out/preview');
  const manifest = JSON.parse(readFileSync(path.join(previewDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.frames.map((entry) => entry.frameIndex), [0, 29]);
  for (const entry of manifest.frames) {
    assert.ok(existsSync(entry.path), `预览图缺失：${entry.path}`);
  }

  const hint = preview.stderr;
  assert.match(hint, /10 bit/);
  assert.match(hint, /yuv420p10le/);
  assert.match(hint, /出片前需准备 8 bit 副本/);

  // 同一素材出片仍在校验环节被拒；错误文本保持既有语义。
  const render = spawnSync(process.execPath, [
    CLI_PATH,
    '--project', projectPath, '--preset', 'douyin-portrait',
    '--out', path.join(projectDir, 'out/final.mp4'),
  ], { cwd: projectDir, encoding: 'utf8' });

  assert.equal(render.status, 2, render.stderr);
  assert.match(render.stderr, /合成源色深 10 bit（hevc yuv420p10le）/);
  assert.match(render.stderr, /请先转成 8 bit 素材再出片/);
  assert.match(render.stderr, /ffmpeg/);
  assert.match(render.stderr, /-pix_fmt yuv420p/);
  assert.match(render.stderr, /-c:a copy/);
  assert.equal(existsSync(path.join(projectDir, 'out/final.mp4')), false);
});
