/**
 * 帧循环（SPEC-v1 第 5 节）。
 *
 * 帧号 → 时间轴映射 → HUD 有效区间判断 → 淡入淡出 alpha → 合成，全部由共享核心
 * `core/hud-core.mjs` 完成（ADR-0007）；这里只负责枚举帧号、取 RGBA、处理 sink 背压。
 * 帧号是唯一时钟，渲染快慢不改变运动数据时间（ADR 0006）。
 *
 * 进程内只持有 1–2 帧：动画帧画布复用同一张，取出的 RGBA 交给 sink 后即不再持有，
 * 不把帧存进数组。完整渲染时 sink 就是 `cli/ffmpeg.mjs` 的 FFmpeg stdin 包装：
 * 背压挂在 `write` 的返回值上，`drain()` 会和 FFmpeg 的退出竞争，进程死掉就立刻中止。
 */
import { createCanvas } from './adapter.mjs';
import { createHudRenderer } from '../core/hud-core.mjs';

/** HUD 帧尺寸与画布预设不一致（ADR 0003：拒绝导出）。 */
export class FrameSizeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FrameSizeError';
  }
}

/**
 * 取出一帧的直通（非预乘）RGBA 字节。
 *
 * `canvas.data()` 返回的是 Skia 的**预乘**像素：rgba(255,255,255,0.42) 会变成 (107,107,107,107)。
 * FFmpeg 的 `rawvideo` 按直通 alpha 解释，直接喂预乘数据会把半透明色画暗——深色底板看不出来，
 * 路线这类浅色半透明描边会明显发灰。
 *
 * 就地反预乘而不是 `getImageData`：后者每帧新分配 W×H×4 字节，60 帧就会让 RSS 涨到整段帧体积；
 * 这里复用同一块画布内存，帧数与内存占用无关（SPEC-v1 第 5 节：进程内只持有 1–2 帧）。
 * 帧循环每帧都先 `clearRect` 再重画，就地改写不会污染下一帧。
 *
 * @param {{ data(): Uint8ClampedArray }} canvas 每帧复用的画布
 * @returns {Uint8ClampedArray} 长度 = width × height × 4
 */
export function readFrameRgba(canvas) {
  const data = canvas.data();
  for (let index = 0; index < data.length; index += 4) {
    const alpha = data[index + 3];
    if (alpha === 255 || alpha === 0) continue;
    data[index] = Math.round((data[index] * 255) / alpha);
    data[index + 1] = Math.round((data[index + 1] * 255) / alpha);
    data[index + 2] = Math.round((data[index + 2] * 255) / alpha);
  }
  return data;
}

/**
 * 计数 sink：只统计帧数与字节数，不保留任何缓冲（`--dry-run` 用）。
 * @returns {{ frames: number, bytes: number, write(buffer: Buffer): boolean }}
 */
export function createCountingSink() {
  return {
    frames: 0,
    bytes: 0,
    write(buffer) {
      this.frames += 1;
      this.bytes += buffer.length;
      return true;
    },
  };
}

/**
 * 跑完整帧循环。
 *
 * `sink.write(buf)` 的返回值约定：
 * - 返回 `true` / `undefined`：已接收，继续下一帧；
 * - 返回 `false`：管道写满，帧循环会 `await sink.drain()` 后再继续；
 * - 返回 Promise：帧循环等它 resolve 后再画下一帧（FFmpeg 管道断开会用 reject 提前中止）。
 *
 * @param {{
 *   motion: object, preset: object, fps: number, alignmentOffsetMs?: number,
 *   totalFrames: number, static: object,
 *   sink: { write(buffer: Buffer): boolean | void | Promise<unknown>, drain?(): Promise<unknown> },
 *   renderer?: object,          // 已构造的共享核心渲染器；缺省时用 static 现建一个
 *   createFrameCanvas?: (size: { width: number, height: number }) => { canvas: object, ctx: object },
 *   onFrame?: (frame: number, totalFrames: number) => void,  // 每帧交给 sink 之后回调（进度上报）
 * }} options
 * @returns {Promise<{ frames: number, bytesPerFrame: number, bytesWritten: number, width: number, height: number }>}
 */
export async function runFrameLoop({
  motion,
  preset,
  fps,
  alignmentOffsetMs = 0,
  totalFrames,
  static: staticLayer,
  sink,
  renderer = null,
  createFrameCanvas = createCanvas,
  onFrame = null,
}) {
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    throw new RangeError(`总帧数必须是正整数，实际为 ${totalFrames}`);
  }
  const hasStatic = staticLayer !== undefined && staticLayer !== null;
  if (!hasStatic && renderer === null) {
    throw new Error('runFrameLoop 需要 prepareStatic 返回的静态层（static 缺失）');
  }

  // 共享核心负责时间轴映射、有效区间、alpha 与合成；已构造好的渲染器直接复用
  // （cli/render.mjs 在 prepareExport 里构造，避免静态层被画两遍）。
  const hud = renderer ?? createHudRenderer({
    preset,
    motion,
    fps,
    alignmentOffsetMs,
    staticLayer,
    createCanvas: createFrameCanvas,
  });
  const { canvas } = hud;
  if (canvas.width !== preset.width || canvas.height !== preset.height) {
    throw new FrameSizeError(
      `HUD 帧尺寸 ${canvas.width}×${canvas.height}，期望 ${preset.width}×${preset.height}（画布预设 ${preset.id}）`,
    );
  }

  const bytesPerFrame = preset.width * preset.height * 4;
  let bytesWritten = 0;

  for (let frame = 0; frame < totalFrames; frame += 1) {
    const rendered = hud.renderFrame(frame);

    // 直通 RGBA，长度 = W×H×4。交出后不再被帧循环持有。
    const buffer = readFrameRgba(rendered.canvas);

    // 每帧都核对画布实际尺寸与字节数：复用画布被换尺寸、适配层返回别的像素格式，
    // 都会让管道错位；在这里拦下比让 FFmpeg 收错帧更容易定位。
    if (canvas.width !== preset.width || canvas.height !== preset.height) {
      throw new FrameSizeError(
        `HUD 帧尺寸 ${canvas.width}×${canvas.height}，期望 ${preset.width}×${preset.height}（画布预设 ${preset.id}）`,
      );
    }
    if (buffer.byteLength !== bytesPerFrame) {
      throw new FrameSizeError(
        `HUD 帧字节数 ${buffer.byteLength}，期望 ${bytesPerFrame}`
          + `（${preset.width}×${preset.height}×4，画布预设 ${preset.id}）`,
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

    // 进度只在帧真正进了 sink（含背压等待）之后才报：提前报会让消费者以为这一帧已经产出。
    if (onFrame !== null) onFrame(frame, totalFrames);
  }

  return { frames: totalFrames, bytesPerFrame, bytesWritten, width: preset.width, height: preset.height };
}
