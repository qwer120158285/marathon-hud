/**
 * 3D 帧流泵：枚举帧号 → 从适配器取 RGBA → 交给 sink，处理背压。
 *
 * 与 cli/frame-loop.mjs 的 HUD 帧循环平行，但来源换成 3D 渲染适配器：
 * 这里没有 HUD 时间轴/alpha/静态层，那些都属于 HUD 核心，3D 子系统不碰（架构约束）。
 * 帧是唯一时钟（ADR-0026 决策 4）：帧号由 frameIndexStart 连续枚举，渲染快慢不改变序列。
 *
 * 进程内只持有 1–2 帧：取出的 buffer 交给 sink 后即不再引用，不缓存整段帧。
 * 内存中不保留帧数组，配合 sink 的 write/drain 背压语义保证有界内存（决策 6）。
 *
 * renderFrame 可以是同步（假适配器）或异步（Chromium 通过 CDP 读回 RGBA）：
 * 两者都 await 后统一成 Buffer，再做尺寸校验与背压，避免关闭浏览器时还挂着在途调用。
 */

export class FrameStreamSizeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FrameStreamSizeError';
  }
}

/**
 * @param {{
 *   spec: object,                       // createFrameSpec 的返回值
 *   renderer: { renderFrame(index): Buffer },
 *   sink: { write(buffer: Buffer): boolean | void | Promise<unknown>, drain?(): Promise<unknown> },
 *   onFrame?: (frame: number, totalFrames: number) => void,
 * }} options
 * @returns {Promise<{ frames: number, bytesPerFrame: number, bytesWritten: number, width: number, height: number }>}
 */
export async function runFrameStream({ spec, renderer, sink, onFrame = null }) {
  const { frameIndexStart, totalFrames, bytesPerFrame, width, height } = spec;
  let bytesWritten = 0;

  for (let offset = 0; offset < totalFrames; offset += 1) {
    const frameIndex = frameIndexStart + offset;
    const buffer = await renderer.renderFrame(frameIndex);

    if (buffer.length !== bytesPerFrame) {
      throw new FrameStreamSizeError(
        `帧 ${frameIndex} 字节数 ${buffer.length}，期望 ${bytesPerFrame}（${width}×${height}×4）`,
      );
    }

    const pending = sink.write(buffer);
    if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') {
      await pending;
    } else if (pending === false) {
      if (typeof sink.drain !== 'function') {
        throw new Error('sink.write 返回 false 但 sink 没有 drain()，无法等待背压解除');
      }
      await sink.drain();
    }

    bytesWritten += buffer.length;
    if (onFrame !== null) onFrame(offset, totalFrames);
  }

  return { frames: totalFrames, bytesPerFrame, bytesWritten, width, height };
}
