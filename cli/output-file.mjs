/**
 * 临时成片与原子替换（issue #34 / ADR-0006 修订 2「取消与输出保护」）。
 *
 * 规则只有一条，其它都是它的推论：**目标成片在整条链路全部通过前始终是上一次成功的成片**。
 *
 * - 正式渲染写到 `<dir>/.<basename>.partial-<pid>`：必须与目标成片同目录（同一文件系统），
 *   `rename` 才是原子替换；写到 `os.tmpdir()` 之类的别处，跨文件系统时 rename 会失败，
 *   就算成功也不是一次可见的切换。
 * - FFmpeg 正常退出 → 输出检查 → 报告生成，全部通过后才 `rename`。
 * - 失败 / 中断只删本次临时成片，**绝不删除或覆盖目标成片**；删不掉要把原因写出来
 *   （调用方据此在 stderr 与错误信息里留可诊断状态），不能假装清理成功。
 */
import { existsSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

import { probeVideo } from './ffprobe.mjs';

/** 临时成片的检查没过：属于出片失败（CLI 退出码 3），不是配置问题。 */
export class OutputCheckError extends Error {
  /** @param {string[]} issues 全部不符项（每行一条，供 stderr 逐行打印） */
  constructor(issues) {
    super(issues.join('\n'));
    this.name = 'OutputCheckError';
    this.issues = issues;
  }
}

/**
 * 本次渲染的临时成片路径：同目录、同文件系统，名字里带 pid 便于中断后认出残留物。
 * @param {string} outputPath 目标成片绝对路径
 * @param {number} [pid]
 */
export function tempOutputPath(outputPath, pid = process.pid) {
  const dir = path.dirname(outputPath);
  return path.join(dir, `.${path.basename(outputPath)}.partial-${pid}`);
}

/**
 * 落定前的输出检查：临时成片存在、非空，且 ffprobe 读回的规格与本次出片预期一致。
 *
 * 只信 ffprobe 的实测结果，不看 FFmpeg 的退出码——「退出码 0 但文件坏了 / 尺寸不对」
 * 正是这个检查要挡住的情况。帧数用 `-count_frames` 数实际帧，不用容器里的 `nb_frames`。
 *
 * @param {{
 *   tempPath: string, preset: { id: string, width: number, height: number },
 *   fps: number, totalFrames: number, probe?: typeof probeVideo,
 * }} options
 * @returns {object} ffprobe 实测结果（含帧数）
 */
export function verifyRenderedOutput({ tempPath, preset, fps, totalFrames, probe = probeVideo }) {
  const issues = [];

  if (!existsSync(tempPath)) {
    throw new OutputCheckError([`临时成片不存在：${tempPath}`]);
  }
  const { size } = statSync(tempPath);
  if (size <= 0) {
    throw new OutputCheckError([`临时成片是空文件（0 字节）：${tempPath}`]);
  }

  let actual;
  try {
    actual = probe(tempPath, { countFrames: true });
  } catch (error) {
    throw new OutputCheckError([`ffprobe 读不回临时成片：${error.message}`]);
  }

  if (actual.width !== preset.width || actual.height !== preset.height) {
    issues.push(
      `临时成片 ${actual.width}×${actual.height}，期望 ${preset.width}×${preset.height}（画布预设 ${preset.id}）`,
    );
  }
  if (actual.frames === null) {
    issues.push(`临时成片的帧数无法核对：${tempPath}`);
  } else if (actual.frames !== totalFrames) {
    issues.push(`临时成片 ${actual.frames} 帧，期望 ${totalFrames} 帧（= round(时长 × ${fps} fps)）`);
  }

  // 容器时长与「帧数 ÷ 帧率」不会逐位相等（`-t` 取整、音轨尾部），留一帧多一点余量。
  const expectedDurationSec = totalFrames / fps;
  const toleranceSec = Math.max(1 / fps, 0.1);
  if (!Number.isFinite(actual.durationSec)
      || Math.abs(actual.durationSec - expectedDurationSec) > toleranceSec) {
    issues.push(
      `临时成片时长 ${actual.durationSec} s，期望 ${expectedDurationSec.toFixed(3)} s（±${toleranceSec.toFixed(3)} s）`,
    );
  }

  if (issues.length > 0) throw new OutputCheckError(issues);
  return actual;
}

/**
 * 原子替换：`rename` 在同一文件系统内是「要么旧成片、要么新成片」的一次切换。
 * 失败时抛 `OutputCheckError`，临时成片仍留在原处，由调用方决定清理并留下诊断信息。
 */
export function commitRenderedOutput({ tempPath, outputPath }) {
  if (path.resolve(tempPath) === path.resolve(outputPath)) {
    throw new OutputCheckError(['临时成片路径与目标成片相同，拒绝替换（可能误删已有成片）']);
  }
  try {
    renameSync(tempPath, outputPath);
  } catch (error) {
    throw new OutputCheckError([`无法把临时成片替换成目标成片：${error.message}（${tempPath} → ${outputPath}）`]);
  }
}

/**
 * 删掉本次的临时成片。
 *
 * 返回 `{ removed, error }`：`error === null` 表示「不需要清理，或已清理干净」；
 * 有 `error` 时调用方必须把原因写进 stderr 与错误信息——清理失败是事实，不能吞掉。
 * 临时路径与目标成片相同这种异常输入直接拒绝，宁可留一个残留文件也不误删成片。
 *
 * @param {{ tempPath: string, outputPath: string }} options
 */
export function discardTempOutput({ tempPath, outputPath }) {
  if (path.resolve(tempPath) === path.resolve(outputPath)) {
    return {
      removed: false,
      error: new Error('临时成片路径与目标成片相同，拒绝删除（保护已有成片）'),
    };
  }
  try {
    unlinkSync(tempPath);
    return { removed: true, error: null };
  } catch (error) {
    // 本来就没写出来（校验阶段就失败）：没有残留物，无需清理。
    if (error.code === 'ENOENT') return { removed: false, error: null };
    return { removed: false, error };
  }
}
