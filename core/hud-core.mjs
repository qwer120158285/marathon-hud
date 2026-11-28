/**
 * 共享 HUD 核心（ADR-0007）：把「帧号 → 时间轴映射 → HUD 有效区间 → 淡入淡出 alpha → 合成」
 * 串成唯一固定顺序，正式渲染与浏览器预览都从这里取帧。
 *
 * 边界（由 tests/hud-core.test.mjs 守住）：
 * - 只 import `shared/*` 与 `data/*` 的纯模块；不碰 `node:*`、`cli/*`、`editor/*`、文件或 HTTP；
 * - 画布由适配层注入（`createCanvas`），核心只落笔；
 * - 时间轴映射、区间判断、alpha 计算与绘制规则都只在这里定义一次，适配器不得各算一遍。
 *
 * 区间由运动记录首个与末个采样点界定（`hudIntervalOf`），区间外输出全透明帧、源视频画面不受影响；
 * 首末采样点本身算区间内（闭区间），两端对称。
 *
 * 淡入淡出的默认值、截断规则与 alpha 计算都放在 `shared/fade.js`（编辑器与 CLI 校验要共用同一份
 * 默认值），这里按 ADR-0007 的固定顺序调用，并把它们作为核心 API 转出。
 */
import { frameTimeMs, motionAt } from '../data/interpolate.mjs';
import { drawFrame, prepareStatic } from '../shared/hud.js';
import { fadeAlphaAt, isWithinHudInterval, resolveFade } from '../shared/fade.js';

// 核心 API 的一部分：适配器只从这里取淡入淡出规则与区间判断，避免在 CLI / 编辑器各实现一遍。
export { FADE_DEFAULT_MS, fadeAlphaAt, isWithinHudInterval, resolveFade } from '../shared/fade.js';

/**
 * HUD 有效区间（GLOSSARY）：由运动记录首个与末个采样点界定的运动时刻区间。
 *
 * @param {{ startMs?: number, endMs?: number, samples?: object[] }} motion 运动序列
 * @returns {{ startMs: number, endMs: number } | null} 没有可用采样点时为 null
 */
export function hudIntervalOf(motion) {
  const samples = motion?.samples;
  const startMs = motion?.startMs ?? samples?.[0]?.tMs;
  const last = samples?.[samples.length - 1];
  const endMs = motion?.endMs ?? last?.tMs;

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  // 单个采样点也构成一个零长度区间：区间内只有这一时刻。
  return { startMs, endMs: Math.max(startMs, endMs) };
}

/**
 * 创建 HUD 渲染器：静态层只预绘一次，之后按帧号复用一个输出画布。
 *
 * 计算顺序固定为「帧号 → 时间轴映射 → 有效区间判断 → 淡入淡出 alpha → 合成」，
 * 这一顺序只在本文件里写一次；CLI 帧循环与浏览器预览都调用同一个实例方法。
 *
 * @param {{
 *   preset: object,
 *   components?: object[],
 *   motion?: object | null,          // 正式渲染：由帧号取运动指标
 *   metrics?: object,                // 无时间轴的浏览器预览：静态层参考帧
 *   activity?: object,
 *   weatherSnapshot?: object,
 *   timezone?: string,
 *   fps?: number,
 *   alignmentOffsetMs?: number,
 *   fade?: object | null,
 *   // 已由调用方预绘好的静态层：只有「不传 renderer 的 runFrameLoop」走这条路径（兼容接缝，
 *   // 由 tests/frame-loop.test.mjs 守着）；正式渲染与预览都传 renderer，静态层在核心内部预绘一次。
 *   staticLayer?: object | null,
 *   createCanvas: (size: { width: number, height: number }) => { canvas: object, ctx: object },
 * }} options
 * @returns {{
 *   canvas: object, staticLayer: object, interval: object | null, resolvedFade: object, warnings: string[],
 *   renderMetrics(metrics: object, alpha?: number): { metrics: object, alpha: number, canvas: object },
 *   renderFrame(frame: number): object,
 * }}
 */
export function createHudRenderer({
  preset,
  components = [],
  motion = null,
  metrics = null,
  activity,
  weatherSnapshot,
  timezone,
  fps,
  alignmentOffsetMs = 0,
  fade = null,
  staticLayer: prebuiltStatic = null,
  createCanvas,
}) {
  if (typeof createCanvas !== 'function') {
    throw new Error('createHudRenderer 需要适配层注入 createCanvas');
  }
  if (motion === null && metrics === null) {
    throw new Error('createHudRenderer 需要 motion（按帧取指标）或 metrics（无时间轴预览）');
  }

  // 静态层参考帧：正式渲染取第 0 帧，浏览器预览直接用当前示意指标。
  // availability 属于整场运动数据，始终从 motion 取，保证「配置开启 × 数据可用」判断一致。
  // 调用方已经预绘好静态层时（帧循环的旧入参）直接复用，不再重复建画布。
  let preparedStatic = prebuiltStatic;
  if (preparedStatic === null) {
    const referenceMetrics = motion === null
      ? metrics
      : { ...motionAt(motion, frameTimeMs(0, { fps, alignmentOffsetMs })), availability: motion.availability };

    const staticCanvas = createCanvas({ width: preset.width, height: preset.height });
    preparedStatic = prepareStatic(staticCanvas.ctx, {
      preset,
      components,
      metrics: referenceMetrics,
      // 整场活动：路线轨迹、总距离与真实 Lap 刻度都从这里取。
      activity,
      // 静态覆盖：天气只读配置里的快照，渲染期不联网、不读时钟。
      weatherSnapshot,
      timezone,
    });
  }

  // HUD 有效区间（#39）：由运动记录首个与末个采样点界定，区间外不画 HUD。
  // 浏览器预览用的 metrics 模式没有运动时间轴，也就不存在有效区间（保持 null）。
  // 淡入淡出参数解析也放在这里：区间决定两端时长是否被截断，顺序不能颠倒（ADR-0007）。
  const interval = motion === null ? null : hudIntervalOf(motion);
  const resolvedFade = resolveFade({ fade, interval });

  // 输出画布复用：帧循环逐帧取出 RGBA 后不再持有，帧数与内存占用无关。
  const { canvas, ctx } = createCanvas({ width: preset.width, height: preset.height });
  // 半透明帧先画到内部分层画布，再整体按 alpha 合成；不能把 globalAlpha 加在每个 draw 上，
  // 否则文字与底板各叠一次 alpha，与成片不一致。本票 alpha 恒 1，这张画布不会被创建。
  let work = null;

  /** 合成一帧 HUD：绘制规则与 alpha 合成只在这里实现一处。 */
  function renderMetrics(frameMetrics, alpha = 1) {
    if (alpha <= 0) {
      // 区间外：全透明帧，不执行 drawFrame。
      ctx.clearRect(0, 0, preset.width, preset.height);
      return { metrics: frameMetrics, alpha: 0, canvas };
    }

    if (alpha >= 1) {
      drawFrame(ctx, { preset, metrics: frameMetrics, static: preparedStatic });
      return { metrics: frameMetrics, alpha: 1, canvas };
    }

    if (work === null) {
      work = createCanvas({ width: preset.width, height: preset.height });
    }
    drawFrame(work.ctx, { preset, metrics: frameMetrics, static: preparedStatic });
    ctx.clearRect(0, 0, preset.width, preset.height);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(work.canvas, 0, 0);
    ctx.restore();
    return { metrics: frameMetrics, alpha, canvas };
  }

  /** 按帧号渲染：帧号是唯一时钟，返回该帧的指标、区间判定、alpha 与画布。 */
  function renderFrame(frame) {
    if (motion === null) {
      throw new Error('renderFrame 需要 motion 与 fps；无时间轴的预览请用 renderMetrics');
    }
    const timeMs = frameTimeMs(frame, { fps, alignmentOffsetMs });
    const metricsAtFrame = motionAt(motion, timeMs);
    const active = isWithinHudInterval({ timeMs, interval });
    const alpha = fadeAlphaAt({ timeMs, interval, resolvedFade });
    const rendered = renderMetrics(metricsAtFrame, alpha);
    return { frame, timeMs, metrics: metricsAtFrame, active, alpha: rendered.alpha, canvas };
  }

  return {
    canvas,
    staticLayer: preparedStatic,
    interval,
    resolvedFade,
    warnings: resolvedFade.warnings,
    renderMetrics,
    renderFrame,
  };
}
