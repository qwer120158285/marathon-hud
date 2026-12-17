/**
 * 受管合成任务（Phase 3 工作项 4/6）：3D 帧 + HUD 帧 → 叠加 → 单路 FFmpeg → 原子输出。
 *
 * 复用 Phase 0 的监管语义（ADR-0026 决策 6/8、ADR-0008）：
 * - 两端渲染器与编码器都在本任务创建，成功/失败/取消都在 finally 关闭；
 * - 目标成片在整条链路通过前始终是上一次成功的成片（临时文件 + 原子替换）；
 * - 取消在每帧前检查，取消后清临时文件，不写半成品；
 * - 进度只在帧真正交给 sink（含背压等待）之后上报。
 */
import { compositeFrame } from './composite.mjs';
import { tempOutputPath, discardTempOutput, commitRenderedOutput } from '../../../cli/output-file.mjs';

export class CompositionError extends Error {
  constructor(message, { cause = null, cancelled = false } = {}) {
    super(message, cause === null ? undefined : { cause });
    this.name = 'CompositionError';
    this.cancelled = cancelled;
  }
}

function checkCancelled(signal) {
  if (signal?.aborted === true) {
    throw new CompositionError('合成任务已取消', {
      cancelled: true,
      cause: signal.reason instanceof Error ? signal.reason : null,
    });
  }
}

async function writeWithBackpressure(sink, buffer) {
  const pending = sink.write(buffer);
  if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
    await pending;
  } else if (pending === false) {
    if (typeof sink.drain !== 'function') {
      throw new CompositionError('sink.write 返回 false 但没有 drain()，无法等待背压');
    }
    await sink.drain();
  }
}

/**
 * @param {{
 *   plan: object, outputPath: string,
 *   sceneFactory: (plan) => {renderFrame(index): Buffer, close?(): Promise<void>},
 *   hudFactory: (plan) => {renderFrame(index): Buffer, close?(): Promise<void>},
 *   encoderFactory: (tempPath) => {sink, finish(), abort()},
 *   probe?: (path, opts) => object,
 *   signal?: AbortSignal,
 *   onFrame?: (frame, totalFrames) => void,
 * }} options
 */
export async function runComposition({
  plan,
  outputPath,
  sceneFactory,
  hudFactory,
  encoderFactory,
  probe = null,
  signal,
  onFrame = null,
}) {
  checkCancelled(signal);
  const tempPath = tempOutputPath(outputPath);
  let scene = null;
  let hud = null;
  let encoder = null;
  let committed = false;

  try {
    scene = await sceneFactory(plan);
    hud = await hudFactory(plan);
    encoder = await encoderFactory(tempPath);

    for (let frame = 0; frame < plan.totalFrames; frame += 1) {
      checkCancelled(signal);
      const sceneFrame = await scene.renderFrame(frame);
      const hudFrame = await hud.renderFrame(frame);
      // 尺寸在叠加纯函数里逐帧校验：任一流中途换尺寸都会在这里被挡下。
      const composed = compositeFrame(sceneFrame, hudFrame);
      await writeWithBackpressure(encoder.sink, composed);
      if (onFrame !== null) onFrame(frame, plan.totalFrames);
    }
    checkCancelled(signal);

    await encoder.finish();
    checkCancelled(signal);

    if (probe !== null) {
      const actual = probe(tempPath, { countFrames: true });
      if (actual.width !== plan.width || actual.height !== plan.height) {
        throw new CompositionError(
          `成片尺寸 ${actual.width}×${actual.height}，期望 ${plan.width}×${plan.height}`,
        );
      }
      if (actual.frames !== plan.totalFrames) {
        throw new CompositionError(`成片帧数 ${actual.frames}，期望 ${plan.totalFrames}`);
      }
    }

    commitRenderedOutput({ tempPath, outputPath });
    committed = true;
    return { ok: true, frames: plan.totalFrames, outputPath };
  } catch (error) {
    if (error instanceof CompositionError) throw error;
    throw new CompositionError(`合成失败：${error.message}`, {
      cause: error,
      cancelled: signal?.aborted === true,
    });
  } finally {
    try { encoder?.abort?.(); } catch { /* 已退出 */ }
    try { await scene?.close?.(); } catch { /* 已退出 */ }
    try { await hud?.close?.(); } catch { /* 已退出 */ }
    if (!committed) {
      const { error } = discardTempOutput({ tempPath, outputPath });
      if (error !== null) {
        process.stderr.write(`警告：无法清理临时成片 ${tempPath}：${error.message}\n`);
      }
    }
  }
}
