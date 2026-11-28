/**
 * 淡入淡出配置解析与 HUD alpha 计算（#40）。
 *
 * 为什么放在 `shared/`：CLI 校验、正式渲染核心与浏览器编辑器需要同一套默认值与截断规则，
 * 这里只依赖纯 JavaScript，两端都能直接 import；`core/hud-core.mjs` 再把它作为核心 API 转出。
 *
 * 口径（GLOSSARY「淡入淡出」、Q36、ADR-0006 修订 2）：
 * - 只作用于 HUD alpha，源视频画面不受影响；
 * - 淡入锚定 HUD 有效区间起点、淡出锚定终点，线性；
 * - 两端独立开关、默认关闭，默认时长 2000 ms；
 * - 两端系数相乘，未启用端系数为 1；
 * - 任一端超过有效区间一半时截断为该端半区间并提示；
 * - 区间外透明始终优先：区间外的时刻直接返回 0，不再看两端系数。
 */

/** 淡入淡出默认时长（毫秒）；两端独立配置，未配置时取这个值。 */
export const FADE_DEFAULT_MS = 2000;

/**
 * 单端时长上限（毫秒）：超过半分钟的渐变已经没有可读的「渐显」效果，
 * 同时挡住「误把秒写成毫秒」这类配置错误（例如 20000 秒写成 20000000）。
 * docs/schema/project.schema.json 的 `ms.maximum` 必须与本值一致（有测试守着）。
 */
export const FADE_MAX_MS = 60000;

/** 两端各自的默认配置：关闭 + 默认时长。 */
export const DEFAULT_FADE = Object.freeze({
  in: Object.freeze({ enabled: false, ms: FADE_DEFAULT_MS }),
  out: Object.freeze({ enabled: false, ms: FADE_DEFAULT_MS }),
});

/** 单端配置补默认值：缺 `enabled` 视为关闭，缺 / 非法 `ms` 取默认时长。 */
function normalizeSide(side) {
  const enabled = side?.enabled === true;
  const ms = Number.isFinite(side?.ms) ? Math.max(0, side.ms) : FADE_DEFAULT_MS;
  return { enabled, ms };
}

/**
 * 把工程配置里的 `fade` 补成完整形状（缺字段视为关闭、毫秒缺省 2000）。
 * 老工程没有 `fade` 字段时得到两端关闭，行为与不启用淡入淡出完全一致。
 *
 * @param {{ in?: { enabled?: boolean, ms?: number }, out?: { enabled?: boolean, ms?: number } } | null} [fade]
 * @returns {{ in: { enabled: boolean, ms: number }, out: { enabled: boolean, ms: number } }}
 */
export function normalizeFade(fade) {
  return { in: normalizeSide(fade?.in), out: normalizeSide(fade?.out) };
}

/**
 * 解析淡入淡出参数：两端独立开关、毫秒、线性；任一端超过区间一半时截断并提示。
 *
 * 返回值里 `ms` 是配置值（报告要说明截断来源），`effectiveMs` 才是真正参与计算的时长。
 * 区间未知（`interval === null`，例如没有运动时间轴的浏览器预览）时不做截断。
 *
 * @param {{ fade?: object | null, interval: { startMs: number, endMs: number } | null }} input
 * @returns {{
 *   in: { enabled: boolean, ms: number, effectiveMs: number, truncated: boolean },
 *   out: { enabled: boolean, ms: number, effectiveMs: number, truncated: boolean },
 *   warnings: string[],
 * }}
 */
export function resolveFade({ fade, interval }) {
  const normalized = normalizeFade(fade);
  const spanMs = interval === null || interval === undefined ? null : interval.endMs - interval.startMs;
  const halfMs = spanMs === null ? null : spanMs / 2;
  const warnings = [];

  const side = (name, config) => {
    if (!config.enabled) {
      return { enabled: false, ms: config.ms, effectiveMs: 0, truncated: false };
    }
    if (halfMs !== null && config.ms > halfMs) {
      warnings.push(
        `淡${name}时长 ${config.ms} ms 超过 HUD 有效区间一半（${halfMs} ms），已截断为 ${halfMs} ms`,
      );
      return { enabled: true, ms: config.ms, effectiveMs: halfMs, truncated: true };
    }
    return { enabled: true, ms: config.ms, effectiveMs: config.ms, truncated: false };
  };

  return { in: side('入', normalized.in), out: side('出', normalized.out), warnings };
}

/**
 * HUD 有效区间的**唯一**判断入口（GLOSSARY「HUD 有效区间」）。
 *
 * 为什么单独成函数：区间是否有效的边界（闭区间、首末采样点本身算区间内）只允许有一个定义。
 * 核心的 `active` 与 `fadeAlphaAt` 都调用它，任何一处自己再写 `>= && <=` 都会让「区间内」
 * 与「alpha 非 0」出现两套口径（`shared/adapter-contract.md`：区间判断只在核心执行一次）。
 *
 * `interval === null` 表示这条渲染路径没有运动时间轴（浏览器示意预览），视为「始终有效」，
 * 与 `fadeAlphaAt` 在该情形下返回 1 保持一致。
 *
 * @param {{ timeMs: number, interval: { startMs: number, endMs: number } | null }} input
 * @returns {boolean} 闭区间：`startMs <= timeMs <= endMs`
 */
export function isWithinHudInterval({ timeMs, interval }) {
  if (interval === null || interval === undefined) return true;
  return timeMs >= interval.startMs && timeMs <= interval.endMs;
}

/** 线性系数：起止点之间按比例上升，区间外夹到 0 / 1。 */
function linearAlpha(distanceMs, durationMs) {
  if (!(durationMs > 0)) return 1;
  return Math.max(0, Math.min(1, distanceMs / durationMs));
}

/**
 * 某一时刻的 HUD alpha：区间外 0；区间内 in×out，未启用端为 1。
 *
 * 区间外透明优先于淡入淡出：只要时刻不在有效区间内，就不再看两端系数。
 *
 * @param {{ timeMs: number, interval: { startMs: number, endMs: number } | null,
 *           resolvedFade: { in: object, out: object } }} input
 * @returns {number} alpha ∈ [0, 1]
 */
export function fadeAlphaAt({ timeMs, interval, resolvedFade }) {
  if (!isWithinHudInterval({ timeMs, interval })) return 0;
  if (interval === null || interval === undefined) return 1;

  const fadeIn = resolvedFade?.in?.enabled === true
    ? linearAlpha(timeMs - interval.startMs, resolvedFade.in.effectiveMs)
    : 1;
  const fadeOut = resolvedFade?.out?.enabled === true
    ? linearAlpha(interval.endMs - timeMs, resolvedFade.out.effectiveMs)
    : 1;
  return fadeIn * fadeOut;
}

/** 单端报告文案：未启用写「未启用」，截断时写清实际生效时长。 */
function sideSummary(label, side) {
  if (side.enabled !== true) return `${label} 未启用`;
  if (side.truncated) {
    return `${label} ${side.effectiveMs} ms（配置 ${side.ms} ms，超过区间一半已截断）`;
  }
  return `${label} ${side.effectiveMs} ms`;
}

/**
 * 报告 / 面板用的一行文案：两端是否启用与有效时长，未启用时明确写「未启用」。
 *
 * CLI 报告与编辑器渲染面板共用这一处，避免两处各写一份口径。
 *
 * @param {{ in: object, out: object }} resolvedFade
 * @returns {string}
 */
export function formatFadeSummary(resolvedFade) {
  const parts = [
    sideSummary('淡入', resolvedFade?.in ?? { enabled: false }),
    sideSummary('淡出', resolvedFade?.out ?? { enabled: false }),
  ];
  const bothDisabled = resolvedFade?.in?.enabled !== true && resolvedFade?.out?.enabled !== true;
  return bothDisabled ? `${parts.join('，')}（区间内 alpha 恒 1）` : parts.join('，');
}
