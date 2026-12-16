/**
 * 确定性假渲染器：不出 WebGL，只生成定长 RGBA 帧。
 *
 * 用途（ADR-0026 决策 9 的适配器隔离）：让帧流、背压、FFmpeg 接入、故障注入等
 * seam 的测试不依赖 GPU/Chromium——快、可复现、无环境漂移。真 WebGL 路径由
 * chromium-renderer 单独验证，两者共用同一个 renderFrame(index) → Buffer 契约。
 *
 * 每帧前 4 字节写入 frameIndex（小端），其余按 (index, 像素位置) 确定性填充：
 * 这样消费者能独立核对帧数、顺序、无丢帧/重复帧，而不用信任渲染器自报的统计。
 */

/** 用一个 32 位整数填充分辨率与位置，得到确定性的伪随机字节。 */
function mix32(index, position) {
  let x = (Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(position + 1, 0x85ebca6b)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

export function createFakeRenderer(spec) {
  let framesRendered = 0;

  return {
    spec,

    renderFrame(frameIndex) {
      const buffer = Buffer.allocUnsafe(spec.bytesPerFrame);
      // 帧头：让下游能核对顺序（真实 WebGL 帧没有这个头，仅假适配器用于测试可观测性）。
      buffer.writeUInt32LE(frameIndex >>> 0, 0);
      for (let offset = 4; offset < buffer.length; offset += 4) {
        const word = mix32(frameIndex, offset / 4);
        buffer[offset] = word & 0xff;
        buffer[offset + 1] = (word >>> 8) & 0xff;
        buffer[offset + 2] = (word >>> 16) & 0xff;
        buffer[offset + 3] = 0xff; // 不透明
      }
      framesRendered += 1;
      return buffer;
    },

    stats() {
      return { framesRendered };
    },
  };
}
