/**
 * 源视频规格探测与比对（ADR 0003「尺寸校验」、SPEC-v1 第 4 节第 4 步）。
 *
 * 工具绝不 scale / crop / pad：源视频规格与画布预设不一致就拒绝导出，
 * 并报出实际值与期望值。分辨率一致不等于画幅一致（1920×1080 与 1080×1920
 * 像素总数相同），所以 width / height / SAR / DAR 分别比较，并检查旋转元数据。
 *
 * 色深与帧率另算两类：
 * - 色深只在**出片口径**硬拒：出片编码固定 8 bit yuv420p，10 bit 源静默降到 8 bit
 *   会出色带，而这类损坏直到成片才看得见，返工成本极高。抽帧预览不经过成片编码器，
 *   同一事实降级为提示（ADR 0022）。
 * - 帧率只是**提示**。重采样不改变时长，只是帧号与源不同；它不影响能否出片，
 *   但会影响「第 N 帧对应源视频哪一帧」这类核对，所以要说出来而不是沉默。
 */
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

/**
 * 成片时长容差（毫秒）：固定值，不再用「基本一致」之类的模糊表述。
 * 推导基础是 `max(1000, 1000/fps)`：fps ≥ 1 时 1000/fps ≤ 1000，取整到 1000 ms。
 */
export const DURATION_TOLERANCE_MS = 1000;

/** 源视频缺失或 ffprobe 无法解析：属于「数据源缺失」，由 CLI 转成退出码 4。 */
export class ProbeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProbeError';
  }
}

/** 四分之一圈（90 / 270 / -90 / -270）才交换宽高；180° 不交换。 */
export function isQuarterTurn(rotation) {
  return Math.abs(rotation) % 180 === 90;
}

/** `"9:16"` → 0.5625；`"0:1"` / `"N/A"` / 非法值 → null（ffmpeg 用 0:1 表示未知）。 */
function parseRatio(value) {
  if (typeof value !== 'string') return null;
  const [numerator, denominator] = value.split(':').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return null;
  if (numerator <= 0 || denominator <= 0) return null;
  return numerator / denominator;
}

/** 宽高 → 最简比例文本，例如 1080×1920 → `9:16`。 */
function ratioLabel(width, height) {
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(width, height);
  return `${width / divisor}:${height / divisor}`;
}

/**
 * 解析容器级创建时刻 `format.tags.creation_time`（UTC ISO 8601）。
 *
 * 它只是建议偏移量的推导依据，不代表绝对可信的拍摄时刻：缺失、ffprobe 的 `N/A`
 * 或无法解析时一律返回 `null`，不抛错——探测素材不该因为少这个标签就失败。
 * 归一化成 ISO 字符串，便于原样展示与跨时区比较。
 *
 * @param {{ format?: object }} json
 * @returns {string | null}
 */
export function parseCreationTime(json) {
  const value = json?.format?.tags?.creation_time;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'N/A') return null;
  const timeMs = Date.parse(trimmed);
  return Number.isFinite(timeMs) ? new Date(timeMs).toISOString() : null;
}

/**
 * 解析 `ffprobe -show_streams -show_format -of json` 的输出。
 *
 * 旋转标记优先取 `side_data_list`（Display Matrix，ffprobe 4.4.1 的现行位置），
 * 兼容旧版 / mov 容器的 `tags.rotate`。旋转角保留原始符号，只在比对时判断是否四分之一圈。
 *
 * @param {{ streams?: object[], format?: object }} json
 * 色彩字段（`colorTransfer` / `colorPrimaries` 等）与音轨数也在这里一并取出：
 * HDR 准入与派生物的音轨核对都用同一份探测事实，不让调用方再解析一遍 ffprobe 输出。
 *
 * @returns {{ width: number, height: number, sar: string, dar: string, rotation: number,
 *             durationSec: number, codecName: string|null, pixFmt: string|null,
 *             bitDepth: number|null, frameRateText: string|null, frameRate: number|null,
 *             colorTransfer: string|null, colorPrimaries: string|null,
 *             colorSpace: string|null, colorRange: string|null, audioStreamCount: number }}
 */
export function parseProbeJson(json) {
  const stream = (json.streams ?? []).find((entry) => entry.codec_type === 'video');
  if (stream === undefined) {
    throw new ProbeError('合成源里没有视频流');
  }

  const width = Number(stream.width);
  const height = Number(stream.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new ProbeError(`合成源分辨率不可用（${stream.width}×${stream.height}）`);
  }

  const sideDataRotation = (stream.side_data_list ?? [])
    .map((entry) => Number(entry.rotation))
    .find((value) => Number.isFinite(value));
  const legacyRotation = Number(stream.tags?.rotate);
  const rotation = sideDataRotation ?? (Number.isFinite(legacyRotation) ? legacyRotation : 0);

  const durationSec = Number(stream.duration ?? json.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new ProbeError('合成源没有可用的时长，无法换算出总帧数');
  }

  const codecName = typeof stream.codec_name === 'string' ? stream.codec_name : null;
  const pixFmt = typeof stream.pix_fmt === 'string' ? stream.pix_fmt : null;
  // 帧率优先取 avg_frame_rate（VFR 时它是平均值，r_frame_rate 只是基频）。
  const frameRateText = typeof stream.avg_frame_rate === 'string' && stream.avg_frame_rate !== '0/0'
    ? stream.avg_frame_rate
    : (typeof stream.r_frame_rate === 'string' ? stream.r_frame_rate : null);

  // 色彩字段与音轨数（ADR 0022）：HDR 准入与派生物的音轨核对都从同一份探测结果取，
  // 不让 CLI 再解析一遍 ffprobe 的散文输出。`N/A` 与缺失同样按「未标注」处理。
  const colorField = (value) => (
    typeof value === 'string' && value.trim() !== '' && value !== 'N/A' ? value : null
  );
  const audioStreamCount = (json.streams ?? [])
    .filter((entry) => entry.codec_type === 'audio').length;

  return {
    width,
    height,
    sar: stream.sample_aspect_ratio ?? '0:1',
    dar: stream.display_aspect_ratio ?? '0:1',
    rotation,
    durationSec,
    codecName,
    pixFmt,
    bitDepth: bitDepthOf(pixFmt, stream.bits_per_raw_sample),
    frameRateText,
    frameRate: parseFrameRate(frameRateText ?? ''),
    colorTransfer: colorField(stream.color_transfer),
    colorPrimaries: colorField(stream.color_primaries),
    colorSpace: colorField(stream.color_space),
    colorRange: colorField(stream.color_range),
    audioStreamCount,
  };
}

/**
 * 运行 ffprobe 并返回原始 JSON；文件缺失、启动失败、退出码非零都抛 ProbeError。
 * 只跑一次进程，规格、创建时刻与（可选的）帧数从同一份输出里各取所需。
 *
 * `countFrames` 打开 `-count_frames`（逐帧解码，慢但精确）：成片落定前要核对帧数，
 * 而容器元数据里的 `nb_frames` 由编码器写入、并不可靠，所以这里数实际帧。
 *
 * @param {string} filePath
 * @param {{ ffprobePath?: string, countFrames?: boolean }} [options]
 */
function readProbeJson(filePath, { ffprobePath = 'ffprobe', countFrames = false } = {}) {
  if (!existsSync(filePath)) {
    throw new ProbeError(`无法读取合成源：${filePath}（文件不存在）`);
  }

  const result = spawnSync(ffprobePath, [
    '-v', 'error',
    '-print_format', 'json',
    ...(countFrames ? ['-count_frames'] : []),
    '-show_streams',
    '-show_format',
    filePath,
  ], { encoding: 'utf8' });

  if (result.error !== undefined) {
    throw new ProbeError(`无法启动 ffprobe：${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim().split('\n').slice(-1)[0] ?? `退出码 ${result.status}`;
    throw new ProbeError(`ffprobe 无法解析合成源：${filePath}（${detail}）`);
  }

  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new ProbeError(`ffprobe 输出不是合法 JSON：${filePath}（${error.message}）`);
  }
}

/**
 * 用 ffprobe 读取源视频规格。
 *
 * `countFrames` 打开 `-count_frames`，额外返回 `frames`（数不出来时为 `null`）；
 * 不打开时不带这个字段，`--show_streams` 的成本与原来一样。
 *
 * @param {string} filePath
 * @param {{ ffprobePath?: string, countFrames?: boolean }} [options]
 */
export function probeVideo(filePath, options = {}) {
  const json = readProbeJson(filePath, options);
  const probe = parseProbeJson(json);
  if (!options.countFrames) return probe;

  const stream = (json.streams ?? []).find((entry) => entry.codec_type === 'video');
  const frames = Number(stream?.nb_read_frames);
  // 数不出来就明确给 null：调用方据此报「帧数无法核对」，而不是拿 0 当真值。
  return { ...probe, frames: Number.isInteger(frames) ? frames : null };
}

/**
 * 规格 + 容器创建时刻一次读全（建议偏移量用）。
 * 返回形状在 probeVideo 的基础上多一个 `creationTime`（不可解析时为 null）。
 *
 * @param {string} filePath
 * @param {{ ffprobePath?: string }} [options]
 */
export function probeVideoDetails(filePath, options = {}) {
  const json = readProbeJson(filePath, options);
  return { ...parseProbeJson(json), creationTime: parseCreationTime(json) };
}

/**
 * 只读容器的 `format.duration`（毫秒）：FFmpeg 进度与成片时长比对的分母。
 *
 * 缺失 / 无法解析时返回 null，由调用方回退到流时长。
 *
 * @param {string} filePath
 * @param {{ ffprobePath?: string }} [options]
 * @returns {number | null}
 */
export function probeFormatDurationMs(filePath, { ffprobePath = 'ffprobe' } = {}) {
  const result = spawnSync(ffprobePath, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-print_format', 'json',
    filePath,
  ], { encoding: 'utf8' });

  if (result.error !== undefined || result.status !== 0) return null;

  try {
    const value = Number(JSON.parse(result.stdout).format?.duration) * 1000;
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  } catch {
    return null;
  }
}

/** 帧率文本（`30/1`、`30000/1001`、`30`）→ 数值；`N/A`、`0/0` 视为不可用。 */
export function parseFrameRate(value) {
  if (typeof value !== 'string' || value.trim() === '' || value === 'N/A') return null;
  const [numerator, denominator = '1'] = value.split('/');
  const num = Number(numerator);
  const den = Number(denominator);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
  return num / den;
}

/** 数值化后印进错误文本：整数不带小数点。 */
function formatRate(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(3);
}

/**
 * 像素格式 / `bits_per_raw_sample` → 每通道色深（bit）。
 *
 * `bits_per_raw_sample` 由编码器直接写出，最可信；缺失时退回从 `pix_fmt` 的名字推断：
 * `yuv420p10le` / `p010le` / `gbrp16le` 这类带 `le` / `be` 后缀的名字里，后缀前的一两位
 * 数字就是位深；`yuv420p` / `nv12` / `rgb24` 这些不含位深的命名按 8 bit 处理。
 * 两者都拿不到时返回 null——未知不等于有问题，调用方不得据此拒绝。
 *
 * @param {unknown} pixFmt
 * @param {unknown} bitsPerRawSample
 * @returns {number | null}
 */
export function bitDepthOf(pixFmt, bitsPerRawSample) {
  const declared = Number(bitsPerRawSample);
  if (Number.isInteger(declared) && declared > 0) return declared;
  if (typeof pixFmt !== 'string' || pixFmt.trim() === '') return null;

  const suffixed = /(\d{1,2})(?:le|be)$/i.exec(pixFmt);
  if (suffixed !== null) {
    const depth = Number(suffixed[1]);
    if (Number.isInteger(depth) && depth > 0) return depth;
  }
  return 8;
}

/** 成片编码的色深（`render.mjs` 固定 `-pix_fmt yuv420p`）。 */
export const OUTPUT_BIT_DEPTH = 8;

/**
 * 不阻断出片、但必须说出来的规格事实。
 *
 * 目前只有帧率：源视频 29.97 / 59.94 这类非整数帧率会被重采样到工程的固定 fps，
 * 时长不变、总帧数按成片 fps 重算。这不影响能否出片，但「第 500 帧是哪一帧」
 * 与源视频不同，做逐帧核对时不能想当然。
 *
 * @param {{ frameRateText?: string|null, frameRate?: number|null }} actual
 * @param {number} targetFps 成片帧率（工程 `output.fps`，默认 30）
 * @returns {string[]}
 */
export function videoSpecWarnings(actual, targetFps = 30) {
  const rate = parseFrameRate(actual.frameRateText ?? '') ?? (Number.isFinite(actual.frameRate) ? actual.frameRate : null);
  if (rate === null || !Number.isFinite(targetFps)) return [];
  if (Math.abs(rate - targetFps) <= 0.01) return [];

  const exact = typeof actual.frameRateText === 'string' && actual.frameRateText.includes('/')
    && !actual.frameRateText.endsWith('/1')
    ? `（${actual.frameRateText}）`
    : '';
  return [
    `合成源帧率 ${formatRate(rate)}${exact} ≠ 成片 ${formatRate(targetFps)} fps：`
      + '出片时按帧率比均匀重采样，时长不变、总帧数按成片帧率重算，'
      + '逐帧核对时源帧号与成片帧号不再一一对应',
  ];
}

/**
 * 成片探针结果 → 问题列表（空数组表示通过）。
 *
 * 完成判定不只看「文件存在」：视频流、分辨率、帧率、时长逐项对上才算完工。
 * 时长以毫秒比较，偏差超过 `toleranceMs`（默认 1000）失败；缺时长字段同样失败。
 * 期望时长可以是两个来源之一：源视频容器时长 `expectedDurationMs`，或按帧数换算的
 * 预期输出时长 `intendedDurationMs`（`totalFrames / fps * 1000`）。FFmpeg 的输出会被
 * 截断到帧数对应的长度，源容器比视频流长时只认同一个来源会产生假失败，因此任一来源
 * 落在容差内即通过；容差本身不放宽。
 *
 * @param {{ streams?: object[], format?: object }} json `ffprobe -show_streams -show_format -of json`
 * @param {{ width: number, height: number, fps: number, expectedDurationMs: number,
 *           intendedDurationMs?: number|null, toleranceMs?: number }} expected
 * @returns {string[]}
 */
export function evaluateOutputVideo(json, {
  width,
  height,
  fps,
  expectedDurationMs,
  intendedDurationMs = null,
  toleranceMs = DURATION_TOLERANCE_MS,
}) {
  const streams = Array.isArray(json?.streams) ? json.streams : [];
  const stream = streams.find((entry) => entry.codec_type === 'video');
  if (stream === undefined) return ['成片里没有视频流'];

  const issues = [];
  const actualWidth = Number(stream.width);
  const actualHeight = Number(stream.height);
  if (actualWidth !== width || actualHeight !== height) {
    issues.push(`成片 ${stream.width}×${stream.height}，期望 ${width}×${height}`);
  }

  const rate = parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate);
  if (rate === null) {
    issues.push('成片没有可用的帧率');
  } else if (Math.abs(rate - fps) > 0.01) {
    issues.push(`成片帧率 ${formatRate(rate)}，期望 ${formatRate(fps)}`);
  }

  const durationSec = Number(stream.duration ?? json?.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    issues.push('成片没有可用的时长，无法确认完工');
  } else {
    const actualDurationMs = Math.round(durationSec * 1000);
    const expectations = [expectedDurationMs];
    if (Number.isFinite(intendedDurationMs) && intendedDurationMs > 0) {
      expectations.push(intendedDurationMs);
    }
    if (!expectations.some((expected) => Math.abs(actualDurationMs - expected) <= toleranceMs)) {
      const expectedText = expectations.length === 1
        ? `${expectedDurationMs}`
        : `${expectedDurationMs} 或 ${intendedDurationMs}`;
      issues.push(`成片时长 ${actualDurationMs} ms，期望 ${expectedText} ms（容差 ${toleranceMs} ms）`);
    }
  }

  return issues;
}

/**
 * 成片完成判定：文件存在且大小 > 0、ffprobe 能读取、视频流 / 分辨率 / 帧率 / 时长逐项核对。
 *
 * @param {{ filePath: string, width: number, height: number, fps: number,
 *           expectedDurationMs: number, intendedDurationMs?: number|null,
 *           toleranceMs?: number, ffprobePath?: string }} options
 * @returns {{ ok: boolean, issues: string[] }}
 */
export function verifyFinalVideo({
  filePath,
  width,
  height,
  fps,
  expectedDurationMs,
  intendedDurationMs = null,
  toleranceMs = DURATION_TOLERANCE_MS,
  ffprobePath = 'ffprobe',
}) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return { ok: false, issues: [`成片文件不可读或不存在：${filePath}`] };
  }
  if (!stat.isFile()) return { ok: false, issues: [`成片路径不是普通文件：${filePath}`] };
  if (stat.size <= 0) return { ok: false, issues: [`成片文件大小为 0：${filePath}`] };

  const result = spawnSync(ffprobePath, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_streams',
    '-show_format',
    filePath,
  ], { encoding: 'utf8' });

  if (result.error !== undefined) {
    return { ok: false, issues: [`无法启动 ffprobe：${result.error.message}`] };
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim().split('\n').slice(-1)[0] ?? `退出码 ${result.status}`;
    return { ok: false, issues: [`ffprobe 无法解析成片：${filePath}（${detail}）`] };
  }

  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch (error) {
    return { ok: false, issues: [`ffprobe 输出不是合法 JSON：${filePath}（${error.message}）`] };
  }

  const issues = evaluateOutputVideo(json, {
    width, height, fps, expectedDurationMs, intendedDurationMs, toleranceMs,
  });
  return { ok: issues.length === 0, issues };
}

/**
 * 色深事实：实际位深与「codec pix_fmt」描述；探测不出时返回 null。
 * 出片错误与预览提示共用这一份判定，差异只在「拦不拦」（ADR 0022）。
 *
 * @param {object} actual
 * @returns {{ bitDepth: number, formatNote: string } | null}
 */
function bitDepthFact(actual) {
  const bitDepth = Number.isInteger(actual.bitDepth)
    ? actual.bitDepth
    : bitDepthOf(actual.pixFmt, actual.bitsPerRawSample);
  if (bitDepth === null) return null;

  const format = [actual.codecName, actual.pixFmt].filter((part) => typeof part === 'string' && part !== '');
  return { bitDepth, formatNote: format.length === 0 ? '' : `（${format.join(' ')}）` };
}

/**
 * 出片口径的色深错误文本；8 bit 或色深未知时返回 null。
 *
 * @param {object} actual
 * @param {{ id: string }} preset
 * @returns {string | null}
 */
export function videoBitDepthIssue(actual, preset) {
  const fact = bitDepthFact(actual);
  if (fact === null || fact.bitDepth <= OUTPUT_BIT_DEPTH) return null;
  return `合成源色深 ${fact.bitDepth} bit${fact.formatNote}，`
    + `成片编码为 ${OUTPUT_BIT_DEPTH} bit yuv420p（画布预设 ${preset.id}）：`
    + `降到 ${OUTPUT_BIT_DEPTH} bit 会在天空、暗部这类渐变上留下色带，`
    + `请先转成 ${OUTPUT_BIT_DEPTH} bit 素材再出片`;
}

/**
 * 预览口径的色深提示：说清实际色深、像素格式与出片前的处理办法。
 * 预览写的是不经编码器的 PNG，色带不会在这里暴露，所以不阻断。
 *
 * @param {object} actual
 * @param {{ id: string }} [preset]
 * @returns {string | null}
 */
export function videoBitDepthWarning(actual, preset) {
  const fact = bitDepthFact(actual);
  if (fact === null || fact.bitDepth <= OUTPUT_BIT_DEPTH) return null;
  const presetNote = typeof preset?.id === 'string' ? `（画布预设 ${preset.id}）` : '';
  return `合成源色深 ${fact.bitDepth} bit${fact.formatNote}${presetNote}：`
    + `出片前需准备 ${OUTPUT_BIT_DEPTH} bit 副本，成片编码为 ${OUTPUT_BIT_DEPTH} bit yuv420p，`
    + `降到 ${OUTPUT_BIT_DEPTH} bit 会在天空、暗部这类渐变上留下色带`;
}

/**
 * 源视频规格 × 画布预设 → 不匹配项（空数组表示通过）。
 *
 * 旋转四分之一圈时按互换后的宽高比对；DAR 也按编码方向比较
 * （旋转 90° 的 1920×1080 素材，DAR 仍是编码画面的 16:9）。
 * 几何（宽高 / SAR / DAR / 旋转）在两种口径下都拒绝；色深只在 `export`
 * 口径进 issues，`preview` 口径由 `videoBitDepthWarning` 走提示通道。
 *
 * @param {{ width: number, height: number, sar: string, dar: string, rotation: number }} actual
 * @param {{ id: string, width: number, height: number }} preset
 * @param {'export'|'preview'} [mode] 默认 export，保持既有调用方语义
 * @returns {string[]}
 */
export function compareVideoSpec(actual, preset, mode = 'export') {
  const issues = [];
  const rotated = isQuarterTurn(actual.rotation);
  const effectiveWidth = rotated ? actual.height : actual.width;
  const effectiveHeight = rotated ? actual.width : actual.height;
  const rotationNote = actual.rotation === 0 ? '' : `（旋转 ${actual.rotation}°）`;
  const presetNote = `（画布预设 ${preset.id}）`;

  if (effectiveWidth !== preset.width || effectiveHeight !== preset.height) {
    issues.push(
      `合成源 ${actual.width}×${actual.height}${rotationNote}，`
        + `期望 ${preset.width}×${preset.height}${presetNote}`,
    );
  }

  // SAR 0:1 是 ffmpeg 的「未标注」，按方形像素处理；其余必须严格 1:1。
  const sar = parseRatio(actual.sar);
  if (sar !== null && Math.abs(sar - 1) > 0.001) {
    issues.push(`合成源 SAR ${actual.sar}，期望 1:1${presetNote}`);
  }

  if (mode === 'export') {
    const bitDepthIssue = videoBitDepthIssue(actual, preset);
    if (bitDepthIssue !== null) issues.push(bitDepthIssue);
  }

  // DAR 描述编码画面的显示比例；旋转 90° 时编码画面仍是横的。
  const expectedDar = rotated
    ? ratioLabel(preset.height, preset.width)
    : ratioLabel(preset.width, preset.height);
  const dar = parseRatio(actual.dar);
  if (dar !== null) {
    const expected = rotated ? preset.height / preset.width : preset.width / preset.height;
    if (Math.abs(dar - expected) > 0.01) {
      issues.push(`合成源 DAR ${actual.dar}，期望 ${expectedDar}${presetNote}`);
    }
  }

  return issues;
}
