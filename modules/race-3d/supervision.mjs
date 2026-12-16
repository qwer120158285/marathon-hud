/**
 * Phase 0 任务监管（ADR-0026 决策 6/8、ADR-0008 进程组清理）。
 *
 * 把三个阶段串成一个受管任务：
 *   准备（渲染器 + 编码器）→ 帧流（背压）→ 校验 + 原子提交。
 *
 * 监管规则：
 * - 3D 渲染器、编码器都在本任务内创建，无论成功/失败/取消都在 finally 里关闭
 *   （进程组清理，对应 ADR-0026 决策 6「任何一端退出都触发进程树清理」）；
 * - 目标成片在整条链路通过前始终是上一次成功的成片：本次写同目录临时文件，
 *   校验通过才原子替换（复用 cli/output-file.mjs 的语义，但这里用 3D 自己的帧规格）；
 * - 取消信号在每帧前检查，取消后立刻中止两端、清理临时文件，不写半成品；
 * - 所有失败统一包装成 Phase0RenderError，并保留 cause 便于诊断。
 */
import { createFrameSpec } from './frame-spec.mjs';
import { runFrameStream } from './frame-stream.mjs';
import { tempOutputPath, discardTempOutput, commitRenderedOutput } from '../../cli/output-file.mjs';

export class Phase0RenderError extends Error {
  constructor(message, { cause = null, cancelled = false } = {}) {
    super(message, cause === null ? undefined : { cause });
    this.name = 'Phase0RenderError';
    this.cancelled = cancelled;
  }
}

function checkCancelled(signal) {
  if (signal !== undefined && signal.aborted) {
    throw new Phase0RenderError('渲染任务已取消', {
      cancelled: true,
      cause: signal.reason instanceof Error ? signal.reason : null,
    });
  }
}

/**
 * @param {{
 *   spec: object,
 *   outputPath: string,
 *   rendererFactory: (spec) => { renderFrame(index): Buffer, close(): Promise<void> },
 *   encoderFactory: (tempPath: string) => { sink: object, finish(): Promise<void>, abort(): void },
 *   probe?: (path, opts) => object,
 *   signal?: AbortSignal,
 * }} options
 */
export async function runPhase0Render({
  spec,
  outputPath,
  rendererFactory,
  encoderFactory,
  probe = null,
  signal,
}) {
  // createFrameSpec 幂等（传入已是冻结规格时重新校验其字段），确保规格合法。
  createFrameSpec(spec);
  checkCancelled(signal);

  const tempPath = tempOutputPath(outputPath);
  let renderer = null;
  let encoder = null;
  // 只有原子提交成功后才算「已落盘」：finish 成功但 probe/commit 失败时，
  // 临时成片仍在盘上，finally 必须清掉它，不能因为已经渲染过就留下半成品。
  let committed = false;

  try {
    // 渲染器工厂可能是异步的（Chromium 适配器要启动浏览器）；编码工厂同步。
    renderer = await rendererFactory(spec);
    encoder = await encoderFactory(tempPath);

    await runFrameStream({
      spec,
      renderer: {
        renderFrame(index) {
          checkCancelled(signal);
          return renderer.renderFrame(index);
        },
      },
      sink: encoder.sink,
    });
    checkCancelled(signal);

    await encoder.finish();
    checkCancelled(signal);

    // 校验：有 probe 就只信它的实测结果；没有则在调用方（CLI）另做校验。
    if (probe !== null) {
      const actual = probe(tempPath, { countFrames: true });
      if (actual.width !== spec.width || actual.height !== spec.height) {
        throw new Phase0RenderError(
          `成片尺寸 ${actual.width}×${actual.height}，期望 ${spec.width}×${spec.height}`,
        );
      }
      if (actual.frames !== spec.totalFrames) {
        throw new Phase0RenderError(
          `成片帧数 ${actual.frames}，期望 ${spec.totalFrames}`,
        );
      }
    }

    commitRenderedOutput({ tempPath, outputPath });
    committed = true;
    return { ok: true, frames: spec.totalFrames, outputPath };
  } catch (error) {
    if (error instanceof Phase0RenderError) throw error;
    throw new Phase0RenderError(
      `3D Phase 0 渲染失败：${error.message}`,
      {
        cause: error,
        cancelled: signal?.aborted === true,
      },
    );
  } finally {
    // 强制清理两端：先关编码器（停 FFmpeg），再关渲染器（停 Chrome）。
    try { encoder?.abort?.(); } catch { /* 已退出 */ }
    try { await renderer?.close?.(); } catch { /* 已退出 */ }
    if (!committed) {
      const { error } = discardTempOutput({ tempPath, outputPath });
      if (error !== null) {
        // 清理失败是事实：写进错误里，不假装成功。
        process.stderr.write(`警告：无法清理临时成片 ${tempPath}：${error.message}\n`);
      }
    }
  }
}
