/**
 * 渲染进度通道——**文件快照**版（spec #19「渲染进度协议」、ticket #24）。
 *
 * 与 spec #30 的 `cli/progress.mjs`（stdout 事件流，`--progress`）是两条并存的通道：
 * 本模块由 `--progress-file` 驱动，写一条条完整快照供外部工具轮询；
 * 编辑器与任务控制面用的是 stdout 事件流。
 *
 * 机器可读通道写成 NDJSON：一行一条**完整快照**，消费者不必拼接历史事件，
 * 漏读任意一条也不会丢掉某个百分比。字段名自带单位：
 * - `hud.currentFrame` / `hud.totalFrames` 单位是帧；
 * - `ffmpeg.processedTimeMs` / `ffmpeg.totalTimeMs` 单位是毫秒。
 *
 * 总体进度 = 0.3 × P_HUD + 0.7 × P_FFmpeg；FFmpeg 首次报告前退回帧比例。
 * 已发布值作为下限（单调不减），并钳制在 0–99；只有显式 `complete()` 才写 done / 100。
 *
 * 文件生命周期按所有权区分：CLI 显式传入的路径由 CLI 打开（截断）并保留，
 * 服务自建的临时文件由服务按任务清理——本模块只负责写，不删除任何文件。
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';

/** HUD 帧生成阶段的权重。 */
export const HUD_WEIGHT = 0.3;
/** FFmpeg 编码阶段的权重。 */
export const FFMPEG_WEIGHT = 0.7;
/** 运行中总体进度的上限：100 只留给最终 done 事件。 */
export const MAX_RUNNING_PCT = 99;
/** 进度事件类型（NDJSON 每行的 `type`）。 */
export const PROGRESS_EVENT_TYPE = 'progress';
/** 进度阶段：只表示当前正在推进的那一个。 */
export const PROGRESS_STAGES = Object.freeze(['hud-frame', 'ffmpeg-encode', 'done']);

/** 进度文件不可创建 / 不可写：渲染启动前就失败，由 CLI 转成退出码 2。 */
export class ProgressFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProgressFileError';
  }
}

/** 保留两位小数：写进文件的百分比要稳定、可比较，避免浮点尾巴。 */
function round2(value) {
  return Math.round(value * 100) / 100;
}

/** 数值钳制。 */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * 打开进度文件：递归创建父目录，以截断模式打开（旧内容绝不残留）。
 *
 * 打开失败（路径是文件、目录不可写、权限不足）时抛 `ProgressFileError`：
 * CLI 在启动渲染之前就报错，不进入渲染流程。
 *
 * @param {string} filePath 进度文件路径（CLI 传入时已解析为绝对路径）
 * @returns {{ filePath: string, write(line: string): void, close(): void }}
 */
export function openProgressChannel(filePath) {
  const directory = path.dirname(filePath);
  try {
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw new ProgressFileError(
      `无法创建进度文件：${filePath}（父目录 ${directory} 无法创建：${error.message}）`,
    );
  }

  let fd;
  try {
    // 'w' = 截断模式：每次渲染都从空文件开始，不与上一次任务的 NDJSON 混在一起。
    fd = openSync(filePath, 'w');
  } catch (error) {
    throw new ProgressFileError(`无法创建进度文件：${filePath}（${error.message}）`);
  }

  let closed = false;

  return {
    filePath,
    write(line) {
      if (closed) throw new ProgressFileError(`进度文件已关闭：${filePath}`);
      try {
        writeSync(fd, line);
      } catch (error) {
        throw new ProgressFileError(`无法写入进度文件：${filePath}（${error.message}）`);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        closeSync(fd);
      } catch {
        // 关闭失败没有可补救的动作，也不影响已经落盘的内容。
      }
    },
  };
}

/**
 * 创建进度上报器：把 `hudFrame` / `ffmpegTime` / `complete` 转成 NDJSON 事件。
 *
 * 事件按其整数值去重（同一整数百分比不重复写），既保证阶段边界与 100% 帧一定落盘，
 * 又不让 90 分钟素材写出几十万行。
 *
 * @param {{
 *   channel: { write(line: string): void },
 *   totalFrames: number,
 *   totalTimeMs: number,
 * }} options
 * @returns {{
 *   hudFrame(currentFrame: number): void,
 *   ffmpegTime(processedTimeMs: number): void,
 *   complete(): void,
 *   close(): void,
 *   lastOverallPct: number,
 * }}
 */
export function createProgressReporter({ channel, totalFrames, totalTimeMs }) {
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    throw new RangeError(`总帧数必须是正整数，实际为 ${totalFrames}`);
  }
  if (!Number.isFinite(totalTimeMs) || totalTimeMs <= 0) {
    throw new RangeError(`FFmpeg 总时长必须是正数（毫秒），实际为 ${totalTimeMs}`);
  }

  let hudFrames = 0;
  let ffmpegMs = 0;
  let ffmpegStarted = false;
  let completed = false;
  let closed = false;
  let publishedPct = 0;
  let lastKey = null;

  function snapshot() {
    const hudPct = round2((hudFrames / totalFrames) * 100);
    const ffmpegPct = ffmpegStarted ? round2(clamp((ffmpegMs / totalTimeMs) * 100, 0, 100)) : 0;

    if (completed) {
      return {
        type: PROGRESS_EVENT_TYPE,
        stage: 'done',
        hud: { currentFrame: totalFrames, totalFrames, pct: 100 },
        ffmpeg: { processedTimeMs: ffmpegMs, totalTimeMs, pct: ffmpegPct },
        overallPct: 100,
      };
    }

    const weighted = HUD_WEIGHT * hudPct + FFMPEG_WEIGHT * ffmpegPct;
    const raw = ffmpegStarted ? weighted : hudPct;
    publishedPct = Math.max(publishedPct, round2(clamp(raw, 0, MAX_RUNNING_PCT)));

    return {
      type: PROGRESS_EVENT_TYPE,
      stage: hudFrames < totalFrames ? 'hud-frame' : 'ffmpeg-encode',
      hud: { currentFrame: hudFrames, totalFrames, pct: hudPct },
      ffmpeg: { processedTimeMs: ffmpegMs, totalTimeMs, pct: ffmpegPct },
      overallPct: publishedPct,
    };
  }

  function emit({ force = false } = {}) {
    // 关闭之后 FFmpeg 的 stdout 可能还会送来最后几块进度：静默丢弃，
    // 绝不能在这里抛错把已归档的失败/成功结果盖成未捕获异常。
    if (closed) return;
    const event = snapshot();
    // 按整数百分比去重：长素材（162000 帧）不会写出几十万行，事件粒度仍是 1%。
    // 阶段切换与 done 天然带来新的整数，不会被去重吞掉。
    const key = JSON.stringify([
      event.stage,
      Math.floor(event.hud.pct),
      Math.floor(event.ffmpeg.pct),
      Math.floor(event.overallPct),
    ]);
    if (!force && key === lastKey) return;
    lastKey = key;
    channel.write(`${JSON.stringify(event)}\n`);
  }

  const reporter = {
    /** 已写完第 n 帧（从 1 开始）；乱序/回退输入不会让计数倒退。 */
    hudFrame(currentFrame) {
      if (completed) return;
      const value = clamp(Math.round(currentFrame), 0, totalFrames);
      if (value <= hudFrames) return;
      hudFrames = value;
      emit();
    },
    /** FFmpeg 已处理到的媒体时长（毫秒）。 */
    ffmpegTime(processedTimeMs) {
      if (completed) return;
      if (!Number.isFinite(processedTimeMs)) return;
      // 4.4.1 的第一个进度块就是 out_time_us=0：那不算「已开始报告进度」，
      // 否则加权会把刚开始的总体进度按 0.3 折掉、白落一个平台期。
      if (processedTimeMs > 0) ffmpegStarted = true;
      ffmpegMs = Math.max(ffmpegMs, Math.max(0, processedTimeMs));
      emit();
    },
    /** 只有在 FFmpeg 成功退出且成片校验通过后才允许调用。 */
    complete() {
      if (completed) return;
      completed = true;
      publishedPct = 100;
      emit({ force: true });
    },
    close() {
      if (closed) return;
      closed = true;
      channel.close();
    },
    get lastOverallPct() {
      return completed ? 100 : publishedPct;
    },
  };

  // 第一条事件用零快照打底：消费者从文件第一行起就能看到三个阶段的完整状态。
  emit({ force: true });
  return reporter;
}

/**
 * 解析 NDJSON 进度文件：忽略空行与未写完的尾行（服务轮询时可能读到半个 JSON）。
 *
 * @param {string} text
 * @returns {object[]} 事件数组（字段形状同 `createProgressReporter` 写出的快照）
 */
export function parseProgressEvents(text) {
  if (typeof text !== 'string' || text === '') return [];
  const events = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // 尾行被截断（写入进行中）：跳过，不把已写事件作废。
    }
  }
  return events;
}
