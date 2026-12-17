/**
 * 3D 场景 + HUD 双流合成（ADR-0026 决策 3、Phase 3 工作项 4/5）。
 *
 * 层级固定为 scene（底层，3D RGBA）→ hud（上层，Canvas 核心产生的直通 RGBA）。
 * 两路共享同一帧规格（尺寸/帧率/时间基准/像素格式），在 Node 侧按 alpha 混合成
 * 单路 RGBA 后交给既有 FFmpeg 输入——保留一条 stdin、背压与进程监管语义不变，
 * HUD-only 项目完全不走这条路径。
 */

export const COMPOSITE_LAYERS = Object.freeze(['scene', 'hud']);

/**
 * 把 HUD 直通 RGBA 叠加到 3D RGBA 上，返回新 Buffer。
 * alpha=0 的 HUD 像素直接复制底层；alpha=255 直接取上层；中间按标准 source-over。
 */
export function compositeFrame(scene, hud) {
  if (scene.length !== hud.length) {
    throw new RangeError(`叠加帧字节数不一致：3D ${scene.length}，HUD ${hud.length}`);
  }
  if (scene.length % 4 !== 0) {
    throw new RangeError(`帧字节数必须能被 4 整除，实际为 ${scene.length}`);
  }
  const out = Buffer.allocUnsafe(scene.length);
  for (let i = 0; i < scene.length; i += 4) {
    const alpha = hud[i + 3];
    if (alpha === 0) {
      out[i] = scene[i]; out[i + 1] = scene[i + 1];
      out[i + 2] = scene[i + 2]; out[i + 3] = scene[i + 3];
    } else if (alpha === 255) {
      out[i] = hud[i]; out[i + 1] = hud[i + 1];
      out[i + 2] = hud[i + 2]; out[i + 3] = 255;
    } else {
      const keep = 255 - alpha;
      out[i] = Math.round((hud[i] * alpha + scene[i] * keep) / 255);
      out[i + 1] = Math.round((hud[i + 1] * alpha + scene[i + 1] * keep) / 255);
      out[i + 2] = Math.round((hud[i + 2] * alpha + scene[i + 2] * keep) / 255);
      out[i + 3] = 255;
    }
  }
  return out;
}

/**
 * 冻结的合成计划：所有输入流必须在启动前对齐同一规格。
 * 帧是唯一时钟（ADR-0026 决策 4），frameTimeMs 只由 index/fps 推导。
 */
export function createCompositionPlan({
  width, height, fps, totalFrames, streams,
}) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`帧尺寸必须是正整数，实际为 ${width}×${height}`);
  }
  if (!Number.isFinite(fps) || fps <= 0) throw new RangeError(`帧率必须是正数，实际为 ${fps}`);
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    throw new RangeError(`总帧数必须是正整数，实际为 ${totalFrames}`);
  }
  for (const layer of COMPOSITE_LAYERS) {
    const stream = streams?.[layer];
    if (stream === undefined) throw new RangeError(`缺少 ${layer} 输入流规格`);
    if (stream.width !== width || stream.height !== height) {
      throw new RangeError(`${layer} 流尺寸 ${stream.width}×${stream.height} 与计划 ${width}×${height} 不一致`);
    }
    if (stream.fps !== fps) {
      throw new RangeError(`${layer} 流帧率 ${stream.fps} 与计划 ${fps} 不一致`);
    }
    if (stream.pixelFormat !== 'rgba') {
      throw new RangeError(`${layer} 流像素格式 ${stream.pixelFormat} 不是 rgba`);
    }
  }

  return Object.freeze({
    width,
    height,
    fps,
    totalFrames,
    pixelFormat: 'rgba',
    layerOrder: COMPOSITE_LAYERS,
    bytesPerFrame: width * height * 4,
    // 帧是唯一时钟（ADR-0026 决策 4）：只由 index/fps 推导，不掺对齐偏移。
    // 对齐偏移属于活动指标层，由共享 HUD 核心的 frameTimeMs 处理。
    frameTimeMs(index) {
      return (index / fps) * 1000;
    },
  });
}
