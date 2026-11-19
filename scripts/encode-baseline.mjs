#!/usr/bin/env node
/**
 * C1 编码基线实验（ticket #26 / spec #19）。
 *
 * 流程：
 *   1. 用现有 HUD 渲染管线（TCX → motion → prepareStatic → drawFrame）出 60 秒 RGBA 帧，
 *      与合成用的动态背景经与 cli/ffmpeg.mjs 相同的 overlay 0:0 滤镜合成，
 *      编成 **一份 FFV1 无损参考**（out/ 下，*.mp4 与 out/ 均 gitignore）。
 *   2. 全部 13 组编码（H.264 20/22/23 × medium/slow、H.265 26/28/30 × medium/slow、
 *      控制组 H.264 CRF19/medium/yuv420p）都以这一份参考为唯一输入，锁死
 *      分辨率 / 帧率 / 帧数 / 时间戳 / 像素格式 / 色彩空间；不含 scale/crop/pad。
 *   3. 每组用 ffmpeg 的 ssim / psnr 滤镜对 FFV1 参考逐帧比较，取 All/average 汇总行
 *      的全视频算术平均；记录输出体积与编码耗时。
 *   4. 按 spec 写死的阈值判定画质（SSIM 降 ≤0.01、PSNR 降 ≤1.0 dB，基准为控制组），
 *      只在画质可比的 H.264/H.265 组合间比体积；无可比组合则不下 H.265 优势结论，
 *      补测单独标注、不改写首轮结果。
 *   5. 产出机器可读 results.json（每组跑完即落盘，便于中断后如实统计）与报告 markdown。
 *
 * 本脚本只产出实验数据，不改任何编码默认配置（默认值调整属于 C2 / ticket #27，
 * 且须经用户审查）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const EPS = 1e-9;

/** 锁死的实验规格：全部编码组必须逐项一致；默认即生产配置（1080×1920 竖屏）。 */
export const LOCKED_SPECS = Object.freeze({
  presetId: 'douyin-portrait',
  width: 1080,
  height: 1920,
  fps: 30,
  durationSec: 60,
  totalFrames: 1800,
  pixelFormat: 'yuv420p',
  colorPrimaries: 'bt709',
  colorTrc: 'bt709',
  colorSpace: 'bt709',
  colorRange: 'tv',
  referenceCodec: 'ffv1',
  // 合成背景（同源、同帧率、同时长）：只用于生成参考，不进入编码组之间的差异。
  background: 'testsrc2=s=1080x1920:r=30:d=60',
});

/** 控制组（当前生产配置）的组 id，也是画质判定的基准组。 */
export const CONTROL_GROUP_ID = 'h264-crf19-medium';

function makeGroup(codec, crf, preset, { kind = 'matrix', label = '' } = {}) {
  const lib = codec === 'h265' ? 'libx265' : 'libx264';
  return {
    id: `${codec}-crf${crf}-${preset}`,
    codec, crf, preset,
    lib,
    pixFmt: 'yuv420p',
    kind,
    label: label || `${codec.toUpperCase()} CRF ${crf} / ${preset}`,
  };
}

/**
 * 首轮固定 13 组。控制组放首位（中断时先拿到基准），其余 H.264/H.265 交错排列，
 * 使被中断的部分运行也能得到画质可比对，而不是只有单一编码家族的半截数据。
 */
export const MATRIX = Object.freeze([
  makeGroup('h264', 19, 'medium', { kind: 'control', label: '控制组（当前生产配置，画质基准）' }),
  makeGroup('h264', 20, 'medium'),
  makeGroup('h265', 26, 'medium'),
  makeGroup('h264', 22, 'medium'),
  makeGroup('h265', 28, 'medium'),
  makeGroup('h264', 23, 'medium'),
  makeGroup('h265', 30, 'medium'),
  makeGroup('h264', 20, 'slow'),
  makeGroup('h265', 26, 'slow'),
  makeGroup('h264', 22, 'slow'),
  makeGroup('h265', 28, 'slow'),
  makeGroup('h264', 23, 'slow'),
  makeGroup('h265', 30, 'slow'),
]);

/** 画质判定四项标准（spec 写死，实验期间不得调整）。 */
export const THRESHOLDS = Object.freeze({
  baselineGroupId: CONTROL_GROUP_ID,
  statistic: 'FFmpeg ssim/psnr 滤镜 All（PSNR 为 average）汇总行，全视频逐帧算术平均',
  ssimMaxDrop: 0.01,
  psnrMaxDropDb: 1.0,
  sizeDropPct: 30,
  encodeTimeFactor: 2,
});

/** 人工视觉抽查项（指标门槛的边界，不能因指标达标而豁免）。 */
export const VISUAL_CHECKLIST = Object.freeze([
  '小字号文字与数字',
  '路线细线',
  '半透明面板边缘',
  '快速运动时的 HUD 画面',
]);

// ---- 参数拼装（测试接缝）----------------------------------------------------

/**
 * 单个编码组的 FFmpeg 参数：唯一输入是 FFV1 参考，无任何视频滤镜 / 分辨率 / 帧率改写。
 * 组间唯一差别是 codec / crf / preset；像素格式与色彩元数据对所有组一致。
 */
export function buildEncodeArgs({ referencePath, outputPath, group, specs }) {
  if (!group || !group.lib || !Number.isInteger(group.crf)) {
    throw new TypeError('buildEncodeArgs 需要合法的 group（lib / crf / preset）');
  }
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-i', referencePath,
    '-map', '0:v:0',
    '-an',
    '-c:v', group.lib,
    '-preset', group.preset,
    '-crf', String(group.crf),
    '-pix_fmt', specs.pixelFormat,
    '-color_primaries', specs.colorPrimaries,
    '-color_trc', specs.colorTrc,
    '-colorspace', specs.colorSpace,
    '-color_range', specs.colorRange,
    '-movflags', '+faststart',
    outputPath,
  ];
}

/**
 * FFV1 无损参考的生成参数：背景（lavfi）+ HUD RGBA 管道，overlay 0:0 合成，
 * 与 cli/ffmpeg.mjs 的滤镜形状一致；shortest=1 + -t 保证帧数精确。
 */
export function buildReferenceArgs({ hudPath = 'pipe:0', background, outputPath, specs }) {
  const filter = [
    '[0:v]fps=${fps},setpts=PTS-STARTPTS[base]',
    '[1:v]setpts=PTS-STARTPTS,format=rgba[ov]',
    '[base][ov]overlay=0:0:format=auto:shortest=1[v]',
  ].join(';').replace('${fps}', String(specs.fps));

  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-f', 'lavfi',
    '-i', background,
    '-f', 'rawvideo',
    '-pixel_format', 'rgba',
    '-video_size', `${specs.width}x${specs.height}`,
    '-framerate', String(specs.fps),
    '-i', hudPath,
    '-filter_complex', filter,
    '-map', '[v]',
    '-t', String(specs.durationSec),
    '-c:v', specs.referenceCodec,
    '-level', '3',
    '-pix_fmt', specs.pixelFormat,
    '-color_primaries', specs.colorPrimaries,
    '-color_trc', specs.colorTrc,
    '-colorspace', specs.colorSpace,
    '-color_range', specs.colorRange,
    outputPath,
  ];
}

/** SSIM/PSNR 比对参数：settb 归一两路时间基，避免容器 timebase 不同导致的对齐警告。 */
export function buildMetricArgs({ candidatePath, referencePath, metric }) {
  if (metric !== 'ssim' && metric !== 'psnr') throw new TypeError(`未知指标 ${metric}`);
  return [
    '-hide_banner',
    '-y',
    '-i', candidatePath,
    '-i', referencePath,
    '-filter_complex',
    `[0:v]settb=AVTB[a];[1:v]settb=AVTB[b];[a][b]${metric}`,
    '-an',
    '-f', 'null',
    '-',
  ];
}

/** 从 ffmpeg stderr 的汇总行解析全视频平均值；找不到返回 null。 */
export function parseMetricSummary(stderr, metric) {
  const text = String(stderr ?? '');
  const pattern = metric === 'ssim'
    ? /SSIM[^\n]*All:([0-9]*\.?[0-9]+)/g
    : metric === 'psnr'
      ? /PSNR[^\n]*average:([0-9]*\.?[0-9]+)/g
      : null;
  if (pattern === null) return null;
  const matches = [...text.matchAll(pattern)];
  if (matches.length === 0) return null;
  return Number(matches.at(-1)[1]);
}

// ---- 阈值判定 / 补测规则（测试接缝）----------------------------------------

/** 相对画质基准组的下降是否仍在阈值内（下降为负 = 更高质量，不判失败）。 */
export function evaluateQuality(row, baselineRow) {
  const ssimDrop = baselineRow.ssim - row.ssim;
  const psnrDropDb = baselineRow.psnr - row.psnr;
  return {
    ssimDrop,
    psnrDropDb,
    pass: ssimDrop <= THRESHOLDS.ssimMaxDrop + EPS && psnrDropDb <= THRESHOLDS.psnrMaxDropDb + EPS,
  };
}

/** 找出画质既达标、彼此又在阈值带内的 H.264 / H.265 组合。 */
export function selectComparablePairs(rows) {
  const baseline = rows.find((r) => r.id === THRESHOLDS.baselineGroupId);
  if (baseline === undefined) return [];
  const qualified = (r) => Number.isFinite(r.ssim) && Number.isFinite(r.psnr) && evaluateQuality(r, baseline).pass;
  const h264 = rows.filter((r) => r.codec === 'h264' && qualified(r));
  const h265 = rows.filter((r) => r.codec === 'h265' && qualified(r));

  const pairs = [];
  for (const a of h264) {
    for (const b of h265) {
      const ssimDiff = Math.abs(a.ssim - b.ssim);
      const psnrDiff = Math.abs(a.psnr - b.psnr);
      if (ssimDiff <= THRESHOLDS.ssimMaxDrop + EPS && psnrDiff <= THRESHOLDS.psnrMaxDropDb + EPS) {
        pairs.push({ h264: a, h265: b, ssimDiff, psnrDiff });
      }
    }
  }
  return pairs;
}

/** H.265 采纳门槛：相近画质下体积降 ≥30%、编码耗时 ≤ H.264 两倍、无画质回退。 */
export function computeAdoptionGate(rows) {
  const pairs = selectComparablePairs(rows);
  if (pairs.length === 0) {
    return {
      comparable: false,
      h265Advantage: null,
      requiresSupplementary: true,
      reason: '首轮 13 组没有画质可比（SSIM/PSNR 差异在阈值内）的 H.264/H.265 组合，'
        + '按规则不得产出 H.265 优势结论；须依据实测补测 CRF 档位后再判断。',
      pairs: [],
    };
  }

  const evaluated = pairs.map((p) => {
    const sizeDropPct = (1 - p.h265.outputBytes / p.h264.outputBytes) * 100;
    const encodeTimeFactor = p.h265.encodeMs / p.h264.encodeMs;
    return {
      ...p,
      sizeDropPct,
      encodeTimeFactor,
      advantage: sizeDropPct >= THRESHOLDS.sizeDropPct - EPS
        && encodeTimeFactor <= THRESHOLDS.encodeTimeFactor + EPS,
    };
  });

  return {
    comparable: true,
    h265Advantage: evaluated.some((e) => e.advantage),
    requiresSupplementary: false,
    reason: evaluated.some((e) => e.advantage)
      ? '存在画质可比且满足体积/耗时门槛的 H.265 组合（供用户审查，不构成默认配置变更）。'
      : '画质可比组合均未同时满足体积降 ≥30% 与耗时 ≤2 倍，H.265 优势不成立。',
    pairs: evaluated,
  };
}

/**
 * 补测组：依据首轮实测，向画质偏低一侧的「更高质量」方向加档；单独标注，
 * 组 id 带 -supp 后缀，不改写、不覆盖首轮 13 组结果。
 */
export function buildSupplementaryGroups(rows) {
  const baseline = rows.find((x) => x.id === THRESHOLDS.baselineGroupId);
  if (baseline === undefined) return [];
  const qualified = rows.filter((r) => Number.isFinite(r.ssim) && evaluateQuality(r, baseline).pass);
  const h264Best = qualified.filter((r) => r.codec === 'h264').sort((a, b) => b.ssim - a.ssim)[0];
  const h265Best = qualified.filter((r) => r.codec === 'h265').sort((a, b) => b.ssim - a.ssim)[0];
  // 默认方向：H.265 画质偏低 →  probing H.265 更低 CRF（更高质量）与 H.264 更高 CRF。
  const h265LowerCrfs = h265Best && h264Best && h265Best.ssim < h264Best.ssim ? [22, 24] : [30, 32];
  const h264Crfs = h265Best && h264Best && h265Best.ssim < h264Best.ssim ? [21, 24] : [18, 20];
  return [
    ...h265LowerCrfs.map((crf) => ({ ...makeGroup('h265', crf, 'medium'), id: `h265-crf${crf}-medium-supp`, kind: 'supplementary', label: `补测 H.265 CRF ${crf} / medium` })),
    ...h264Crfs.map((crf) => ({ ...makeGroup('h264', crf, 'medium'), id: `h264-crf${crf}-medium-supp`, kind: 'supplementary', label: `补测 H.264 CRF ${crf} / medium` })),
  ];
}

// ---- 报告（测试接缝）--------------------------------------------------------

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  return `${(bytes / 1024).toFixed(1)}`;
}

function fmtMs(ms) {
  return Number.isFinite(ms) ? (ms / 1000).toFixed(2) : '—';
}

function fmtNum(value, digits = 4) {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function qualityCell(quality) {
  if (quality === undefined) return '—';
  return quality.pass ? '通过' : '不通过';
}

function tableRows(rows, baselineRow) {
  return rows.map((r) => {
    const q = baselineRow && Number.isFinite(r.ssim) ? evaluateQuality(r, baselineRow) : undefined;
    const cells = [
      r.id,
      r.lib ?? (r.codec === 'h265' ? 'libx265' : 'libx264'),
      String(r.crf),
      r.preset,
      fmtBytes(r.outputBytes),
      fmtMs(r.encodeMs),
      fmtNum(r.ssim),
      fmtNum(r.psnr, 2),
      q ? q.ssimDrop.toFixed(4) : '—',
      q ? q.psnrDropDb.toFixed(2) : '—',
      qualityCell(q),
    ];
    return `| ${cells.join(' | ')} |`;
  }).join('\n');
}

const TABLE_HEADER = [
  '| 组 | 编码 | CRF | preset | 体积(KB) | 编码耗时(s) | SSIM(对FFV1) | PSNR(对FFV1,dB) | ΔSSIM | ΔPSNR | 画质判定 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
].join('\n');

/** 生成 checked-in 报告文本。 */
export function buildReportMarkdown(data) {
  const {
    specs = LOCKED_SPECS,
    thresholds = THRESHOLDS,
    rows = [],
    supplementaryRows = [],
    baselineRow,
    gate = computeAdoptionGate(rows),
    visualCheckPerformed = false,
    generatedAt = new Date().toISOString(),
    specsOverridden = false,
    runStatus = 'unknown',
    runError = null,
  } = data;

  const firstRound = rows.filter((r) => r.kind !== 'supplementary');
  const psnrDb = Number(thresholds.psnrMaxDropDb).toFixed(1);

  const visualCheckNotes = data.visualCheckNotes ?? {};
  const checklist = VISUAL_CHECKLIST.map((item) => {
    const note = visualCheckNotes[item];
    if (typeof note === 'string' && note.trim() !== '') return `- [x] ${item}：${note}`;
    return visualCheckPerformed
      ? `- [x] ${item}：人工抽查已执行，结论见下方说明。`
      : `- [ ] ${item}：TODO（未执行人眼抽查）`;
  }).join('\n');
  const visualTodoRemains = VISUAL_CHECKLIST.some((item) => (
    typeof visualCheckNotes[item] !== 'string' && !visualCheckPerformed
  ));

  const supplementBlock = supplementaryRows.length > 0
    ? `${TABLE_HEADER}\n${tableRows(supplementaryRows, baselineRow)}\n\n`
      + '补测数据单独标注，不改写、不覆盖首轮 13 组结果；补测沿用同一份 FFV1 参考、同一统计口径与同一阈值。'
    : gate.comparable
      ? '首轮已存在画质可比组合，按 spec 补测规则无需追加 CRF 档位；本节无补测数据。'
      : 'TODO：尚未执行补测。首轮无画质可比组合时，必须按实测补测 CRF 档位后再下结论。';

  const gateText = gate.comparable
    ? gate.reason
    : gate.reason;

  const gatePairs = gate.pairs?.length
    ? gate.pairs.map((p) => (
      `- ${p.h264.id} ↔ ${p.h265.id}：体积降 ${p.sizeDropPct.toFixed(1)}%，`
      + `耗时比 ${p.encodeTimeFactor.toFixed(2)}×，${p.advantage ? '满足门槛' : '未同时满足门槛'}。`
    )).join('\n')
    : '（无可比组合，未做组间体积比较）';

  return `# 编码基线实验报告（ticket #26 / spec #19 C1）

生成时间：${generatedAt}
运行完成度：${firstRound.length}/13 组（状态：${runStatus}）${runError ? `；最后错误：${runError}` : ''}
${specsOverridden ? '> 注意：本次运行使用了非锁定的规格覆盖值（见下表），数据仅用于本地排查，不作为实验结论。\n' : ''}
${firstRound.length < 13 ? '> 注意：首轮 13 组尚未全部完成，上表只统计已落盘的真实结果，缺失组不补造数据。\n' : ''}

## 结论摘要

本报告只记录实验数据与采纳判断依据，**不宣布任何参数组合为推荐默认值**。
默认编码参数保持不变（H.264 / CRF 19 / medium / yuv420p）；如需调整，属于 C2 / ticket #27，
且须经用户审查后落地。

H.265 采纳结论：${gate.h265Advantage === true ? '存在满足门槛的可比组合（供审查）' : gate.h265Advantage === false ? '不成立（可比组合未同时达标）' : '不下结论（首轮无画质可比组合，须补测）'}。

## 参考与方法

- 参考视频：用现有 HUD 渲染管线出 60 秒帧，同一份 FFV1 无损合成参考（同源同帧同时间戳），
  全部 13 组（含控制组）都以它为唯一输入逐帧比较；**不拿候选视频直接与控制组编码文件比较**。
- 锁死规格：${specs.width}×${specs.height}，${specs.fps} fps，${specs.totalFrames} 帧（${specs.durationSec} 秒），
  像素格式 ${specs.pixelFormat}，色彩空间 ${specs.colorSpace}，color_range ${specs.colorRange}；
  无 scale / crop / pad，不改分辨率与帧率，不引入新依赖。
- 统计口径：${thresholds.statistic}。
- 阈值（实验前写死，不随结果调整）：画质基准组 = ${thresholds.baselineGroupId}；
  SSIM 最大下降 ${thresholds.ssimMaxDrop}；PSNR 最大下降 ${psnrDb} dB。
- 体积比较只在画质达标且 SSIM/PSNR 差异在阈值内的 H.264/H.265 组合间进行。

## 首轮 13 组结果

${TABLE_HEADER}
${tableRows(firstRound, baselineRow)}

> ΔSSIM / ΔPSNR = 基准组分数 − 本组分数（相对 FFV1 的绝对分数之差）；下降为负表示比基准更高质量。

## H.265 采纳门槛

- 门槛：相近画质下体积降低 ≥ ${thresholds.sizeDropPct}%、编码耗时 ≤ H.264 的 ${thresholds.encodeTimeFactor} 倍、
  且 SSIM/PSNR 无明显下降（相对基准 ≤ ${thresholds.ssimMaxDrop} / ≤ ${psnrDb} dB）。
- 判定：${gateText}
- 可比组合明细：
${gatePairs}

## 补测（单独标注，不改写首轮结果）

${supplementBlock}

## 风险与兼容性

- 本机 CPU 无 HEVC 硬件编码能力，H.265 只能软件编码，耗时风险高（上表耗时为实测）；
  采纳门槛中的「≤ 2 倍」必须在同一台机器上实测满足才算数。
- 编码格式 / 封装：H.264 与 H.265 均为 MP4 封装；H.265 的 HEVC 标签与硬件解码兼容性
  因平台而异（部分老设备 / 浏览器不支持 HEVC 硬解），需单独评估。
- 平台二次转码：抖音 / B 站是否对上传视频二次转码无法仅凭本地 FFmpeg 实验判断，
  此项标注为**待实际上传验证（pending real upload）**，不写入本地实验结论。

## 人工视觉抽查（指标门槛的边界）

SSIM ${thresholds.ssimMaxDrop} / PSNR ${psnrDb} dB 是本工程的验收门槛，
**不等同于「肉眼无损」**。以下画面必须人眼抽查，指标达标不能豁免观感检查：

${checklist}

${visualTodoRemains ? '视觉抽查部分完成；仍为 TODO 的项目未执行，本报告不声称已覆盖全部观感检查。' : '视觉抽查已执行：若指标达标但观感不理想，已在上表如实记录并计入采纳结论。'}
${Object.keys(visualCheckNotes).length > 0 ? `
抽查范围说明：以最激进的 H.265 组（h265-crf30-slow）与 FFV1 参考在 30 s / 45 s 的抽帧对比进行。
该抽查是静帧人工比对，不等同于完整视频连续观看。
` : ''}`;
}

// ---- 真实执行 --------------------------------------------------------------

function runFfmpeg(args, label) {
  const result = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw new Error(`${label} 无法启动 ffmpeg：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${label} ffmpeg 退出码 ${result.status}\n${(result.stderr ?? '').slice(-2000)}`);
  }
  return result;
}

function probeVideo(filePath) {
  const result = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=width,height,r_frame_rate,pix_fmt,nb_read_frames,color_space,color_range',
    '-show_entries', 'format=duration', '-of', 'json', filePath,
  ], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`ffprobe 失败：${filePath}\n${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  const stream = parsed.streams?.[0] ?? {};
  return {
    width: stream.width,
    height: stream.height,
    rFrameRate: stream.r_frame_rate,
    pixFmt: stream.pix_fmt,
    frameCount: Number(stream.nb_read_frames),
    colorSpace: stream.color_space,
    colorRange: stream.color_range,
    durationSec: Number(parsed.format?.duration),
  };
}

function assertLocked(probe, specs, label) {
  const problems = [];
  if (probe.width !== specs.width) problems.push(`width ${probe.width}≠${specs.width}`);
  if (probe.height !== specs.height) problems.push(`height ${probe.height}≠${specs.height}`);
  if (probe.pixFmt !== specs.pixelFormat) problems.push(`pix_fmt ${probe.pixFmt}≠${specs.pixelFormat}`);
  if (probe.frameCount !== specs.totalFrames) problems.push(`帧数 ${probe.frameCount}≠${specs.totalFrames}`);
  if (probe.rFrameRate !== `${specs.fps}/1`) problems.push(`帧率 ${probe.rFrameRate}≠${specs.fps}/1`);
  if (problems.length > 0) throw new Error(`${label} 锁死规格不一致：${problems.join('，')}`);
}

/** 用现有渲染管线生成 FFV1 无损参考；返回参考事实。 */
async function generateReference({ specs, outDir, log }) {
  const [
    { registerFonts, createCanvas },
    { prepareStatic },
    { resolvePreset },
    { runFrameLoop },
    { motionAtFrame },
    { loadDataSource },
    { startFfmpeg },
  ] = await Promise.all([
    import('../cli/adapter.mjs'),
    import('../shared/hud.js'),
    import('../shared/presets.js'),
    import('../cli/frame-loop.mjs'),
    import('../data/interpolate.mjs'),
    import('../cli/data.mjs'),
    import('../cli/ffmpeg.mjs'),
  ]);

  await registerFonts();
  const project = JSON.parse(readFileSync(path.join(REPO_ROOT, 'project.json'), 'utf8'));
  const data = loadDataSource(project, REPO_ROOT);
  const preset = resolvePreset(specs.presetId);
  if (preset.width !== specs.width || preset.height !== specs.height) {
    throw new Error(`预设画幅 ${preset.width}×${preset.height} 与锁死规格 ${specs.width}×${specs.height} 不一致`);
  }
  const alignmentOffsetMs = project.alignmentOffsetMs ?? 0;

  const staticCanvas = createCanvas({ width: preset.width, height: preset.height });
  const firstFrame = motionAtFrame(data.motion, 0, { fps: specs.fps, alignmentOffsetMs });
  const staticLayer = prepareStatic(staticCanvas.ctx, {
    preset,
    components: project.layout.components,
    metrics: { ...firstFrame.metrics, availability: data.motion.availability },
    activity: data.activity,
    weatherSnapshot: project.weatherSnapshot,
    timezone: project.timezone,
  });

  const background = specs.background.replace('=1080x1920', `=${specs.width}x${specs.height}`)
    .replace(':r=30', `:r=${specs.fps}`).replace(':d=60', `:d=${specs.durationSec}`);
  const referencePath = path.join(outDir, 'reference.ffv1.mkv');
  const args = buildReferenceArgs({ hudPath: 'pipe:0', background, outputPath: referencePath, specs });
  log(`生成 FFV1 参考：${specs.totalFrames} 帧 @ ${specs.width}×${specs.height}/${specs.fps}fps`);

  const ffmpeg = startFfmpeg({ args });
  try {
    await runFrameLoop({
      motion: data.motion,
      preset,
      fps: specs.fps,
      alignmentOffsetMs,
      totalFrames: specs.totalFrames,
      static: staticLayer,
      sink: ffmpeg.sink,
    });
    await ffmpeg.finish();
  } catch (error) {
    ffmpeg.abort();
    throw error;
  }

  const probe = probeVideo(referencePath);
  assertLocked(probe, specs, 'FFV1 参考');
  return { path: referencePath, bytes: statSync(referencePath).size, probe };
}

/** 跑一组编码 + 两项指标，返回可落盘的一行。 */
async function runOneGroup({ group, referencePath, outDir, specs, log }) {
  const outputPath = path.join(outDir, `${group.id}.mp4`);
  log(`编码 ${group.id}（${group.lib} CRF ${group.crf} / ${group.preset}）`);
  const started = Date.now();
  runFfmpeg(buildEncodeArgs({ referencePath, outputPath, group, specs }), group.id);
  const encodeMs = Date.now() - started;

  const probe = probeVideo(outputPath);
  assertLocked(probe, specs, group.id);

  log(`  计算 ${group.id} 的 SSIM / PSNR`);
  const ssimResult = runFfmpeg(buildMetricArgs({ candidatePath: outputPath, referencePath, metric: 'ssim' }), `${group.id} ssim`);
  const psnrResult = runFfmpeg(buildMetricArgs({ candidatePath: outputPath, referencePath, metric: 'psnr' }), `${group.id} psnr`);
  const ssim = parseMetricSummary(ssimResult.stderr, 'ssim');
  const psnr = parseMetricSummary(psnrResult.stderr, 'psnr');
  if (ssim === null || psnr === null) {
    throw new Error(`${group.id} 无法解析 SSIM/PSNR 汇总行：ssim=${ssim}, psnr=${psnr}`);
  }

  return {
    id: group.id,
    codec: group.codec,
    crf: group.crf,
    preset: group.preset,
    lib: group.lib,
    pixFmt: specs.pixelFormat,
    kind: group.kind,
    label: group.label,
    outputBytes: statSync(outputPath).size,
    encodeMs,
    ssim,
    psnr,
    frameCount: probe.frameCount,
    probe,
  };
}

function writeResults(results, resultsPath) {
  mkdirSync(path.dirname(resultsPath), { recursive: true });
  writeFileSync(resultsPath, `${JSON.stringify(results, null, 2)}\n`);
}

function parseArgs(argv) {
  const options = {
    outDir: path.join(REPO_ROOT, 'out/encoding-baseline'),
    results: null,
    report: path.join(REPO_ROOT, 'docs/encoding-baseline-report.md'),
    seconds: null,
    fps: null,
    preset: null,
    only: null,
    skipReference: false,
    supplementary: false,
    noMetrics: false,
    resume: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--out-dir': options.outDir = next(); break;
      case '--results': options.results = next(); break;
      case '--report': options.report = next(); break;
      case '--seconds': options.seconds = Number(next()); break;
      case '--fps': options.fps = Number(next()); break;
      case '--preset': options.preset = next(); break;
      case '--only': options.only = next().split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--skip-reference': options.skipReference = true; break;
      case '--supplementary': options.supplementary = true; break;
      case '--no-metrics': options.noMetrics = true; break;
      case '--resume': options.resume = true; break;
      case '-h':
      case '--help': options.help = true; break;
      default: throw new Error(`未知参数 ${arg}`);
    }
  }
  options.results = options.results ?? path.join(options.outDir, 'results.json');
  return options;
}

function printHelp() {
  process.stdout.write(`用法：node scripts/encode-baseline.mjs [options]

  --out-dir <path>    输出目录（默认 out/encoding-baseline）
  --results <path>    机器可读结果 JSON（默认 <out-dir>/results.json，每组跑完即落盘）
  --report <path>     报告 markdown（默认 docs/encoding-baseline-report.md）
  --seconds <n>      覆盖时长（仅本地排查；默认锁死 60）
  --fps <n>          覆盖帧率（仅本地排查；默认锁死 30）
  --preset <id>      覆盖画布预设（仅本地排查；默认锁死 douyin-portrait）
  --only <id,...>    只跑指定组 id（用于补测/重试）
  --skip-reference   复用已有 reference.ffv1.mkv
  --supplementary    依据首轮结果追加补测组（单独标注，不改写首轮）
  --no-metrics       跳过 SSIM/PSNR（仅做编码冒烟测试）
  --resume           从已有 results.json 恢复，跳过已落盘的组
  -h, --help         本帮助
`);
}

export async function runBaseline(options = {}) {
  const opts = options.argv ? parseArgs(options.argv) : { ...options };
  const log = opts.log ?? ((message) => process.stdout.write(`${message}\n`));
  const specs = { ...LOCKED_SPECS };
  let specsOverridden = false;
  if (opts.seconds !== null && opts.seconds !== undefined) {
    specs.durationSec = opts.seconds;
    specs.totalFrames = Math.round(opts.seconds * (opts.fps ?? LOCKED_SPECS.fps));
    specsOverridden = true;
  }
  if (opts.fps !== null && opts.fps !== undefined) {
    specs.fps = opts.fps;
    specs.totalFrames = Math.round(specs.durationSec * opts.fps);
    specsOverridden = true;
  }
  if (opts.preset !== null && opts.preset !== undefined) {
    specs.presetId = opts.preset;
    specsOverridden = true;
  }

  mkdirSync(opts.outDir, { recursive: true });
  const referencePath = path.join(opts.outDir, 'reference.ffv1.mkv');
  const resultsPath = opts.results ?? path.join(opts.outDir, 'results.json');

  let reference;
  if (opts.skipReference) {
    reference = { path: referencePath, bytes: statSync(referencePath).size, probe: probeVideo(referencePath) };
    assertLocked(reference.probe, specs, '复用的 FFV1 参考');
  } else {
    reference = await generateReference({ specs, outDir: opts.outDir, log });
  }

  let prior = null;
  if (opts.resume) {
    try {
      prior = JSON.parse(readFileSync(resultsPath, 'utf8'));
    } catch {
      prior = null;
    }
  }

  const results = {
    status: 'running',
    specs,
    specsOverridden,
    thresholds: THRESHOLDS,
    reference: { path: reference.path, bytes: reference.bytes, probe: reference.probe },
    rows: prior?.rows ?? [],
    supplementaryRows: prior?.supplementaryRows ?? [],
    generatedAt: prior?.generatedAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  delete results.error;
  writeResults(results, resultsPath);

  const done = new Set([...results.rows, ...results.supplementaryRows].map((r) => r.id));
  const groups = (opts.only ? MATRIX.filter((g) => opts.only.includes(g.id)) : [...MATRIX])
    .filter((g) => !done.has(g.id));
  if (groups.length === 0) log('所有指定组已在结果文件中，跳过。');

  for (const group of groups) {
    try {
      let row;
      if (opts.noMetrics) {
        const outputPath = path.join(opts.outDir, `${group.id}.mp4`);
        const started = Date.now();
        runFfmpeg(buildEncodeArgs({ referencePath: reference.path, outputPath, group, specs }), group.id);
        row = {
          id: group.id, codec: group.codec, crf: group.crf, preset: group.preset, lib: group.lib,
          pixFmt: specs.pixelFormat, kind: group.kind, label: group.label,
          outputBytes: statSync(outputPath).size, encodeMs: Date.now() - started,
          ssim: null, psnr: null, frameCount: null, metricsSkipped: true,
        };
      } else {
        row = await runOneGroup({ group, referencePath: reference.path, outDir: opts.outDir, specs, log });
      }
      const target = group.kind === 'supplementary' ? results.supplementaryRows : results.rows;
      const existing = target.findIndex((r) => r.id === row.id);
      if (existing >= 0) target[existing] = row; else target.push(row);
      results.updatedAt = new Date().toISOString();
      writeResults(results, resultsPath);
      log(`  完成 ${group.id}：${fmtBytes(row.outputBytes)} KB，${fmtMs(row.encodeMs)} s，SSIM ${fmtNum(row.ssim)}，PSNR ${fmtNum(row.psnr, 2)} dB`);
    } catch (error) {
      results.status = 'failed';
      results.error = `${group.id}: ${error.message}`;
      results.updatedAt = new Date().toISOString();
      writeResults(results, resultsPath);
      throw error;
    }
  }

  // 补测依据首轮实测结果推导，单独标注、不改写首轮 13 组数据。
  if (opts.supplementary) {
    const supplementGroups = buildSupplementaryGroups(results.rows).filter((g) => !done.has(g.id));
    for (const group of supplementGroups) {
      try {
        const row = opts.noMetrics
          ? { ...group, outputBytes: null, encodeMs: null, ssim: null, psnr: null, metricsSkipped: true }
          : await runOneGroup({ group, referencePath: reference.path, outDir: opts.outDir, specs, log });
        const existing = results.supplementaryRows.findIndex((r) => r.id === row.id);
        if (existing >= 0) results.supplementaryRows[existing] = row; else results.supplementaryRows.push(row);
        results.updatedAt = new Date().toISOString();
        writeResults(results, resultsPath);
        log(`  补测完成 ${group.id}`);
      } catch (error) {
        results.status = 'failed';
        results.error = `${group.id}（补测）: ${error.message}`;
        writeResults(results, resultsPath);
        throw error;
      }
    }
  }

  const allRows = [...results.rows, ...results.supplementaryRows];
  const baselineRow = results.rows.find((r) => r.id === THRESHOLDS.baselineGroupId);
  const gate = computeAdoptionGate(results.rows);
  results.status = 'complete';
  results.gate = gate;
  results.updatedAt = new Date().toISOString();
  writeResults(results, resultsPath);

  const report = buildReportMarkdown({
    specs,
    thresholds: THRESHOLDS,
    rows: results.rows,
    supplementaryRows: results.supplementaryRows,
    baselineRow,
    gate,
    visualCheckPerformed: false,
    specsOverridden,
    generatedAt: results.generatedAt,
    runStatus: results.status,
    runError: results.error ?? null,
  });
  mkdirSync(path.dirname(opts.report), { recursive: true });
  writeFileSync(opts.report, report);
  log(`报告已写入 ${path.relative(REPO_ROOT, opts.report)}`);
  log(`结果已写入 ${path.relative(REPO_ROOT, resultsPath)}（共 ${allRows.length} 行）`);
  return results;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      printHelp();
    } else {
      await runBaseline({ ...options });
    }
  } catch (error) {
    process.stderr.write(`错误：${error.stack ?? error}\n`);
    process.exitCode = 1;
  }
}
