/**
 * 共享绘制模块（纯函数：零 DOM、零 Node 专有 API）。
 *
 * 依据 ADR 0001：浏览器编辑器与命令行渲染器共用这一份绘制实现，`ctx` 由两端薄适配层传入。
 * 依据 ADR 0004：`shouldRender = configEnabled && dataAvailable`，缺值指标整行不绘制。
 *
 * 结构：
 * - `prepareStatic` 预绘一次静态层（底板、标签、单位、完整路线、进度轨道与刻度）到离屏位图，并返回绘制计划；
 * - `drawFrame` 每帧只做一次 `drawImage` 合成 + 只画会变的部分（数值、路线高亮与箭头、进度填充）；
 * - `DRAWERS` 按组件 id 分派；weather 的上半部是逐帧推进的日期、时钟与已用时间（ADR 0017），
 *   下半部的天气数值整场不变。
 */
import {
  isBottomAnchor,
  resolveComponentRect,
} from './layout.js';
import { COLORS, FONT_FAMILY, resolveTheme, VALUE_RAMPS } from './theme.js';
import {
  DEFAULT_TIMEZONE,
  mergeWeatherValues,
  weatherPhrase,
} from './weather.js';
import { shouldRender } from './policy.js';
import { PROFILE_MIN_HEIGHT } from './subcomponents.js';
import { formatElapsedHms, wallClockAt, wallDateAt } from './time.js';

/** 数字等宽检测：只有阿拉伯数字按固定步进，冒号 / 小数点仍用字形自身宽度。 */
function isDigit(char) {
  return char >= '0' && char <= '9';
}

/** 组装 Canvas 字体串；字重决定选中哪一份 Inter 文件。 */
function fontString({ weight, size }) {
  return `${weight} ${size}px ${FONT_FAMILY}`;
}

/**
 * 固定数字步进与标点宽度，按字体现算一次后随绘制计划保存。
 *
 * 步进取 `measureText('0').width`：Inter 默认是比例字形（40 px 下 '0'=25.23 px、'1'=16.27 px），
 * 直接用 `measureText(整串)` 会让 PACE / HR / CAD 在数字变化时左右抖动。
 *
 * 为什么不用 `font-variant-numeric: tabular-nums`：`@napi-rs/canvas` 的 2D 上下文没有
 * `fontFeatureSettings` / `fontVariantNumeric`（`fontVariantCaps` 只认 small-caps 一类取值），
 * 浏览器侧同样只暴露 `fontVariantCaps`；OpenType 的 `tnum` 特性两端都打不开。
 * 所以在这里以固定步进逐字符绘制，两端行为一致且是可断言的纯函数。
 *
 * @param {CanvasRenderingContext2D} ctx 当前 `font` 已设置为目标字号与字重
 * @param {string[]} [extraChars] 需要一并缓存宽度的非数字字符
 * @returns {{ step: number, widths: Record<string, number> }}
 */
export function tabularMetrics(ctx, extraChars = [':']) {
  const widths = {};
  for (const char of extraChars) widths[char] = ctx.measureText(char).width;
  return { step: ctx.measureText('0').width, widths };
}

/** 取单个字符的推进量：数字走固定步进，其余用字形自身宽度。 */
function charWidth(ctx, char, tabular) {
  if (isDigit(char)) return tabular.step;
  if (Object.hasOwn(tabular.widths, char)) return tabular.widths[char];
  return ctx.measureText(char).width;
}

/**
 * 逐字符累加的等宽测量。
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} text
 * @param {{ step: number, widths: Record<string, number> }} [tabular]
 * @returns {number} 绘制宽度（px）
 */
export function measureTabularText(ctx, text, tabular = tabularMetrics(ctx)) {
  let width = 0;
  for (const char of text) width += charWidth(ctx, char, tabular);
  return width;
}

/**
 * 逐字符按固定步进绘制。`tabular` 由绘制计划预先算好，每帧不再测量文字。
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} text
 * @param {number} x 起笔位置（左基线）
 * @param {number} baselineY 基线
 * @param {{ step: number, widths: Record<string, number> }} [tabular]
 * @returns {number} 推进量（px），等于 `measureTabularText`
 */
export function drawTabularText(ctx, text, x, baselineY, tabular = tabularMetrics(ctx)) {
  ctx.save();
  ctx.textAlign = 'left';
  let pen = x;
  for (const char of text) {
    ctx.fillText(char, Math.round(pen), baselineY);
    pen += charWidth(ctx, char, tabular);
  }
  ctx.restore();
  return pen - x;
}

/** 十位补零，用于配速的秒数。 */
function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 配速秒数 → `m:ss`；非正数说明数据侧不可用，交给 drawFrame 跳过。 */
function formatPace(secPerKm) {
  if (!Number.isFinite(secPerKm) || secPerKm <= 0) return null;
  const total = Math.round(secPerKm);
  return `${Math.floor(total / 60)}:${pad2(total % 60)}`;
}

/** `#RRGGBB` → `[r, g, b]`。 */
function hexToRgb(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** 两个 RGB 颜色按 t∈[0,1] 线性插值，取整回 `#RRGGBB`。色阶两端与插值都是纯函数。 */
function mixRgb(from, to, t) {
  const a = hexToRgb(from);
  const b = hexToRgb(to);
  const channel = (i) => Math.round(a[i] + (b[i] - a[i]) * t).toString(16).padStart(2, '0');
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

/**
 * 数值 → 色阶颜色（数值色阶，见 GLOSSARY）。
 *
 * 五档色对应五个锚点：thresholds 的四点 + 末端外推一个等距点。
 * 值低于首锚点取第一色、高于末锚点取最后一色，落在两锚点之间线性插值，
 * 因此颜色连续平滑、无跳变。`invert` 用于配速这类「越小越强」的指标。
 *
 * @param {number} value 当前帧的原始数值（非格式化字符串）
 * @param {{ thresholds: number[], colors: string[], invert: boolean }} ramp
 * @returns {string} `#RRGGBB`
 */
export function rampColorAt(value, ramp) {
  if (!Number.isFinite(value)) return ramp.colors[0];
  const sign = ramp.invert ? -1 : 1;
  const scaled = value * sign;
  // 按缩放后的值升序：invert 指标（配速）翻转后方向反转，排序让锚点始终「弱→强」。
  const stops = ramp.thresholds.map((edge) => edge * sign).sort((a, b) => a - b);
  const colors = ramp.colors;
  // 五个颜色锚点：四个阈值 + 末端按最后一段间距外推，让最强一档也有完整色。
  const anchors = [...stops, stops[3] + (stops[3] - stops[2])];
  if (scaled <= anchors[0]) return colors[0];
  if (scaled >= anchors[4]) return colors[4];
  for (let i = 0; i < 4; i += 1) {
    if (scaled <= anchors[i + 1]) {
      const t = (scaled - anchors[i]) / (anchors[i + 1] - anchors[i]);
      return mixRgb(colors[i], colors[i + 1], t);
    }
  }
  return colors[4];
}

/**
 * 数据卡的行定义，顺序即绘制顺序（ADR 0004：默认三行 PACE / HR / CAD）。
 * `availability` 对应 data/availability.mjs 的字段名；带 `subcomponent` 的行是可选项，
 * 由所属组件的 `subcomponents.<id>` 单独开关，默认关闭。
 */
const METRIC_ROWS = [
  {
    id: 'pace',
    label: 'PACE',
    unit: 'MIN / KM',
    availability: 'pace',
    field: 'paceSecPerKm',
    color: COLORS.value,
    // 预留槽位：配速最长 m:ss（含两位分钟，如 10:12），单位固定在其右缘之外。
    slot: '88:88',
    ramp: VALUE_RAMPS.pace,
    format: formatPace,
  },
  {
    id: 'heartRate',
    label: 'HR',
    unit: 'BPM',
    availability: 'heartRate',
    field: 'heartRateBpm',
    color: COLORS.value,
    slot: '888',
    ramp: VALUE_RAMPS.heartRate,
    format: (value) => (Number.isFinite(value) ? String(Math.round(value)) : null),
  },
  {
    id: 'cadence',
    label: 'CAD',
    unit: 'SPM',
    availability: 'cadence',
    field: 'cadenceSpm',
    color: COLORS.value,
    slot: '888',
    ramp: VALUE_RAMPS.cadence,
    format: (value) => (Number.isFinite(value) ? String(Math.round(value)) : null),
  },
  {
    id: 'power',
    label: 'POWER',
    unit: 'W',
    availability: 'power',
    field: 'powerWatts',
    subcomponent: 'power',
    color: COLORS.value,
    slot: '8888',
    format: (value) => (Number.isFinite(value) ? String(Math.round(value)) : null),
  },
  {
    id: 'elevation',
    label: 'ELEV',
    unit: 'M',
    availability: 'altitude',
    field: 'altitudeM',
    subcomponent: 'elevation',
    color: COLORS.value,
    slot: '8888',
    format: (value) => (Number.isFinite(value) ? String(Math.round(value)) : null),
  },
];

/** 某一行是否同时满足「配置开启」与「数据可用」；子组件的配置开关在父组件的 subcomponents 上。 */
function rowEnabled(component, row, availability) {
  const configEnabled = row.subcomponent === undefined
    ? component.visible === true
    : component.subcomponents?.[row.subcomponent] === true;
  return shouldRender(configEnabled, availability[row.availability] === true);
}

/** 圆角矩形路径；两端 Canvas 2D 都支持 `roundRect`。 */
function roundedPath(ctx, { x, y, width, height }, radius) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
}

/**
 * 指标组件：解析出底板矩形与每行的文字位置。
 *
 * 只做几何与文字排布，不落笔；静态部分由 `drawStaticLayer` 绘制，数值由 `drawFrame` 绘制。
 * 矩形一律来自 `resolveComponentRect`，本函数里没有硬编码坐标。
 */
function planMetrics(ctx, { preset, component, metrics }) {
  // configEnabled 来自布局，dataAvailable 来自运行时（metrics.availability），不读配置。
  if (component.visible !== true) return null;

  const availability = metrics?.availability ?? {};
  const rows = METRIC_ROWS.filter((row) => rowEnabled(component, row, availability)
    // 可选行若参考帧取不到值就整行不排（不画标签/单位配空数字），缺值门控见 ADR 0004。
    // 单位位置现在按固定预留槽位计算、不依赖数值宽度，但「该行是否有数据」仍由参考帧决定：
    // 基础三行不依赖参考帧的具体取值，帧循环会传入只带 availability 的 metrics。
    && (row.subcomponent === undefined || row.format(metrics?.[row.field]) !== null));
  // 没有一行可画就不画底板：不留空行、不显示 0、不留一块空卡片。
  if (rows.length === 0) return null;

  const theme = resolveTheme(preset);
  const rect = resolveComponentRect(component, preset);
  const labelLine = Math.round(theme.label.size * theme.label.lineHeight);
  const valueLine = Math.round(theme.value.size * theme.value.lineHeight);
  const rowHeight = labelLine + valueLine + theme.rowGap;
  // 最后一行不留 rowGap，卡片高度随可用指标数收缩。
  const panelHeight = theme.paddingY * 2 + rows.length * rowHeight - theme.rowGap;

  if (panelHeight > rect.height) {
    throw new Error(
      `组件 ${component.id} 的矩形高 ${rect.height} px 容不下 ${rows.length} 行数据卡`
        + `（需要 ${panelHeight} px），请增大 rowSpan`,
    );
  }

  // 卡片贴组件矩形的底边（bottom-* 锚点）或顶边（top-* 锚点），收缩方向跟随锚点。
  const panel = {
    x: rect.x,
    y: isBottomAnchor(component.anchor) ? rect.y + rect.height - panelHeight : rect.y,
    width: rect.width,
    height: panelHeight,
  };

  const staticTexts = [];
  const dynamic = [];
  const valueFont = fontString(theme.value);
  const labelFont = fontString(theme.label);
  const unitFont = fontString(theme.unit);

  // 数值的固定步进只在预绘时算一次，随计划带到每帧，drawFrame 不再测量文字。
  ctx.font = valueFont;
  const valueTabular = tabularMetrics(ctx);

  rows.forEach((row, index) => {
    const rowTop = panel.y + theme.paddingY + index * rowHeight;
    const labelBaseline = rowTop + Math.round(theme.label.size * theme.ascentRatio);
    const valueBaseline = rowTop + labelLine + Math.round(theme.value.size * theme.ascentRatio);
    const textX = panel.x + theme.paddingX;

    staticTexts.push({
      text: row.label,
      font: labelFont,
      color: COLORS.label,
      x: textX,
      baseline: labelBaseline,
    });

    // 单位位置按该行的最大位数预留槽位（而非参考帧的实测宽度）：数值左对齐、单位固定，
    // 任一场实时数值都不会比槽位更宽，因此不会推动单位、更不会盖住它（横屏三位数心率 bug）。
    const slotWidth = measureTabularText(ctx, row.slot, valueTabular);

    staticTexts.push({
      text: row.unit,
      font: unitFont,
      color: COLORS.label,
      x: textX + slotWidth + theme.unitGap,
      baseline: valueBaseline,
    });

    dynamic.push({
      rowId: row.id,
      field: row.field,
      format: row.format,
      font: valueFont,
      color: row.color,
      ramp: row.ramp,
      x: textX,
      baseline: valueBaseline,
      value: row.format(metrics?.[row.field]),
      tabular: valueTabular,
    });
  });

  return {
    componentId: component.id,
    rect,
    panel: { ...panel, radius: theme.radius, strokeWidth: theme.strokeWidth },
    staticTexts,
    dynamic,
  };
}

/**
 * 等距圆柱投影：整条轨迹等比压进「组件矩形减去内边距」的框里并居中。
 *
 * 经度按平均纬度的余弦压缩（`cos(lat)`），保证小范围内东西向与南北向的比例正确；
 * 纬度为 0 或所有点重合时退化为中心一个点，不除零。
 *
 * 经纬度缺失（`null`）的采样点不参与投影，并把轨迹**断开**：相邻两次 GPS 有效之间
 * 各自成为独立的 `run`，因此「前 36 点无 GPS」不会从原点拉一条直线穿过去。
 *
 * @param {{ lat: number|null, lon: number|null, distanceM?: number|null }[]} samples
 * @param {{ x: number, y: number, width: number, height: number }} rect 组件矩形
 * @param {number} padding 内边距（px）
 * @returns {{ runs: { x: number, y: number, distanceM: number|null }[][],
 *             segmentCount: number, projection: object }}
 */
export function projectRoute(samples, rect, padding) {
  const runs = [];
  let current = null;
  let lastDistance = null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;

  for (const sample of samples ?? []) {
    const lat = sample?.lat;
    const lon = sample?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      current = null;
      continue;
    }
    if (Number.isFinite(sample.distanceM)) lastDistance = sample.distanceM;
    if (current === null) {
      current = [];
      runs.push(current);
    }
    // 缺距离的 GPS 点沿用上一有效距离：累计距离是单调量，缺值不该让高亮跳回起点。
    current.push({ lat, lon, distanceM: lastDistance });
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  const segmentCount = runs.reduce((count, run) => count + Math.max(0, run.length - 1), 0);
  if (runs.length === 0) {
    return { runs, segmentCount, projection: { scale: 0, cosLat: 1, offsetX: rect.x, offsetY: rect.y } };
  }

  const meanLat = (minLat + maxLat) / 2;
  const cosLat = Math.cos((meanLat * Math.PI) / 180);
  const spanX = (maxLon - minLon) * cosLat;
  const spanY = maxLat - minLat;
  const innerWidth = Math.max(0, rect.width - padding * 2);
  const innerHeight = Math.max(0, rect.height - padding * 2);

  // 某一轴跨度为 0 时该轴不限制缩放；两轴都为 0 时 scale 取 0（所有点重合，居中即可）。
  const scaleX = spanX > 0 ? innerWidth / spanX : Infinity;
  const scaleY = spanY > 0 ? innerHeight / spanY : Infinity;
  const rawScale = Math.min(scaleX, scaleY);
  const scale = Number.isFinite(rawScale) ? rawScale : 0;

  const offsetX = rect.x + (rect.width - spanX * scale) / 2;
  const offsetY = rect.y + (rect.height - spanY * scale) / 2;

  const projected = runs.map((run) => run.map((point) => ({
    x: offsetX + (point.lon - minLon) * cosLat * scale,
    y: offsetY + (maxLat - point.lat) * scale,
    distanceM: point.distanceM,
  })));

  return {
    runs: projected,
    segmentCount,
    projection: { scale, cosLat, offsetX, offsetY, minLat, minLon },
  };
}

/**
 * 已完成的轨迹：从起点高亮到当前时刻。
 *
 * 每帧按当前累计距离在轨迹上截断，返回可直接描边的路径段（`completed`）、
 * 截断点（`tip`）与行进方向（`heading`，屏幕坐标弧度）。距离落在 GPS 缺口里时
 * 只高亮到缺口前的最后一个点，不跨过缺口连线。
 *
 * @param {{ runs: { x: number, y: number, distanceM: number|null }[][] }} route 绘制计划里的路线
 * @param {number|null} distanceM 当前累计距离（米）
 * @returns {{ completed: { x: number, y: number }[][], tip: { x: number, y: number },
 *             heading: number|null } | null} 没有任何已完成的点时为 null
 */
export function routeProgressAt(route, distanceM) {
  if (!Number.isFinite(distanceM)) return null;

  const completed = [];
  let tip = null;
  let heading = null;
  let reached = false;

  for (const run of route.runs) {
    const runPoints = [];

    for (let index = 0; index < run.length; index += 1) {
      const point = run[index];
      // 没有距离的 GPS 点按 0 处理（只在活动开头出现，此时本来就在起点附近）。
      const distance = point.distanceM ?? 0;

      if (distance <= distanceM) {
        runPoints.push(point);
        continue;
      }

      // 当前距离落在本段内：按距离插值到精确位置，作为高亮终点与箭头起点。
      const before = run[index - 1];
      if (before !== undefined) {
        const beforeDistance = before.distanceM ?? 0;
        if (distance > beforeDistance) {
          const ratio = Math.max(0, Math.min(1, (distanceM - beforeDistance) / (distance - beforeDistance)));
          runPoints.push({
            x: before.x + (point.x - before.x) * ratio,
            y: before.y + (point.y - before.y) * ratio,
          });
        }
      }
      reached = true;
      break;
    }

    if (runPoints.length === 0) {
      // 本段还没开始（当前距离落在缺口里）：不画、也不跨缺口取方向。
      if (reached) break;
      continue;
    }

    const last = runPoints.at(-1);
    // 只有一个点的段没有可供描边的线段，不进路径；但它仍可能是截断点。
    if (runPoints.length > 1) {
      completed.push(runPoints);
      const before = runPoints.at(-2);
      const dx = last.x - before.x;
      const dy = last.y - before.y;
      // 方向只在本段内取：箭头不会跨过 GPS 缺口指向别处。
      heading = dx === 0 && dy === 0 ? null : Math.atan2(dy, dx);
    } else {
      heading = null;
    }
    tip = last;

    if (reached) break;
  }

  if (tip === null) return null;
  return { completed, tip, heading };
}

/** 速度接近 0（配速为 null / 非正 / 大于 1 h/km）时视为原地，不画方向箭头。 */
function isMoving(paceSecPerKm) {
  return Number.isFinite(paceSecPerKm) && paceSecPerKm > 0 && paceSecPerKm < 3600;
}

/**
 * 路线组件：解析组件矩形与投影后的轨迹。
 *
 * 完整路线不随时刻变化（静态层预绘）；已完成段与箭头在 `drawFrame` 里按当前距离重画。
 * 数据可用性来自 `availability.gps`，配置来自 `visible`，两者都成立才进入计划。
 */
function planRoute(ctx, { preset, component, metrics, activity }) {
  if (!shouldRender(component.visible, metrics?.availability?.gps === true)) return null;

  const samples = activity?.samples;
  if (!Array.isArray(samples) || samples.length === 0) return null;

  const theme = resolveTheme(preset);
  const rect = resolveComponentRect(component, preset);
  const route = projectRoute(samples, rect, theme.route.padding);
  // 没有任何有效经纬度：画不出路线，跳过而不是画一块空底板。
  if (route.runs.length === 0) return null;

  return {
    componentId: component.id,
    rect,
    panel: null,
    staticTexts: [],
    dynamic: [],
    route: {
      ...route,
      lineWidth: theme.route.lineWidth,
      baseColor: theme.route.baseColor,
      doneWidth: theme.route.doneWidth,
      doneColor: theme.route.doneColor,
      arrowLength: theme.route.arrowLength,
      arrowWidth: theme.route.arrowWidth,
      arrowColor: theme.route.arrowColor,
    },
  };
}

/** 把若干路径段描成一条折线（每段一个 moveTo，段与段之间不连线）。 */
function strokeRuns(ctx, runs) {
  ctx.beginPath();
  for (const run of runs) {
    if (run.length === 0) continue;
    ctx.moveTo(run[0].x, run[0].y);
    for (let index = 1; index < run.length; index += 1) {
      ctx.lineTo(run[index].x, run[index].y);
    }
  }
  ctx.stroke();
}

/** 静态层：完整路线（一次描边，不随时刻变化）。 */
function drawRouteBase(ctx, route) {
  ctx.strokeStyle = route.baseColor;
  ctx.lineWidth = route.lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  strokeRuns(ctx, route.runs);
}

/** 动态层：已完成段高亮 + 沿当前方向指的箭头。 */
function drawRouteProgress(ctx, route, metrics) {
  const progress = routeProgressAt(route, metrics?.distanceM);
  if (progress === null) return;

  if (progress.completed.length > 0) {
    ctx.strokeStyle = route.doneColor;
    ctx.lineWidth = route.doneWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    strokeRuns(ctx, progress.completed);
  }

  if (progress.heading === null || !isMoving(metrics?.paceSecPerKm)) return;

  const { tip } = progress;
  const dx = Math.cos(progress.heading);
  const dy = Math.sin(progress.heading);
  const halfWidth = route.arrowWidth / 2;
  ctx.beginPath();
  ctx.moveTo(tip.x + dx * route.arrowLength, tip.y + dy * route.arrowLength);
  ctx.lineTo(tip.x - dy * halfWidth, tip.y + dx * halfWidth);
  ctx.lineTo(tip.x + dy * halfWidth, tip.y - dx * halfWidth);
  ctx.closePath();
  ctx.fillStyle = route.arrowColor;
  ctx.fill();
}

/**
 * 同一累计距离的多个海拔取中位数：奇数取中间值，偶数取中间两数的算术平均。
 * 精确相等才进入同一组（由 Map 的键相等保证），不引入浮点容差。
 */
function medianAltitude(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * 海拔剖面预处理，顺序与 spec #19 A3a 一致且不可调换：
 * ① 过滤非有限海拔与无效距离（非有限或负数）；
 * ② 同一累计距离精确相等者用中位数合并（偶数取中间两数平均）；
 * ③ 按累计距离升序。
 *
 * 只读取采样点，返回新的 `{ distanceM, altitudeM }` 列表，绝不改写原始采样数据。
 * 没有任何有效点时返回 null（调用方据此整块不画）。
 */
function collectElevationSamples(samples) {
  const byDistance = new Map();
  for (const point of samples ?? []) {
    const distanceM = point?.distanceM;
    const altitudeM = point?.altitudeM;
    if (!Number.isFinite(distanceM) || distanceM < 0) continue;
    if (!Number.isFinite(altitudeM)) continue;
    const altitudes = byDistance.get(distanceM);
    if (altitudes === undefined) byDistance.set(distanceM, [altitudeM]);
    else altitudes.push(altitudeM);
  }
  if (byDistance.size === 0) return null;

  return [...byDistance.entries()]
    .map(([distanceM, altitudes]) => ({ distanceM, altitudeM: medianAltitude(altitudes) }))
    .sort((a, b) => a.distanceM - b.distanceM);
}

/**
 * 把合并后的海拔点映射成绘制坐标。
 *
 * 横轴严格按累计距离定位：平滑 x 会让曲线偏离真实距离轴，也会让标记与进度条错位，
 * 因此 3 点移动平均只作用于海拔（y）绘制坐标。首尾端点保留原值，点数 < 3 不平滑；
 * 每个点始终保留对应的累计距离，供动态标记按距离插值。
 */
function planElevationPoints(merged, totalDistanceM, plot, style) {
  let minAltitude = Number.POSITIVE_INFINITY;
  let maxAltitude = Number.NEGATIVE_INFINITY;
  for (const point of merged) {
    if (point.altitudeM < minAltitude) minAltitude = point.altitudeM;
    if (point.altitudeM > maxAltitude) maxAltitude = point.altitudeM;
  }
  const span = maxAltitude - minAltitude;

  const points = merged.map((point) => ({
    distanceM: point.distanceM,
    altitudeM: point.altitudeM,
    x: plot.x + Math.max(0, Math.min(1, point.distanceM / totalDistanceM)) * plot.width,
    // 海拔越高越靠上；平坦曲线放在剖面中线，避免除零。
    y: span === 0
      ? plot.y + plot.height / 2
      : plot.y + plot.height - ((point.altitudeM - minAltitude) / span) * plot.height,
  }));

  if (points.length >= 3) {
    // 同步平滑：每个内部点取「相邻三点原始 y」的平均，不能用已平滑过的邻点。
    const rawY = points.map((point) => point.y);
    for (let index = 1; index < points.length - 1; index += 1) {
      points[index].y = (rawY[index - 1] + rawY[index] + rawY[index + 1]) / 3;
    }
  }

  return {
    plot,
    points,
    lineWidth: style.profileLineWidth,
    lineColor: style.profileLineColor,
    doneColor: style.profileDoneColor,
    markerRadius: style.profileMarkerRadius,
    markerColor: style.profileMarkerColor,
  };
}

/** 动态标记位置：横轴按同一份 distanceM 的比例，纵向按累计距离在平滑后的曲线上插值。 */
function elevationMarkerAt(elevation, distanceM, totalDistanceM) {
  const { plot, points } = elevation;
  const ratio = Math.max(0, Math.min(1, distanceM / totalDistanceM));
  const x = plot.x + ratio * plot.width;

  if (distanceM <= points[0].distanceM) return { x, y: points[0].y, ratio };
  const last = points[points.length - 1];
  if (distanceM >= last.distanceM) return { x, y: last.y, ratio };

  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (distanceM >= from.distanceM && distanceM <= to.distanceM) {
      const span = to.distanceM - from.distanceM;
      const t = span === 0 ? 0 : (distanceM - from.distanceM) / span;
      return { x, y: from.y + (to.y - from.y) * t, ratio };
    }
  }
  return { x, y: last.y, ratio };
}

/** 静态层：海拔折线整场活动不变（平滑只作用于绘制坐标）。单点没有折线可画。 */
function drawElevationStatic(ctx, elevation) {
  const { points } = elevation;
  if (points.length < 2) return;

  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let index = 1; index < points.length; index += 1) {
    ctx.lineTo(points[index].x, points[index].y);
  }
  ctx.strokeStyle = elevation.lineColor;
  ctx.lineWidth = elevation.lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
}

/** 动态层：当前位置标记，每帧从传入的 metrics.distanceM 现算，不复用规划期比例。 */
function drawElevationMarker(ctx, elevation, distanceM, totalDistanceM) {
  const { x, y } = elevationMarkerAt(elevation, distanceM, totalDistanceM);
  ctx.beginPath();
  ctx.arc(x, y, elevation.markerRadius, 0, Math.PI * 2);
  ctx.fillStyle = elevation.markerColor;
  ctx.fill();
}

/**
 * 已完成的曲线点：从起点到当前距离，截断点与标记取同一位置。
 *
 * 横轴与规划点同为累计距离，因此直接取 `distanceM` 之前的规划点，再补一个
 * 按距离插值出来的截断点；0% 时没有已完成段，返回 null（整段都不描边）。
 */
function elevationCompletedPoints(elevation, distanceM, totalDistanceM) {
  if (!Number.isFinite(distanceM) || distanceM <= 0) return null;

  const tip = elevationMarkerAt(elevation, distanceM, totalDistanceM);
  const points = [];
  for (const point of elevation.points) {
    if (point.distanceM > distanceM) break;
    points.push(point);
  }
  if (points.length === 0) return null;

  const last = points[points.length - 1];
  if (last.x !== tip.x || last.y !== tip.y) points.push({ x: tip.x, y: tip.y });
  return points.length >= 2 ? points : null;
}

/** 动态层：已完成海拔段高亮（与距离条 / 标记同一份 metrics 快照）。 */
function drawElevationProgress(ctx, elevation, distanceM, totalDistanceM) {
  const points = elevationCompletedPoints(elevation, distanceM, totalDistanceM);
  if (points === null) return;

  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let index = 1; index < points.length; index += 1) {
    ctx.lineTo(points[index].x, points[index].y);
  }
  ctx.strokeStyle = elevation.doneColor;
  ctx.lineWidth = elevation.lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
}

/**
 * 进度组件：已跑距离 / 总距离 + 进度条（可带公里刻度）。
 *
 * 总距离来自整场活动的 `activity.totalDistanceM`，当前距离来自此刻的 `metrics.distanceM`；
 * 两者都是运行时数据，不写进配置。公里刻度只按真实 Lap 派生出的 `activity.kmMarkers` 落点，
 * Lap 不完整时那一段就没有刻度，绝不按整公里补齐。
 */
function planProgress(ctx, { preset, component, metrics, activity }) {
  if (component.visible !== true) return null;

  const totalDistanceM = activity?.totalDistanceM;
  const distanceM = metrics?.distanceM;
  // 比例的分母与分子都必须有真实取值，否则宁可整块不画。
  if (!Number.isFinite(totalDistanceM) || totalDistanceM <= 0) return null;
  if (!Number.isFinite(distanceM)) return null;

  const theme = resolveTheme(preset);
  const style = theme.progress;
  const rect = resolveComponentRect(component, preset);
  const valueLine = Math.round(style.value.size * style.value.lineHeight);

  // 海拔剖面：默认关闭。配置开启且活动确有海拔数据时才占位（shouldRender 双条件），
  // 没有有效点时整块不画，也不把面板撑高。
  const elevationOn = shouldRender(
    component.subcomponents?.elevationProfile === true,
    metrics?.availability?.altitude === true,
  );
  const elevationSamples = elevationOn ? collectElevationSamples(activity?.samples) : null;

  // 卡片固定部分（与剖面无关）：标签行、数值行、间距、进度条。
  const fixedHeight = style.paddingY * 2 + valueLine + style.barGap + style.barHeight;
  // 剖面吃剩下的高度，上限是主题里的设计高度（56 px）：3 行得 33、4 行得 56。
  const profileAvailable = rect.height - fixedHeight - style.profileGap;
  const profileHeight = elevationSamples === null
    ? 0
    : style.profileGap + Math.min(style.profileHeight, profileAvailable);

  if (elevationSamples !== null && profileAvailable < PROFILE_MIN_HEIGHT) {
    throw new Error(
      `组件 ${component.id} 的矩形高 ${rect.height} px 容不下海拔剖面`
        + `（剖面至少需要 ${PROFILE_MIN_HEIGHT} px，当前只剩 ${Math.max(0, profileAvailable)} px），`
        + '请增大 rowSpan',
    );
  }

  // 标签、数值、总量、单位排在同一行（行高按数值字号算），下面接进度条（与可选海拔剖面）。
  const panelHeight = fixedHeight + profileHeight;

  if (panelHeight > rect.height) {
    throw new Error(
      `组件 ${component.id} 的矩形高 ${rect.height} px 容不下进度卡`
        + `（需要 ${panelHeight} px），请增大 rowSpan`,
    );
  }

  const panel = {
    x: rect.x,
    y: isBottomAnchor(component.anchor) ? rect.y + rect.height - panelHeight : rect.y,
    width: rect.width,
    height: panelHeight,
  };
  const bar = {
    x: panel.x + style.paddingX,
    y: panel.y + style.paddingY + valueLine + style.barGap,
    width: panel.width - style.paddingX * 2,
    height: style.barHeight,
    radius: style.barRadius,
  };

  const elevation = elevationSamples === null ? undefined : planElevationPoints(
    elevationSamples,
    totalDistanceM,
    {
      x: bar.x,
      y: bar.y + bar.height + style.profileGap,
      width: bar.width,
      // 曲线铺满剖面框：框高取「剩余高度」与设计高度中较小的那个。
      height: Math.min(style.profileHeight, profileAvailable),
    },
    style,
  );

  const labelFont = fontString(style.label);
  const valueFont = fontString(style.value);
  const unitFont = fontString(style.unit);

  ctx.font = valueFont;
  const valueTabular = tabularMetrics(ctx, [':', '.']);
  const value = formatDistance(distanceM);
  const valueWidth = value === null ? 0 : measureTabularText(ctx, value, valueTabular);

  const baseline = panel.y + style.paddingY + Math.round(style.value.size * style.ascentRatio);
  const textX = panel.x + style.paddingX;

  ctx.font = labelFont;
  const labelTabular = tabularMetrics(ctx, [':', '.', '/', ' ']);
  const labelWidth = measureTabularText(ctx, 'DISTANCE', labelTabular);
  const valueX = textX + labelWidth + style.valueGap;

  const totalText = `/ ${formatDistance(totalDistanceM)}`;
  const totalWidth = measureTabularText(ctx, totalText, labelTabular);

  const staticTexts = [
    { text: 'DISTANCE', font: labelFont, color: COLORS.label, x: textX, baseline },
    {
      text: totalText,
      font: labelFont,
      color: COLORS.label,
      x: valueX + valueWidth + style.valueGap,
      baseline,
    },
    {
      text: 'KM',
      font: unitFont,
      color: COLORS.label,
      x: valueX + valueWidth + style.valueGap + totalWidth + theme.unitGap,
      baseline,
    },
  ];

  const markers = [];
  const lapMarkersOn = shouldRender(
    component.subcomponents?.lapMarkers === true,
    metrics?.availability?.lapMarkers === true,
  );
  if (lapMarkersOn) {
    for (const marker of activity?.kmMarkers ?? []) {
      if (!Number.isFinite(marker?.distanceM)) continue;
      const markerRatio = marker.distanceM / totalDistanceM;
      // 超出活动总距离的刻度没有落点；不补、不外推。
      if (markerRatio <= 0 || markerRatio > 1) continue;
      markers.push({ distanceM: marker.distanceM, ratio: markerRatio, x: bar.x + markerRatio * bar.width });
    }
  }

  return {
    componentId: component.id,
    rect,
    panel: { ...panel, radius: theme.radius, strokeWidth: theme.strokeWidth },
    staticTexts,
    dynamic: [
      {
        rowId: 'distance',
        field: 'distanceM',
        format: formatDistance,
        font: valueFont,
        color: COLORS.value,
        x: valueX,
        baseline,
        value,
        tabular: valueTabular,
      },
    ],
    progress: {
      bar,
      ratio: Math.max(0, Math.min(1, distanceM / totalDistanceM)),
      totalDistanceM,
      trackColor: style.trackColor,
      fillColor: style.fillColor,
      markers,
      marker: {
        width: style.markerWidth,
        height: bar.height + style.markerOverhang * 2,
        color: style.markerColor,
      },
      // 未启用 / 无有效海拔时为 undefined：静态层与逐帧层都据此整块跳过。
      elevation,
    },
  };
}

/** 距离格式：千米两位小数（3.2105 km → "3.21"）；无效值交给 drawFrame 跳过。 */
function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters < 0) return null;
  return (meters / 1000).toFixed(2);
}

/** 静态层：进度条轨道、公里刻度与海拔折线（整场活动不变）。 */
function drawProgressStatic(ctx, progress) {
  const { bar } = progress;
  roundedPath(ctx, bar, Math.min(bar.radius, bar.width / 2, bar.height / 2));
  ctx.fillStyle = progress.trackColor;
  ctx.fill();

  if (progress.markers.length > 0) {
    const half = progress.marker.height / 2;
    ctx.beginPath();
    for (const marker of progress.markers) {
      ctx.moveTo(marker.x, bar.y - half);
      ctx.lineTo(marker.x, bar.y + bar.height + half);
    }
    ctx.strokeStyle = progress.marker.color;
    ctx.lineWidth = progress.marker.width;
    ctx.stroke();
  }

  if (progress.elevation !== undefined) drawElevationStatic(ctx, progress.elevation);
}

/**
 * 动态层：按当前时刻的距离重算比例再画填充，不复用规划期的 `ratio` 快照。
 * `progress.ratio` 只是 prepareStatic 那一帧的值；帧循环里距离一直在变，
 * 必须像路线组件的 drawRouteProgress 那样从传入的 metrics 现算（否则数字动、条不动）。
 */
function drawProgressFrame(ctx, progress, metrics) {
  const { bar, totalDistanceM } = progress;
  const distanceM = metrics?.distanceM;
  // 规划期已校验 totalDistanceM 有效；当前帧取不到距离就宁可不画，也不退回旧值。
  if (!Number.isFinite(distanceM)) return;
  const ratio = Math.max(0, Math.min(1, distanceM / totalDistanceM));
  const width = ratio * bar.width;

  if (width > 0) {
    roundedPath(ctx, { x: bar.x, y: bar.y, width, height: bar.height }, Math.min(bar.radius, width / 2, bar.height / 2));
    ctx.fillStyle = progress.fillColor;
    ctx.fill();
  }

  // 海拔已完成段与当前位置标记都与距离条取同一份 metrics 快照，本帧现算，不用规划期比例。
  if (progress.elevation !== undefined) {
    drawElevationProgress(ctx, progress.elevation, distanceM, totalDistanceM);
    drawElevationMarker(ctx, progress.elevation, distanceM, totalDistanceM);
  }
}

/** 温度：取整（快照的小数位对画面没有意义，也不做单位换算）；单位单独用 unit 字号画。 */
function formatTemperature(celsius) {
  return Number.isFinite(celsius) ? String(Math.round(celsius)) : null;
}

/** 相对湿度：整数百分比。 */
function formatHumidity(pct) {
  return Number.isFinite(pct) ? `${Math.round(pct)}%` : null;
}

/** 降水量：一位小数 + MM。 */
function formatPrecipitation(mm) {
  return Number.isFinite(mm) ? `${mm.toFixed(1)} MM` : null;
}

/**
 * 天气组件：上半部是会走的时间，下半部是冻结的天气快照（ADR 0017）。
 *
 * 卡面四行：日期 + 时钟（17 px，分列左右）、温度（46 px）、`ELAPSED` + 已用时间（34 px）、
 * 详情（短语 · 湿度 · 降水，15 px）。三行时间从当前快照现算、进动态层；温度与详情整场不变、
 * 留在静态层。日期与时钟按「起始 UTC + 当前 `tMs` → 工程时区」计算，已用时间直接取 `tMs`，
 * 两者都不使用渲染机器的当前时间。
 *
 * 门控（ADR 0017 第 5 条：逐行）：
 * - 缺起始时刻 → 只不画日期与时钟；缺 `tMs` → 只不画已用时间；
 * - 天气段缺哪个少哪个：只有温度时详情行没有湿度 / 降水，天气码不是整数时省略短语；
 * - 四段都画不出来才整块不画（ADR 0004 的组件级门控在这里下沉到行）。
 *
 * ⚠️ 时间行的「有没有」必须看**数据能力**（起始时刻可解析、快照带 `tMs`），不能看参考帧的取值：
 * 静态层只在参考帧预绘一次（`createHudRenderer` 取第 0 帧），而第 0 帧可能早于活动首点
 * （`alignmentOffsetMs` 不为 0，视频先于开表），此时 `tMs` 为负、三个时间值都是 null。
 * 若按取值决定行，整张卡会被永久规划成「没有时间」的矮卡，逐帧再怎么算也没有位置画数字——
 * 校准页与正式成片都会退化成旧卡。取值是否可用只在 `drawFrame` 里逐帧判断（null 就不画）。
 */
function planWeather(ctx, { preset, component, metrics, activity, weatherSnapshot, timezone }) {
  const tz = timezone ?? DEFAULT_TIMEZONE;
  const startTimeUtc = activity?.startTimeUtc;
  const tMs = metrics?.tMs;

  const date = wallDateAt(startTimeUtc, tMs, tz);
  const clock = wallClockAt(startTimeUtc, tMs, tz);
  const elapsed = formatElapsedHms(tMs);

  // 能力判断：只要有起始时刻且时间轴给了 `tMs`，日期 / 时钟 / 已用时间这三个位置就永远预留，
  // 具体某一帧算不出值（例如参考帧早于首点）由 drawFrame 跳过一次落笔。
  const hasTMs = typeof tMs === 'number' && Number.isFinite(tMs);
  const hasStartTime = typeof startTimeUtc === 'string' && Number.isFinite(Date.parse(startTimeUtc));

  const merged = mergeWeatherValues(weatherSnapshot);
  const values = merged?.values ?? {};
  const temperature = formatTemperature(values.temperatureC);
  const phrase = weatherPhrase(values.weatherCode);
  // 短语与湿度、降水同排：46 px 的温度行容不下「22 °C DRIZZLE」之后再接时间（ADR 0017 第 2 条）。
  const detailParts = [
    phrase,
    formatHumidity(values.humidityPct),
    formatPrecipitation(values.precipitationMm),
  ].filter((part) => part !== null);
  const detail = detailParts.length === 0 ? null : detailParts.join(' · ');

  const hasTimeRow = hasTMs && hasStartTime;
  const hasElapsedRow = hasTMs;
  const hasValueRow = temperature !== null;
  const hasDetailRow = detail !== null;

  const dataAvailable = hasTimeRow || hasElapsedRow || hasValueRow || hasDetailRow;
  if (!shouldRender(component.visible === true, dataAvailable)) return null;

  const theme = resolveTheme(preset);
  const style = theme.weather;
  const rect = resolveComponentRect(component, preset);
  const labelLine = Math.round(style.label.size * style.label.lineHeight);
  const valueLine = Math.round(style.value.size * style.value.lineHeight);
  const timeLine = Math.round(style.time.size * style.time.lineHeight);
  const detailLine = Math.round(style.unit.size * style.unit.lineHeight);

  // 从上往下累加行高，面板高度随可用内容收缩（与数据卡一致，最后一行不留间距）。
  // 这里只算相对面板顶部的偏移，确定面板位置后再加到基线上。
  let offset = style.paddingY;
  let timeOffset = null;
  if (hasTimeRow) {
    timeOffset = offset + Math.round(style.label.size * style.ascentRatio);
    offset += labelLine;
  }
  let valueOffset = null;
  if (hasValueRow) {
    offset += style.labelToValueGap;
    valueOffset = offset + Math.round(style.value.size * style.ascentRatio);
    offset += valueLine;
  }
  let elapsedOffset = null;
  if (hasElapsedRow) {
    offset += style.timeRowGap;
    elapsedOffset = offset + Math.round(style.time.size * style.ascentRatio);
    offset += timeLine;
  }
  let detailOffset = null;
  if (hasDetailRow) {
    offset += style.valueToDetailGap;
    detailOffset = offset + Math.round(style.unit.size * style.ascentRatio);
    offset += detailLine;
  }
  const panelHeight = offset + style.paddingY;

  if (panelHeight > rect.height) {
    throw new Error(
      `组件 ${component.id} 的矩形高 ${rect.height} px 容不下天气卡`
        + `（需要 ${panelHeight} px），请增大 rowSpan`,
    );
  }

  const panel = {
    x: rect.x,
    y: isBottomAnchor(component.anchor) ? rect.y + rect.height - panelHeight : rect.y,
    width: rect.width,
    height: panelHeight,
  };

  const textX = panel.x + style.paddingX;
  const rightX = panel.x + panel.width - style.paddingX;
  const baselineOf = (relative) => (relative === null ? null : panel.y + relative);
  const labelFont = fontString(style.label);
  const valueFont = fontString(style.value);
  const timeFont = fontString(style.time);
  const unitFont = fontString(style.unit);
  const staticTexts = [];
  const dynamic = [];

  if (hasTimeRow) {
    const baseline = baselineOf(timeOffset);
    // 时钟右对齐：按参考串 `00:00:00` 预量宽度。数字走等宽步进，任何取值都同宽，
    // 所以跳秒时整串数字不左右跳，也不必每帧测量。
    ctx.font = labelFont;
    const labelTabular = tabularMetrics(ctx, [':', '-']);
    const clockWidth = measureTabularText(ctx, '00:00:00', labelTabular);
    dynamic.push({
      rowId: 'date',
      compute: (frame) => wallDateAt(startTimeUtc, frame?.tMs, tz),
      font: labelFont,
      color: COLORS.label,
      x: textX,
      baseline,
      value: date,
      tabular: labelTabular,
    });
    dynamic.push({
      rowId: 'clock',
      compute: (frame) => wallClockAt(startTimeUtc, frame?.tMs, tz),
      font: labelFont,
      color: COLORS.label,
      x: rightX - clockWidth,
      baseline,
      value: clock,
      tabular: labelTabular,
    });
  }

  if (hasValueRow) {
    const baseline = baselineOf(valueOffset);
    ctx.font = valueFont;
    const temperatureWidth = Math.round(ctx.measureText(temperature).width);
    staticTexts.push({ text: temperature, font: valueFont, color: COLORS.value, x: textX, baseline });
    staticTexts.push({
      text: '°C',
      font: unitFont,
      color: COLORS.label,
      x: textX + temperatureWidth + style.unitGap,
      baseline,
    });
  }

  if (hasElapsedRow) {
    const baseline = baselineOf(elapsedOffset);
    const elapsedLabel = 'ELAPSED';
    ctx.font = unitFont;
    const labelWidth = Math.round(ctx.measureText(elapsedLabel).width);
    staticTexts.push({ text: elapsedLabel, font: unitFont, color: COLORS.label, x: textX, baseline });
    ctx.font = timeFont;
    dynamic.push({
      rowId: 'elapsed',
      compute: (frame) => formatElapsedHms(frame?.tMs),
      font: timeFont,
      color: COLORS.value,
      x: textX + labelWidth + style.labelValueGap,
      baseline,
      value: elapsed,
      tabular: tabularMetrics(ctx),
    });
  }

  if (hasDetailRow) {
    staticTexts.push({
      text: detail,
      font: unitFont,
      color: COLORS.label,
      x: textX,
      baseline: baselineOf(detailOffset),
    });
  }

  return {
    componentId: component.id,
    rect,
    panel: { ...panel, radius: theme.radius, strokeWidth: theme.strokeWidth },
    staticTexts,
    dynamic,
    weather: {
      values,
      phrase,
      date,
      wallClock: clock,
      elapsed,
      overridden: merged?.overridden ?? [],
    },
  };
}

/**
 * 按组件 id 分派。
 * 未列出的组件一律跳过（没有绘制实现就不画）。
 */
const DRAWERS = {
  metrics: planMetrics,
  route: planRoute,
  progress: planProgress,
  weather: planWeather,
};

/** 绘制顺序：`zIndex` 小的先画（ADR 0005：层级由布局显式给出）。 */
function sortForDraw(components) {
  return [...(components ?? [])]
    .map((component, index) => ({ component, index }))
    .sort((a, b) => {
      const az = Number.isFinite(a.component?.zIndex) ? a.component.zIndex : 0;
      const bz = Number.isFinite(b.component?.zIndex) ? b.component.zIndex : 0;
      return az - bz || a.index - b.index;
    })
    .map(({ component }) => component);
}

/** 生成绘制计划；同一份计划同时供静态层、每帧数值与关键区域使用。 */
function buildPlan(ctx, { preset, components, metrics, activity, weatherSnapshot, timezone }) {
  const plan = [];
  for (const component of sortForDraw(components)) {
    if (typeof component?.id !== 'string') continue;
    const drawer = DRAWERS[component.id];
    if (drawer === undefined) continue;
    const item = drawer(ctx, { preset, component, metrics, activity, weatherSnapshot, timezone });
    if (item !== null) plan.push(item);
  }
  return plan;
}

/** 静态层落笔：底板一次填充 + 一次描边，标签与单位各写一次，完整路线一次描边。 */
function drawStaticLayer(ctx, plan) {
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';

  for (const item of plan) {
    if (item.panel !== null) {
      roundedPath(ctx, item.panel, item.panel.radius);
      ctx.fillStyle = COLORS.panelFill;
      ctx.fill();
      ctx.strokeStyle = COLORS.panelStroke;
      ctx.lineWidth = item.panel.strokeWidth;
      ctx.stroke();
    }

    for (const text of item.staticTexts) {
      ctx.font = text.font;
      ctx.fillStyle = text.color;
      ctx.fillText(text.text, text.x, text.baseline);
    }

    // 完整路线整场活动都不变，属于静态层；已完成段与箭头每帧重画。
    if (item.route !== undefined) drawRouteBase(ctx, item.route);
    if (item.progress !== undefined) drawProgressStatic(ctx, item.progress);
  }

  ctx.restore();
}

/**
 * 预绘静态层。
 *
 * 调用方（适配层）负责创建离屏画布并把它的 `ctx` 传进来；本函数只落笔、不做环境操作。
 * 返回的对象要原样交给 `drawFrame` 的 `static` 参数。
 *
 * `activity` 是整场活动的数据（`readTcx` 的形状），提供路线轨迹与总距离；
 * `metrics` 只描述当前时刻。两者分开，避免把整条轨迹塞进每一帧的指标里。
 *
 * `weatherSnapshot` 与 `timezone` 是静态覆盖（ADR 0005）：天气卡只读配置里的快照，
 * 渲染期不联网、不读时钟；缺快照时整块不画。
 *
 * @param {CanvasRenderingContext2D} ctx 离屏画布的上下文
 * @param {{ preset: object, components: object[], metrics: object, activity?: object,
 *           weatherSnapshot?: object, timezone?: string }} input
 * @returns {{ canvas: object, plan: object[] }}
 */
export function prepareStatic(ctx, { preset, components, metrics, activity, weatherSnapshot, timezone }) {
  const plan = buildPlan(ctx, { preset, components, metrics, activity, weatherSnapshot, timezone });
  drawStaticLayer(ctx, plan);
  return { canvas: ctx.canvas, plan };
}

/**
 * 绘制一帧：清屏 → 一次合成静态层 → 只画会变的数值。
 *
 * 不接收 `components`：几何全部来自 `prepareStatic` 返回的计划，
 * 这样「静态层用一份布局、数值用另一份布局」的错误在接口上就写不出来。
 *
 * @param {CanvasRenderingContext2D} ctx 每帧复用的画布上下文
 * @param {{ preset: object, metrics: object, static: { canvas: object, plan: object[] } }} input
 */
export function drawFrame(ctx, { preset, metrics, static: staticLayer }) {
  if (staticLayer === undefined || staticLayer === null || staticLayer.canvas === undefined) {
    throw new Error('drawFrame 需要 prepareStatic 返回的静态层（static.canvas 缺失）');
  }

  const { width, height } = preset;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(staticLayer.canvas, 0, 0);

  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  for (const item of staticLayer.plan) {
    for (const entry of item.dynamic) {
      // 时间类取值由多个字段派生（起始 UTC + tMs），用 compute 从当前快照现算；
      // 其余数值直接格式化快照字段。
      const value = entry.compute === undefined
        ? entry.format(metrics?.[entry.field])
        : entry.compute(metrics);
      // 该时刻取不到值就不画数字：不留占位、不写 0（ADR 0004）。
      if (value === null) continue;
      ctx.font = entry.font;
      // 有色阶的行按当前帧原始数值取色（纯函数、逐帧确定）；无则沿用固定色。
      ctx.fillStyle = entry.ramp === undefined
        ? entry.color
        : rampColorAt(metrics?.[entry.field], entry.ramp);
      drawTabularText(ctx, value, entry.x, entry.baseline, entry.tabular);
    }

    // 路线的已完成段与方向箭头随当前距离变化，每帧重画（完整路线已在静态层）。
    if (item.route !== undefined) drawRouteProgress(ctx, item.route, metrics);
    if (item.progress !== undefined) drawProgressFrame(ctx, item.progress, metrics);
  }
  ctx.restore();
}

/** 文字外扩的保护带（px @ 短边 1080），用于关键区域（ADR 0001）。 */
const TEXT_PROTECTION_PX = 4;
/** 组件边界矩形外扩（px），用于关键区域（ADR 0001）。 */
export const COMPONENT_REGION_INFLATE_PX = 8;

/** 单条文字的实际绘制包围盒（含基线附近的保护带）。 */
function textBox(ctx, entry, preset) {
  const protection = Math.max(1, Math.round(TEXT_PROTECTION_PX * (preset?.scale ?? 1)));
  ctx.font = entry.font;
  const metrics = ctx.measureText(entry.text);
  const size = Number.parseFloat(/(\d+(?:\.\d+)?)px/.exec(entry.font)?.[1] ?? '0') || 16;
  const width = measureTabularText(ctx, entry.text);
  const ascent = Number.isFinite(metrics.actualBoundingBoxAscent)
    ? metrics.actualBoundingBoxAscent
    : size * 0.78;
  const descent = Number.isFinite(metrics.actualBoundingBoxDescent)
    ? metrics.actualBoundingBoxDescent
    : size * 0.22;

  return {
    x: entry.x - protection,
    y: entry.baseline - ascent - protection,
    width: width + protection * 2,
    height: ascent + descent + protection * 2,
  };
}

/**
 * 关键区域（GLOSSARY）：组件边界矩形外扩 8 px ∪ 文字实际绘制包围盒（含保护带）。
 *
 * 比对脚本用它确定更严格容差的范围；`kind` 区分两类区域：
 * - `component`：组件边界矩形（底板、描边、留白），比对时严格逐像素；
 * - `text`：文字实际绘制包围盒，允许 ±1 px 的字形相位差（平台光栅器差异）。
 * 返回未合并的矩形列表，合并与面积统计由调用方完成。
 *
 * @param {CanvasRenderingContext2D} ctx 只用于测量文字的上下文
 * @param {{ preset: object, components: object[], metrics: object, activity?: object,
 *           weatherSnapshot?: object, timezone?: string }} input
 * @returns {{ kind: 'component' | 'text', x: number, y: number, width: number, height: number }[]}
 */
export function collectCriticalRegions(ctx, {
  preset, components, metrics, activity, weatherSnapshot, timezone,
}) {
  const plan = buildPlan(ctx, { preset, components, metrics, activity, weatherSnapshot, timezone });
  const inflate = Math.max(1, Math.round(COMPONENT_REGION_INFLATE_PX * (preset?.scale ?? 1)));
  const regions = [];

  for (const item of plan) {
    const { x, y, width, height } = item.rect;
    regions.push({
      kind: 'component',
      componentId: item.componentId,
      x: x - inflate,
      y: y - inflate,
      width: width + inflate * 2,
      height: height + inflate * 2,
    });
    for (const text of item.staticTexts) regions.push({ kind: 'text', ...textBox(ctx, text, preset) });
    for (const entry of item.dynamic) {
      if (entry.value === null) continue;
      regions.push({ kind: 'text', ...textBox(ctx, { ...entry, text: entry.value }, preset) });
    }
  }

  return regions;
}
