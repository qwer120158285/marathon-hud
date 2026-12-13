#!/usr/bin/env node
/**
 * 8 bit 派生物转码入口（ticket #51 / ADR 0022）。
 *
 * 与 `cli/render.mjs` 分开：这里只把源视频转成近无损的 8 bit 副本、验证并落记录，
 * 不参与 HUD 合成，也不占用渲染单例。所有决策集中在纯函数 `preparePlan`：
 * 它只读注入的探测结果与文件大小，不碰文件系统、不启动进程，因此可独立测试。
 */
import { spawn } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXIT_CONFIG_ERROR,
  EXIT_DATA_MISSING,
  EXIT_FFMPEG_ERROR,
  EXIT_SUCCESS,
  UsageError,
} from './args.mjs';
import { outputFormatOf, startFfmpeg } from './ffmpeg.mjs';
import { probeVideo } from './ffprobe.mjs';
import {
  commitRenderedOutput,
  discardTempOutput,
  tempOutputPath,
} from './output-file.mjs';
import { createProgressEmitter, emitReport } from './progress.mjs';
import { loadProject, saveProject } from './project.mjs';
import { awaitStartSignal, startParentWatchdog } from './supervision.mjs';
import { derivedPath, formatPrepareCommand, PREPARE_ENCODE_ARGS } from './prepare-plan.mjs';

/**
 * ADR 0022 的代价基线：本机 i7-4870HQ（8 线程）上 libx264 crf 14 medium
 * 处理 67k 帧约 40–70 分钟、产物约 6–10 GB；对应的实测素材约 9.1 GB / 2248 s。
 * 估算只按这三个数字的比值缩放，不凭空造一个与基线无关的百分比。
 */
export const PREPARE_BASELINE = Object.freeze({
  frames: 67_000,
  durationSec: 2248.479567,
  sourceBytes: 9_100_000_000,
  timeMinutes: Object.freeze([40, 70]),
  diskGb: Object.freeze([6, 10]),
});

/**
 * 取消约定退出码：128 + 信号编号。
 *
 * 编码 / 验证 / 落记录的失败一律 3；取消单独可辨（SIGINT → 130、SIGTERM → 143），
 * 不必让调用方去猜 stderr 里的「取消」二字。编辑器仍以自己的取消请求判定 canceled。
 */
export const CANCEL_EXIT_CODE = Object.freeze({ SIGINT: 130, SIGTERM: 143 });

/** 转码失败：stage 指明是探测 / 编码 / 验证 / 落记录中的哪一格。 */
export class PrepareFailure extends Error {
  /**
   * @param {'probe'|'encode'|'verify'|'commit'} stage
   * @param {string} message
   * @param {{ exitCode?: number, warnings?: string[], signal?: string|null, cause?: unknown }} [details]
   */
  constructor(stage, message, { exitCode = EXIT_FFMPEG_ERROR, warnings = [], signal = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'PrepareFailure';
    this.stage = stage;
    this.exitCode = exitCode;
    this.warnings = [...warnings];
    this.signal = signal;
  }
}

/** 保留一位小数；估算值再小也不写成 0，避免「0 GB」被读成「不占空间」。 */
function oneDecimal(value) {
  return Math.max(0.1, Math.round(value * 10) / 10);
}

/**
 * 色彩字段 → 不支持转码的理由（HLG / PQ / BT.2020 一律拒绝）。
 *
 * BT.709 的 10 bit 高精度 SDR 不在这里：它不做 tone mapping 就能安全降到 8 bit。
 * ffprobe 的写法有 `smpte2084` / `smpte-2084` / `SMPTE2084` / `arib_std_b67` / `bt2020` 等变体，
 * 比较前统一小写并剥掉**全部**非字母数字字符——只把 `_` / 空格换成 `-` 会让 `smpte-2084`
 * 永远不等于 `smpte2084`，这正是靠字面量碰运气的反例。
 */
export function unsupportedHdrReason(sourceProbe) {
  const normalize = (value) => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const transfer = normalize(sourceProbe?.colorTransfer);
  const primaries = normalize(sourceProbe?.colorPrimaries);

  const parts = [];
  if (transfer === 'smpte2084' || transfer === 'pq') {
    parts.push(`传输特性 ${sourceProbe.colorTransfer}（PQ）`);
  } else if (transfer === 'aribstdb67' || transfer === 'hlg') {
    parts.push(`传输特性 ${sourceProbe.colorTransfer}（HLG）`);
  }
  if (primaries === 'bt2020' || primaries === 'bt2020nc' || primaries === 'bt2020c') {
    parts.push(`原色 ${sourceProbe.colorPrimaries}（BT.2020）`);
  }
  if (parts.length === 0) return null;

  return `暂不支持 HDR 素材：${parts.join('、')}。`
    + '本入口只处理 BT.709 SDR，不做 tone mapping；'
    + '强行转换会转出颜色发灰的副本，请先在外部完成色彩转换。';
}

/**
 * FFmpeg 转码参数：固定参数来自 `prepare-plan.mjs`，这里只加进度 / 容器 plumbing。
 *
 * 临时派生物名字不是以扩展名结尾，必须按目标派生物的扩展名显式给 `-f`；
 * `-progress pipe:1` 是 CLI 唯一认可的进度来源，不写伪造的百分比。
 */
export function buildPrepareArgs({ inputPath, outputPath, outputFormat = null }) {
  const format = outputFormat === null ? outputFormatOf(outputPath) : outputFormat;
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostats',
    '-progress', 'pipe:1',
    '-y',
    '-i', inputPath,
    ...PREPARE_ENCODE_ARGS,
    '-f', format,
    outputPath,
  ];
}

/**
 * 纯计划：从工程配置与注入的探测事实推导出「要不要转、转成什么、花多少」。
 *
 * @param {{ project: object, projectDir: string, sourceProbe: object,
 *           sourceSizeBytes: number, baseline?: typeof PREPARE_BASELINE }} options
 */
export function preparePlan({
  project,
  projectDir,
  sourceProbe,
  sourceSizeBytes,
  baseline = PREPARE_BASELINE,
  pid = process.pid,
}) {
  const configured = project?.sourceVideo?.path;
  if (typeof configured !== 'string' || configured.trim() === '') {
    throw new PrepareFailure('probe', 'sourceVideo.path 缺失：无法定位源视频', {
      exitCode: EXIT_CONFIG_ERROR,
    });
  }
  if (sourceProbe === null || typeof sourceProbe !== 'object') {
    throw new PrepareFailure('probe', '源视频探测结果缺失，无法决定是否需要转码', {
      exitCode: EXIT_DATA_MISSING,
    });
  }
  if (!Number.isFinite(sourceSizeBytes) || sourceSizeBytes <= 0) {
    throw new PrepareFailure('probe', `源视频文件大小不可用：${sourceSizeBytes}`, {
      exitCode: EXIT_DATA_MISSING,
    });
  }

  const sourcePath = path.resolve(projectDir, configured);
  const relativePath = derivedPath(configured);
  const derived = path.join(projectDir, relativePath);
  const shared = { sourcePath, derivedRelativePath: relativePath, derivedPath: derived, sourceProbe };

  const hdrReason = unsupportedHdrReason(sourceProbe);
  if (hdrReason !== null) {
    return { ...shared, action: 'reject', reason: hdrReason, estimate: null, args: [], command: null };
  }

  const bitDepth = sourceProbe.bitDepth;
  if (Number.isInteger(bitDepth) && bitDepth <= 8) {
    return {
      ...shared,
      action: 'skip',
      reason: `源视频已是 8 bit${sourceProbe.pixFmt ? `（${sourceProbe.pixFmt}）` : ''}，无需转码`,
      estimate: null,
      args: [],
      command: null,
    };
  }

  const durationSec = sourceProbe.durationSec;
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new PrepareFailure('probe', `源视频时长不可用：${durationSec}`, {
      exitCode: EXIT_DATA_MISSING,
    });
  }

  const durationScale = durationSec / baseline.durationSec;
  const sizeScale = sourceSizeBytes / baseline.sourceBytes;
  const diskScale = (durationScale + sizeScale) / 2;
  const fps = Number.isFinite(sourceProbe.frameRate) && sourceProbe.frameRate > 0
    ? sourceProbe.frameRate
    : baseline.frames / baseline.durationSec;
  const estimate = {
    baselineFrames: baseline.frames,
    frames: Math.round(durationSec * fps),
    durationSec,
    sourceBytes: sourceSizeBytes,
    durationScale,
    sizeScale,
    diskScale,
    timeMinutes: [oneDecimal(baseline.timeMinutes[0] * durationScale), oneDecimal(baseline.timeMinutes[1] * durationScale)],
    diskGb: [oneDecimal(baseline.diskGb[0] * diskScale), oneDecimal(baseline.diskGb[1] * diskScale)],
  };

  // FFmpeg 实际写同目录的临时派生物；可照抄命令仍指向最终派生物（给人看，不给人跑半成品）。
  const tempPath = tempOutputPath(derived, pid);
  const args = buildPrepareArgs({
    inputPath: sourcePath,
    outputPath: tempPath,
    outputFormat: outputFormatOf(derived),
  });
  return {
    ...shared,
    action: 'transcode',
    reason: null,
    estimate,
    encodeArgs: PREPARE_ENCODE_ARGS,
    args,
    tempPath,
    command: formatPrepareCommand(sourcePath, derived),
  };
}

/**
 * `--plan` 的输出：把纯计划的结论摊平成一屏 JSON。
 *
 * 规格要求「估算在计划阶段就存在」：`estimate` 同时给秒数与字节数，直接由
 * `preparePlan` 的分钟 / GB 换算，不另造一套估算。不做文件系统写入、不启动 FFmpeg。
 *
 * @param {ReturnType<typeof preparePlan>} plan
 */
export function preparePlanReport(plan) {
  const { estimate } = plan;
  return {
    action: plan.action,
    reason: plan.reason,
    source: plan.sourcePath,
    derivedPath: plan.derivedRelativePath,
    derivedAbsolutePath: plan.derivedPath,
    estimate: estimate === null
      ? null
      : {
        seconds: [Math.round(estimate.timeMinutes[0] * 60), Math.round(estimate.timeMinutes[1] * 60)],
        bytes: [Math.round(estimate.diskGb[0] * 1e9), Math.round(estimate.diskGb[1] * 1e9)],
        timeMinutes: estimate.timeMinutes,
        diskGb: estimate.diskGb,
      },
    command: plan.command,
  };
}

/**
 * 派生物验证：只信 ffprobe 实测，不看 FFmpeg 退出码。
 *
 * 三项硬条件：像素格式真是 `yuv420p`、时长与转码前源视频相差不超过 1 s、
 * 原有音轨数没有变少。`-c:a copy` 写进参数还不够，必须读回文件确认。
 */
export function verifyPreparedOutput({
  tempPath,
  expected,
  probe = probeVideo,
  toleranceSec = 1,
}) {
  let actual;
  try {
    actual = probe(tempPath);
  } catch (error) {
    throw new PrepareFailure('verify', `ffprobe 读不回临时派生物：${error.message}`, { cause: error });
  }

  const issues = [];
  if (actual.pixFmt !== 'yuv420p') {
    issues.push(`派生物像素格式 ${actual.pixFmt ?? '未知'}，期望 yuv420p`);
  }
  if (Number.isInteger(actual.bitDepth) && actual.bitDepth !== 8) {
    issues.push(`派生物色深 ${actual.bitDepth} bit，期望 8 bit`);
  }
  if (!Number.isFinite(actual.durationSec)
      || Math.abs(actual.durationSec - expected.durationSec) > toleranceSec) {
    issues.push(
      `派生物时长 ${actual.durationSec} s，期望 ${expected.durationSec} s（容差 ${toleranceSec} s）`,
    );
  }
  const expectedAudio = Number.isInteger(expected.audioStreamCount) ? expected.audioStreamCount : 0;
  const actualAudio = Number.isInteger(actual.audioStreamCount) ? actual.audioStreamCount : 0;
  if (actualAudio < expectedAudio) {
    issues.push(`派生物音轨 ${actualAudio} 条，源视频有 ${expectedAudio} 条（-c:a copy 未保住）`);
  }
  if (issues.length > 0) {
    throw new PrepareFailure('verify', `临时派生物验证未通过：\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
  }
  return actual;
}

/** 失败 / 取消后的清理：删且只删临时派生物；清理失败只是警告。 */
function cleanupTemp({ tempPath, outputPath, discardTempImpl, warnings }) {
  let cleanup;
  try {
    cleanup = discardTempImpl({ tempPath, outputPath });
  } catch (error) {
    cleanup = { removed: false, error };
  }
  if (cleanup.error !== null && cleanup.error !== undefined) {
    warnings.push(cleanupWarning(cleanup.error, tempPath));
  }
  return warnings;
}

function resolveSourcePath(project, projectDir) {
  const configured = project?.sourceVideo?.path;
  if (typeof configured !== 'string' || configured.trim() === '') {
    throw new PrepareFailure('probe', 'sourceVideo.path 缺失：无法定位源视频', {
      exitCode: EXIT_CONFIG_ERROR,
    });
  }
  return { configured, sourcePath: path.resolve(projectDir, configured) };
}

/** 成功报告：人读的终态；--progress 时同一段文字进 report 事件。 */
function formatPrepareReport(plan, verified) {
  const { estimate } = plan;
  return [
    '8 bit 派生物已就绪',
    `源视频      ${plan.sourcePath}`,
    `派生物      ${plan.derivedPath}`,
    `原片时长    ${plan.sourceProbe.durationSec.toFixed(3)} s`,
    `派生物时长  ${verified.durationSec.toFixed(3)} s`,
    `估时        ${estimate.timeMinutes[0]}–${estimate.timeMinutes[1]} 分钟（ADR 0022 基线 ${estimate.baselineFrames} 帧）`,
    `占用估算    ${estimate.diskGb[0]}–${estimate.diskGb[1]} GB`,
  ].join('\n');
}

/**
 * 执行转码：计划 → 临时文件 → FFmpeg → 验证 → 原子替换 → 落 `prepared` 记录。
 *
 * 所有外部作用都从参数注入：`probe` / `spawnImpl` / `saveProjectImpl` /
 * `discardTempImpl` / `signals`，因此测试能精确制造每一格的失败而不靠真实编码。
 */
export async function runPrepare({
  projectPath,
  project,
  projectDir,
  sourceProbe,
  sourceSizeBytes,
  baseline = PREPARE_BASELINE,
  probe = probeVideo,
  spawnImpl = spawn,
  ffmpegPath = 'ffmpeg',
  saveProjectImpl = saveProject,
  discardTempImpl = discardTempOutput,
  commitImpl = commitRenderedOutput,
  verifyImpl = verifyPreparedOutput,
  progress = createProgressEmitter(),
  pid = process.pid,
  now = () => new Date(),
  signals = process,
}) {
  progress.stage('preparing');

  const { sourcePath } = resolveSourcePath(project, projectDir);
  let measured = sourceProbe;
  if (measured === undefined || measured === null) {
    try {
      measured = probe(sourcePath);
    } catch (error) {
      throw new PrepareFailure('probe', `无法探测源视频：${error.message}`, {
        exitCode: EXIT_DATA_MISSING,
        cause: error,
      });
    }
  }

  let size = sourceSizeBytes;
  if (size === undefined || size === null) {
    try {
      size = statSync(sourcePath).size;
    } catch (error) {
      throw new PrepareFailure('probe', `无法读取源视频大小：${error.message}`, {
        exitCode: EXIT_DATA_MISSING,
        cause: error,
      });
    }
  }

  let plan;
  try {
    plan = preparePlan({
      project, projectDir, sourceProbe: measured, sourceSizeBytes: size, baseline, pid,
    });
  } catch (error) {
    if (error instanceof PrepareFailure) throw error;
    throw new PrepareFailure('probe', `制定转码计划失败：${error.message}`, {
      exitCode: EXIT_CONFIG_ERROR,
      cause: error,
    });
  }
  if (plan.action === 'reject') {
    throw new PrepareFailure('probe', plan.reason, { exitCode: EXIT_CONFIG_ERROR });
  }
  if (plan.action === 'skip') {
    const report = `无需转码：${plan.reason}\n源视频      ${plan.sourcePath}`;
    emitReport(progress, report);
    return { code: EXIT_SUCCESS, plan, report };
  }

  progress.stage('rendering');
  mkdirSync(path.dirname(plan.derivedPath), { recursive: true });
  const tempPath = plan.tempPath;

  let run = null;
  let cancelSignal = null;
  const onSignal = (signal) => {
    if (cancelSignal === null) cancelSignal = signal;
    run?.abort();
  };
  const onTerm = () => onSignal('SIGTERM');
  const onInt = () => onSignal('SIGINT');
  signals?.on?.('SIGTERM', onTerm);
  signals?.on?.('SIGINT', onInt);

  try {
    run = startFfmpeg({
      args: plan.args,
      ffmpegPath,
      spawnImpl,
      onProgress: ({ processedTimeMs }) => {
        const fps = measured.frameRate;
        if (!Number.isFinite(fps) || fps <= 0) return;
        const frame = Math.round((processedTimeMs / 1000) * fps);
        progress.frame(Math.min(frame, plan.estimate.frames), plan.estimate.frames);
      },
    });
    if (cancelSignal !== null) run.abort();
    await run.finish();
  } catch (error) {
    const warnings = cleanupTemp({ tempPath, outputPath: plan.derivedPath, discardTempImpl, warnings: [] });
    const canceled = cancelSignal !== null;
    const reason = canceled
      ? `转码被 ${cancelSignal} 取消：${error.message}`
      : `转码失败：${error.message}`;
    throw new PrepareFailure('encode', reason, {
      exitCode: canceled
        ? (CANCEL_EXIT_CODE[cancelSignal] ?? EXIT_FFMPEG_ERROR)
        : EXIT_FFMPEG_ERROR,
      signal: cancelSignal,
      warnings,
      cause: error,
    });
  } finally {
    signals?.removeListener?.('SIGTERM', onTerm);
    signals?.removeListener?.('SIGINT', onInt);
  }

  progress.stage('finalizing');
  let verified;
  try {
    verified = verifyImpl({ tempPath, expected: measured, probe });
  } catch (error) {
    const warnings = cleanupTemp({ tempPath, outputPath: plan.derivedPath, discardTempImpl, warnings: [] });
    if (error instanceof PrepareFailure) {
      error.warnings.push(...warnings);
      throw error;
    }
    throw new PrepareFailure('verify', error.message, { warnings, cause: error });
  }

  try {
    commitImpl({ tempPath, outputPath: plan.derivedPath });
  } catch (error) {
    const warnings = cleanupTemp({ tempPath, outputPath: plan.derivedPath, discardTempImpl, warnings: [] });
    throw new PrepareFailure('commit', `派生物原子替换失败：${error.message}`, {
      warnings,
      cause: error,
    });
  }

  const prepared = {
    path: plan.derivedRelativePath,
    sourceDurationSec: measured.durationSec,
    durationSec: verified.durationSec,
    bitDepth: 8,
    createdAt: now().toISOString(),
    params: plan.command,
  };
  const updated = {
    ...project,
    sourceVideo: { ...project.sourceVideo, prepared },
  };
  try {
    saveProjectImpl(projectPath, updated);
  } catch (error) {
    throw new PrepareFailure('commit', `派生物记录写入失败：${error.message}`, { cause: error });
  }

  const report = formatPrepareReport(plan, verified);
  emitReport(progress, report);
  return { code: EXIT_SUCCESS, plan, prepared, verified, report };
}

/**
 * 失败清理的公共尾注：把清理失败写成警告，绝不改变主结论。
 *
 * 单独导出是为了让 CLI 与注入测试共用同一份措辞，不靠调用方记得拼字符串。
 */
export function cleanupWarning(error, tempPath) {
  return `清理临时派生物失败（${error.message}）：${tempPath}`;
}

/**
 * `--plan` 的执行体：探测 + 纯计划，不建目录、不启动 FFmpeg、不写 project.json。
 *
 * 探测失败按数据源缺失（4）上报，计划本身的配置问题由 `preparePlan` 的 PrepareFailure 带出。
 */
export function runPlan({ project, projectDir, probe = probeVideo }) {
  const { sourcePath } = resolveSourcePath(project, projectDir);
  let sourceProbe;
  let sourceSizeBytes;
  try {
    sourceProbe = probe(sourcePath);
    sourceSizeBytes = statSync(sourcePath).size;
  } catch (error) {
    throw new PrepareFailure('probe', `无法探测源视频：${error.message}`, {
      exitCode: EXIT_DATA_MISSING,
      cause: error,
    });
  }
  return preparePlan({ project, projectDir, sourceProbe, sourceSizeBytes });
}

const USAGE = `用法：node cli/prepare.mjs --project <path/to/project.json> [options]

  --project <path>  必填，project.json 路径；源视频从工程的 sourceVideo.path 定位
  --progress        stdout 改发纯 NDJSON 事件（stage / progress / report），普通输出走 stderr。
                    阶段与渲染一致：preparing（探测与计划）/ rendering（FFmpeg 转码）/
                    finalizing（验证、原子替换、写 prepared 记录）。
                    数值进度只来自 FFmpeg 的 -progress，不发伪造的总百分比；失败不发 report。
  --supervised      编辑器服务专用（ADR-0008）：等 stdin 的启动信号后再开始，并监视父进程存活。
                    #52 的进程组取消由服务负责；这里只保留 CLI 自身的 SIGTERM / SIGINT 清理。
  --plan            只打印 JSON 计划（action / reason / 派生物路径 / 估计秒数与字节数 / 可照抄命令）
                    并退出 0，不转码、不写文件；与 --progress 互斥（计划不是 NDJSON 事件流）。
  -h, --help        显示本帮助

派生物落在 out/derived/<源文件名>.8bit.<扩展名>，先写同目录临时文件，ffprobe 验证通过后
原子替换；源视频与素材槽位永不改动。已是 8 bit 时直接说明无需转码；HLG / PQ / BT.2020
等 HDR 素材拒绝转换，不产出颜色发灰的副本。

退出码：0 成功（含无需转码与 --plan）；2 配置 / 计划失败；3 FFmpeg、验证或落记录失败；
130 / 143 分别表示被 SIGINT / SIGTERM 取消（128 + 信号）；4 数据源缺失。`;

/** 本入口的参数集与渲染入口刻意分开：只有 --project / --progress / --supervised / --plan。 */
function parsePrepareArgs(argv) {
  const args = { progress: false, supervised: false, plan: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--progress' || token === '--supervised' || token === '--plan') {
      args[token.slice(2)] = true;
    } else if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token === '--project') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError('--project 需要一个取值，例如 --project <path>');
      }
      args.project = value;
      i += 1;
    } else {
      throw new UsageError(`未知参数 "${token}"；可用参数见 --help`);
    }
  }
  return args;
}

/** 把失败环节、原因与清理警告分别写到 stderr；stdout 在失败时永远没有 report。 */
function reportFailure(error) {
  if (error instanceof PrepareFailure) {
    for (const line of error.message.split('\n')) {
      process.stderr.write(`错误：[${error.stage}] ${line}\n`);
    }
    for (const warning of error.warnings) process.stderr.write(`提示：${warning}\n`);
    return error.exitCode;
  }
  process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
  return EXIT_CONFIG_ERROR;
}

async function main(argv) {
  let args;
  try {
    args = parsePrepareArgs(argv);
  } catch (error) {
    return reportFailure(error);
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT_SUCCESS;
  }
  if (args.project === undefined) {
    process.stderr.write(`错误：--project 是必填参数\n\n${USAGE}\n`);
    return EXIT_CONFIG_ERROR;
  }

  let loaded;
  try {
    loaded = loadProject(args.project);
  } catch (error) {
    return reportFailure(error);
  }

  if (args.plan) {
    if (args.progress) {
      process.stderr.write('错误：--plan 与 --progress 互斥（计划是单份 JSON，不是 NDJSON 事件流）\n');
      return EXIT_CONFIG_ERROR;
    }
    try {
      const plan = runPlan({ project: loaded.project, projectDir: loaded.dir });
      process.stdout.write(`${JSON.stringify(preparePlanReport(plan), null, 2)}\n`);
      return EXIT_SUCCESS;
    } catch (error) {
      return reportFailure(error);
    }
  }

  const progress = createProgressEmitter({ enabled: args.progress === true });
  let watchdog = null;
  if (args.supervised) {
    const gate = await awaitStartSignal();
    if (!gate.ok) {
      process.stderr.write(
        `错误：未开始转码：${gate.reason}（--supervised 需要父进程先发启动信号）\n`,
      );
      return EXIT_CONFIG_ERROR;
    }
    watchdog = startParentWatchdog();
    if (!watchdog.armed) process.stderr.write(`提示：${watchdog.reason}\n`);
  }

  try {
    const result = await runPrepare({
      projectPath: loaded.path,
      project: loaded.project,
      projectDir: loaded.dir,
      progress,
    });
    return result.code;
  } catch (error) {
    return reportFailure(error);
  } finally {
    watchdog?.stop();
  }
}

const invokedDirectly = process.argv[1] !== undefined
  && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (invokedDirectly) {
  let exitCode;
  try {
    exitCode = await main(process.argv.slice(2));
  } catch (error) {
    exitCode = reportFailure(error);
  }
  process.exitCode = exitCode;
}
