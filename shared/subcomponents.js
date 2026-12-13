/**
 * 子组件注册表：组件 → 可独立开关的子组件清单。
 *
 * 依据 ADR 0004 与 ADR 0018：子组件归属父组件、默认关闭、由
 * `components[].subcomponents.<id>` 单独开关。Schema 里的四个键是平铺的，
 * 不表达归属；编辑器要按组件分组渲染，就只能读这里，不能在界面里另写一张表。
 *
 * `availability` 对应 data/availability.mjs 的字段名：配置开启 × 数据可用 才绘制。
 */
import { PROGRESS_CARD } from './theme.js';

/** 剖面可用的最小高度：再矮就没有起伏可言，只剩一条线。 */
export const PROFILE_MIN_HEIGHT = 24;

export const SUBCOMPONENTS = {
  progress: [
    {
      id: 'lapMarkers',
      label: '公里刻度',
      availability: 'lapMarkers',
      summary: '按真实 Lap 落点画竖线，不按整公里补齐；不改变卡片高度。',
    },
    {
      id: 'elevationProfile',
      label: '海拔剖面',
      availability: 'altitude',
      summary: '以累计距离为横轴的折线，已完成段高亮；开启后卡片至少占 3 行。',
    },
  ],
  metrics: [
    {
      id: 'power',
      label: '功率',
      availability: 'power',
      summary: '在 PACE / HR / CAD 之后追加一行 POWER。',
    },
    {
      id: 'elevation',
      label: '海拔数值',
      availability: 'altitude',
      summary: '在数据卡里追加一行实时海拔；与进度卡的剖面互不相干。',
    },
  ],
};

/**
 * 某个父组件可用的子组件清单；没有子组件的组件返回空数组。
 * @param {string} componentId
 */
export function subcomponentsOf(componentId) {
  return SUBCOMPONENTS[componentId] ?? [];
}

/**
 * 按注册表求某个子组件描述；父组件或子组件不在表里返回 undefined。
 * @param {string} componentId
 * @param {string} subcomponentId
 */
export function findSubcomponent(componentId, subcomponentId) {
  return subcomponentsOf(componentId).find((entry) => entry.id === subcomponentId);
}

/**
 * 开启某子组件后父组件至少要占的行数；不改变高度的子组件返回 undefined。
 *
 * 从主题常量现算而不是写死 3：格位与字号都随画布 scale 变，行数在缩放后仍然成立，
 * 而写死的行数一旦和 `PROGRESS_CARD` 改动脱节，就会变成「校验说能放、渲染说放不下」。
 *
 * @param {string} componentId
 * @param {string} subcomponentId
 * @param {{ scale?: number, cellSize?: number }} [preset] 已解析的画布预设
 * @returns {number | undefined}
 */
export function requiredRowSpan(componentId, subcomponentId, preset) {
  if (componentId !== 'progress' || subcomponentId !== 'elevationProfile') return undefined;

  const scale = preset?.scale ?? 1;
  const cellSize = preset?.cellSize ?? 40 * scale;
  const px = (value) => Math.max(1, Math.round(value * scale));

  const cardHeight = px(PROGRESS_CARD.paddingY) * 2
    + Math.round(px(PROGRESS_CARD.value.size) * PROGRESS_CARD.value.lineHeight)
    + px(PROGRESS_CARD.barGap)
    + px(PROGRESS_CARD.barHeight);
  const profileHeight = px(PROGRESS_CARD.profileGap) + px(PROFILE_MIN_HEIGHT);

  return Math.ceil((cardHeight + profileHeight) / cellSize);
}
