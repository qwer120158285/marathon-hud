/**
 * 帧流契约（ADR-0026「帧流契约」）。
 *
 * 任务启动时固定 width/height/fps/pixelFormat/frameIndex 起点与总帧数；
 * 任何规格不匹配都在渲染前拒绝。这里只描述契约、不做 IO，可被浏览器与 Node 共用。
 *
 * 帧是唯一时钟（ADR-0026 决策 4）：frameTimeMs(index) 只由 index 与 fps 推导，
 * 不读墙钟、不依赖上一帧。
 */

export class FrameSpecError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FrameSpecError';
  }
}

function requirePositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new FrameSpecError(`${label} 必须是正整数，实际为 ${value}`);
  }
}

/**
 * @param {{
 *   width: number, height: number, fps: number, totalFrames: number,
 *   pixelFormat?: string, frameIndexStart?: number,
 * }} options
 */
export function createFrameSpec({
  width,
  height,
  fps,
  totalFrames,
  pixelFormat = 'rgba',
  frameIndexStart = 0,
}) {
  requirePositiveInteger(width, 'width');
  requirePositiveInteger(height, 'height');
  requirePositiveInteger(totalFrames, '总帧数');
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new FrameSpecError(`帧率必须是正数，实际为 ${fps}`);
  }
  if (pixelFormat !== 'rgba') {
    throw new FrameSpecError(`第一版只支持 RGBA8 像素格式，实际为 ${pixelFormat}`);
  }
  if (!Number.isInteger(frameIndexStart) || frameIndexStart < 0) {
    throw new FrameSpecError(`帧起点必须是非负整数，实际为 ${frameIndexStart}`);
  }

  return Object.freeze({
    width,
    height,
    fps,
    totalFrames,
    pixelFormat,
    frameIndexStart,
    stride: width * 4,
    bytesPerFrame: width * height * 4,
    frameTimeMs(index) {
      return (index / fps) * 1000;
    },
  });
}
