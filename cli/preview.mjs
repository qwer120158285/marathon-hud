/**
 * 抽帧预览适配器（ADR-0007）：只枚举指定帧号，把同一共享核心产出的 HUD 交给
 * FFmpeg 叠到源视频同一帧号上，输出合成后的 PNG；不复制任何时间轴 / 插值 / alpha 规则。
 *
 * 帧号定义与正式渲染完全一致：`[0:v]fps=<fps>` 之后按 `select=eq(n\,<frame>)` 取帧，
 * 绝不用 `-ss` 近似 seek。每帧单独调用一次 FFmpeg，只处理指定帧，不做完整编码。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { encodePng } from './adapter.mjs';
import { buildPreviewFrameArgs } from './ffmpeg.mjs';
import {
  PREVIEW_MANIFEST_VERSION,
  previewFrameFileName,
  previewTimestamp,
} from './preview-naming.mjs';

export { DEFAULT_PREVIEW_FRAMES, PREVIEW_MANIFEST_VERSION, previewTimestamp } from './preview-naming.mjs';

/**
 * 选择要预览的帧号：首帧、尾帧必选，中间按视频时间均匀分布；总数不足时不重复。
 *
 * 时间点 `i × 总时长 / (count-1)` 换算回帧号后向下取整，因此不会越过尾帧；
 * 中间帧重复时去重后升序返回。
 *
 * @param {{ totalFrames: number, count: number }} options
 * @returns {number[]} 升序、无重复的帧号
 */
export function selectPreviewFrames({ totalFrames, count }) {
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    throw new RangeError(`总帧数必须是正整数，实际为 ${totalFrames}`);
  }
  if (!Number.isInteger(count) || count <= 0) {
    throw new RangeError(`抽帧数量必须是正整数，实际为 ${count}`);
  }

  if (count === 1) return [0];

  const frames = [];
  for (let index = 0; index < count; index += 1) {
    const frame = Math.min(
      totalFrames - 1,
      Math.floor((index * totalFrames) / (count - 1)),
    );
    if (frames[frames.length - 1] !== frame) frames.push(frame);
  }
  return frames;
}

/**
 * 解析预览目录：相对 project.json 所在目录；未指定时落在 `out/preview/<UTC 时间戳>/`。
 *
 * @param {{ projectDir: string, requested?: string, now?: Date }} options
 * @returns {string} 绝对路径
 */
export function resolvePreviewDir({ projectDir, requested, now }) {
  if (requested === undefined || requested === null || String(requested).trim() === '') {
    return path.join(projectDir, 'out/preview', previewTimestamp(now));
  }
  return path.resolve(projectDir, String(requested).trim());
}

/**
 * 单帧 FFmpeg 合成：把一张 HUD PNG 叠到源视频的指定帧号上，输出单张 PNG。
 * 失败时错误信息带帧号，便于定位是哪一张预览图出的问题。
 *
 * @param {{
 *   inputPath: string, hudPath: string, outputPath: string,
 *   fps: number, frame: number, width: number, height: number,
 *   ffmpegPath?: string, spawnImpl?: typeof spawn,
 * }} options
 * @returns {Promise<void>}
 */
export function runPreviewFrame({
  inputPath, hudPath, outputPath, fps, frame, width, height,
  ffmpegPath = 'ffmpeg', spawnImpl = spawn,
}) {
  const args = buildPreviewFrameArgs({
    inputPath, hudPath, outputPath, fps, frame, width, height,
  });

  return new Promise((resolve, reject) => {
    const child = spawnImpl(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;

    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });

    const fail = (message) => {
      if (settled) return;
      settled = true;
      reject(new Error(`预览第 ${frame} 帧（frame ${frame}）失败：${message}`));
    };

    child.once('error', (error) => fail(`无法启动 FFmpeg（${ffmpegPath}）：${error.message}`));
    child.once('close', (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        resolve();
        return;
      }
      const reason = code === null ? `信号 ${signal}` : `退出码 ${code}`;
      const excerpt = stderr.trim();
      fail(`FFmpeg ${reason}${excerpt === '' ? '' : `\n${excerpt}`}`);
    });
  });
}

/**
 * 渲染全部指定帧并写 manifest。
 *
 * 每帧都调用同一个共享核心的 `renderFrame(frame)`：时间轴映射、插值、有效区间、
 * 淡入淡出 alpha 与 HUD 绘制都由核心负责，本适配器只做编码与 FFmpeg 合成。
 *
 * @param {{
 *   renderer: { renderFrame(frame: number): { canvas: object } },
 *   videoPath: string,
 *   fps: number, width: number, height: number,
 *   frames: number[], dir: string,
 *   onFrame?: (frame: number, done: number, total: number) => void,
 *   ffmpegPath?: string, spawnImpl?: typeof spawn,
 * }} options
 * @returns {Promise<{frameIndex: number, timeSec: number, path: string}[]>}
 */
export async function renderPreviewFrames({
  renderer, videoPath, fps, width, height, frames, dir, onFrame,
  ffmpegPath, spawnImpl,
}) {
  mkdirSync(dir, { recursive: true });

  const entries = [];
  for (const [index, frame] of frames.entries()) {
    const hudPath = path.join(dir, `.hud-${frame}-${process.pid}.png`);
    const pngPath = path.join(dir, previewFrameFileName(frame));

    // HUD 画布编码成 PNG 再交给 FFmpeg；透明区域保留，区间外帧不改变源画面。
    writeFileSync(hudPath, encodePng(renderer.renderFrame(frame).canvas));

    try {
      await runPreviewFrame({
        inputPath: videoPath,
        hudPath,
        outputPath: pngPath,
        fps,
        frame,
        width,
        height,
        ffmpegPath,
        spawnImpl,
      });
    } catch (error) {
      // 失败只清理本次未完成的 PNG，不碰上一次正式成片（预览根本不写正式目录）。
      rmSync(pngPath, { force: true });
      throw error;
    } finally {
      rmSync(hudPath, { force: true });
    }

    entries.push({ frameIndex: frame, timeSec: frame / fps, path: pngPath });
    onFrame?.(frame, index + 1, frames.length);
  }

  return entries;
}

/**
 * 写 manifest.json：每张图记录帧号与视频时间点。
 *
 * @param {{ dir: string, project, preset, fps, totalFrames, frames: object[], now?: Date }} options
 * @returns {object} 写入的 manifest 对象
 */
export function writePreviewManifest({
  dir, project, preset, fps, totalFrames, frames, now = new Date(),
}) {
  const manifest = {
    version: PREVIEW_MANIFEST_VERSION,
    generatedAt: now.toISOString(),
    project,
    preset,
    fps,
    totalFrames,
    frames,
  };
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
