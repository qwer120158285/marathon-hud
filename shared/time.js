/**
 * 时间 HUD 的共享纯函数（零 DOM、零网络、零 Node 专有 API）。
 *
 * 依据 spec #19 / ADR 0011「唯一播放位置契约」：墙钟与已用时间都从同一份运动指标快照派生，
 * 墙钟严格按 `T_墙钟 = 转时区( T_起始UTC + t_相对 )` 计算——先把相对时间加到活动起始 UTC 上，
 * 再转换到工程时区格式化。禁止先把起始时间转成本地时间再相加（跨午夜 / 跨时区 / 夏令时
 * 切换会出错），也禁止使用渲染机器的当前时间。
 *
 * 时区换算用 `Intl.DateTimeFormat` 而不是自己算偏移：两端（浏览器 / Node）都有 ECMA-402，
 * 且不需要打包时区数据。
 */

/** 两位补零。 */
function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * 时 / 分 / 秒 → `HH:MM:SS`。
 *
 * 小时不做 24 进制回绕：跨多天的活动如实显示 `100:00:00`，而不是回绕成 `04:00:00`。
 *
 * @param {number} hours 非负整数
 * @param {number} minutes 0–59
 * @param {number} seconds 0–59
 * @returns {string}
 */
function hms(hours, minutes, seconds) {
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * 已用时间：相对活动首点的毫秒数 → `HH:MM:SS`。
 *
 * 截断到秒（不四舍五入）：已用时间不能比真实时间早跳一秒。
 *
 * @param {unknown} tMs 当前快照的 `tMs`
 * @returns {string|null} 缺失 / 非有限 / 负数时返回 null，调用方据此整块不画
 */
export function formatElapsedHms(tMs) {
  if (typeof tMs !== 'number' || !Number.isFinite(tMs) || tMs < 0) return null;
  const totalSeconds = Math.floor(tMs / 1000);
  return hms(
    Math.floor(totalSeconds / 3600),
    Math.floor(totalSeconds / 60) % 60,
    totalSeconds % 60,
  );
}

/**
 * 建一个按时区取字段的格式化器。
 *
 * 非法时区在构造时就抛，文案与既有墙钟报错一致：渲染期不该等到绘制某一帧才发现配置写错。
 *
 * @param {string} timezone IANA 时区名
 * @param {object} options Intl.DateTimeFormat 的字段选项
 * @returns {Intl.DateTimeFormat}
 */
function zoneFormatter(timezone, options) {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, ...options });
  } catch {
    throw new Error(`timezone 不是合法时区：${JSON.stringify(timezone)}（例如 Asia/Shanghai）`);
  }
}

/**
 * 指定 UTC 时刻在配置时区下的 `YYYY-MM-DD`。
 *
 * 用 `formatToParts` 逐字段取值而不是直接取 `format()` 的字符串：字段顺序与分隔符由区域设置决定，
 * 逐字段拼装才能在两端都稳定得到 `2026-11-15`。
 *
 * @param {number} epochMs UTC 时刻（毫秒）
 * @param {string} timezone IANA 时区名
 * @returns {string|null} 时刻非法时返回 null
 */
export function formatDateYmd(epochMs, timezone) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return null;
  const parts = zoneFormatter(timezone, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(epochMs));
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/**
 * 指定 UTC 时刻在配置时区下的 `HH:MM:SS`。
 *
 * 用 `formatToParts` 组装而不是直接取 `format()` 的字符串：两端的分隔符与顺序虽然一致，
 * 但逐字段取值才能把 `24` 时归一为 `00`（部分引擎的 h24 周期会在午夜给出 24）。
 *
 * @param {number} epochMs UTC 时刻（毫秒）
 * @param {string} timezone IANA 时区名
 * @returns {string|null} 时刻非法时返回 null
 */
export function formatClockHms(epochMs, timezone) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return null;

  const formatter = zoneFormatter(timezone, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(new Date(epochMs));
  const part = (type) => Number(parts.find((entry) => entry.type === type)?.value);
  // 引擎若以 h24 周期给出 `24` 时（午夜），归一为 `00`。
  const hour = part('hour') % 24;
  return hms(hour, part('minute'), part('second'));
}

/**
 * 墙钟：活动起始 UTC + 当前快照的相对时间，再按工程时区格式化。
 *
 * 计算顺序是本函数的全部意义：先把 `tMs` 加到 `Date.parse(startTimeUtc)` 上得到 UTC 时刻，
 * 最后一步才转时区。两步调换会让跨午夜与夏令时切换出现一小时或一天的偏差。
 *
 * @param {string|undefined} startTimeUtc 活动开始时刻（ISO 8601，UTC）
 * @param {unknown} tMs 当前快照的 `tMs`
 * @param {string} timezone 工程时区
 * @returns {string|null} 起始时间或相对时间不可用时返回 null
 */
export function wallClockAt(startTimeUtc, tMs, timezone) {
  if (typeof startTimeUtc !== 'string') return null;
  const startMs = Date.parse(startTimeUtc);
  if (!Number.isFinite(startMs)) return null;
  if (typeof tMs !== 'number' || !Number.isFinite(tMs) || tMs < 0) return null;
  return formatClockHms(startMs + tMs, timezone);
}

/**
 * 墙钟日期：与 `wallClockAt` 同一条时间轴，只是取年月日。
 *
 * 单独成函数而不是把日期拼进 `HH:MM:SS`：卡上日期与时钟分列左右两端，是两个可独立缺失的取值。
 * 计算顺序同样重要——先加 `tMs` 得到 UTC 时刻，最后一步才转时区，否则跨午夜会差一天。
 *
 * @param {string|undefined} startTimeUtc 活动开始时刻（ISO 8601，UTC）
 * @param {unknown} tMs 当前快照的 `tMs`
 * @param {string} timezone 工程时区
 * @returns {string|null} `YYYY-MM-DD`；起始时间或相对时间不可用时返回 null
 */
export function wallDateAt(startTimeUtc, tMs, timezone) {
  if (typeof startTimeUtc !== 'string') return null;
  const startMs = Date.parse(startTimeUtc);
  if (!Number.isFinite(startMs)) return null;
  if (typeof tMs !== 'number' || !Number.isFinite(tMs) || tMs < 0) return null;
  return formatDateYmd(startMs + tMs, timezone);
}
