/**
 * 导出前全量校验流水线（SPEC-v1 第 4 节、ADR 0003「导出流程」）。
 *
 * 顺序固定：配置 Schema → 联合校验（全部目标预设）→ 字体与资源 →
 * ffprobe 的 width/height/SAR/DAR/旋转元数据 → HUD 帧尺寸 → 启动 FFmpeg。
 * 每一步独立命名、可单独失败；错误文本带 `[环节]` 前缀，能直接定位到出问题的那一步。
 * 本文件只跑到「HUD 帧尺寸」，最后一步（启动 FFmpeg）由 #7 接在后面。
 */
import { statSync } from 'node:fs';
import path from 'node:path';

import {
  EXIT_CONFIG_ERROR,
  EXIT_DATA_MISSING,
  planPresets,
} from './args.mjs';
import { derivedPath, formatPrepareCommand } from './prepare-plan.mjs';
import {
  createCanvas,
  registerFonts,
  verifyFontResources,
} from './adapter.mjs';
import { validateProject } from './project.mjs';
import {
  ProbeError,
  compareVideoSpec,
  probeVideo,
  videoBitDepthIssue,
  videoBitDepthWarning,
  videoSpecWarnings,
} from './ffprobe.mjs';
import { jointValidate } from '../shared/layout.js';
import { projectPreset, resolvePreset } from '../shared/presets.js';

/** 导出前校验的固定顺序（SPEC-v1 第 4 节第 1–6 步）。 */
export const EXPORT_STAGE_ORDER = Object.freeze([
  'schema',
  'joint',
  'resources',
  'ffprobe',
  'hud-size',
  'ffmpeg-start',
]);

/** 环节标识 → 报告里的中文名。 */
export const STAGE_LABELS = Object.freeze({
  schema: '配置 Schema',
  joint: '联合校验',
  resources: '字体与资源',
  ffprobe: 'ffprobe 尺寸比对',
  'hud-size': 'HUD 帧尺寸',
  'ffmpeg-start': '启动 FFmpeg',
});

/**
 * `sourceVideo.probed.durationSec` 与 ffprobe 实测时长的容忍差（秒）。
 *
 * 超过这个差就提示「记录值过期」：素材替换是合法操作（工具不要求 probed 精确），
 * 但配置里留着 80 s 而实际只有 12 s 会让报告与预期脱节，需要一条不阻断的警告。
 */
export const PROBED_DURATION_TOLERANCE_SEC = 1;

/** 某一校验环节失败：`stageId` 定位环节，`exitCode` 供 CLI 直接使用。 */
export class StageError extends Error {
  /**
   * @param {string} stageId EXPORT_STAGE_ORDER 中的环节标识
   * @param {string[]} messages 该环节的全部错误文本（不含前缀）
   * @param {number} [exitCode]
   */
  constructor(stageId, messages, exitCode = EXIT_CONFIG_ERROR) {
    super(messages.map((message) => `[${stageId}] ${message}`).join('\n'));
    this.name = 'StageError';
    this.stageId = stageId;
    this.messages = messages;
    this.exitCode = exitCode;
  }
}

/**
 * 「HUD 帧尺寸 == 画布预设」的启动前检查。
 *
 * 用适配层**实际返回**的画布尺寸与预设比对：正常路径必然一致，但注入的画布工厂、
 * 后续 ticket 的复用画布等任何绕过预设的尺寸来源，都会在启动 FFmpeg 之前被拦下。
 * 每帧的像素负载（`buffer.byteLength === width × height × 4`）由 `runFrameLoop` 逐帧断言。
 *
 * @param {{ preset: object, createFrameCanvas?: Function }} options
 */
export function checkHudFrameSize({ preset, createFrameCanvas = createCanvas }) {
  const { canvas } = createFrameCanvas({ width: preset.width, height: preset.height });
  if (canvas.width !== preset.width || canvas.height !== preset.height) {
    throw new StageError('hud-size', [
      `HUD 帧尺寸 ${canvas.width}×${canvas.height}，`
        + `期望 ${preset.width}×${preset.height}（画布预设 ${preset.id}）`,
    ]);
  }
  return { width: canvas.width, height: canvas.height };
}

/**
 * `sourceVideo.probed.durationSec` 是否过期：与 ffprobe 实测时长相差超过 1 s 时报一条提示。
 *
 * 不阻断导出：素材替换是合法操作，实测时长才是出片依据（帧数 = round(实测时长 × fps)）。
 * 提示里给出可照抄的探测命令，让人能把记录值刷新回 project.json。
 *
 * @param {{ sourceVideo?: { probed?: { durationSec?: number } } }} project
 * @param {{ durationSec: number }} video
 * @param {string} videoPath 已解析的源视频绝对路径，写进刷新命令
 * @returns {string|null} 提示文本；记录值缺失或差值在容忍范围内时返回 null
 */
export function staleProbedDuration(project, video, videoPath) {
  const recorded = project?.sourceVideo?.probed?.durationSec;
  if (typeof recorded !== 'number' || !Number.isFinite(recorded) || recorded < 0) return null;

  const delta = Math.abs(recorded - video.durationSec);
  if (delta <= PROBED_DURATION_TOLERANCE_SEC) return null;

  const format = (value) => (Number.isInteger(value) ? String(value) : value.toFixed(3));
  return `sourceVideo.probed.durationSec 记录值 ${format(recorded)} s 与 ffprobe 实测 `
    + `${video.durationSec.toFixed(3)} s 相差 ${format(delta)} s`
    + `（超过 ${PROBED_DURATION_TOLERANCE_SEC} s）：记录值已过期，本次按实测时长出片。`
    + '刷新方式：重跑探测 '
    + `ffprobe -v error -print_format json -show_streams -show_format "${videoPath}" ，`
    + '把结果里的 durationSec 写回 project.json 的 sourceVideo.probed';
}

/**
 * 合成源 = 新鲜的派生物，否则源视频（ADR 0022 / 票 #50）。
 *
 * 新鲜需三件事同时成立：派生物文件存在、ffprobe 能读它、记录里的生成时源时长与
 * 当前源视频实测时长相差不超过 1 s。任一不满足都回落源视频并给一条不阻断提示；
 * 绝不自动重转。探测结果在这里一并取回，调用方不再对同一文件重复 ffprobe。
 *
 * @param {{ project: object, projectDir: string, sourcePath: string, probe?: Function }} options
 * @returns {{ videoPath: string, videoSource: 'prepared'|'source', video: object, warnings: string[] }}
 */
export function resolveCompositingSource({ project, projectDir, sourcePath, probe = probeVideo }) {
  const sourceVideoPath = path.resolve(projectDir, sourcePath);
  const prepared = project.sourceVideo?.prepared;

  const probeOrThrow = (filePath) => {
    try {
      return probe(filePath);
    } catch (error) {
      if (error instanceof ProbeError) {
        throw new StageError('ffprobe', [error.message], EXIT_DATA_MISSING);
      }
      throw error;
    }
  };

  const fallback = (video, warnings) => ({
    videoPath: sourceVideoPath, videoSource: 'source', video, warnings,
  });
  const noRecord = prepared === null || typeof prepared !== 'object'
    || typeof prepared.path !== 'string' || prepared.path.trim() === '';
  if (noRecord) return fallback(probeOrThrow(sourceVideoPath), []);

  const preparedPath = path.resolve(projectDir, prepared.path);
  let stat = null;
  try {
    stat = statSync(preparedPath);
  } catch {
    stat = null;
  }
  if (stat === null || !stat.isFile() || stat.size <= 0) {
    return fallback(probeOrThrow(sourceVideoPath), [
      `合成源派生物缺失：${prepared.path}（sourceVideo.prepared.path），`
        + '本次使用源视频；不会自动重转，需要时请显式准备 8 bit 副本。',
    ]);
  }

  let derivedVideo;
  try {
    derivedVideo = probe(preparedPath);
  } catch (error) {
    if (error instanceof ProbeError) {
      return fallback(probeOrThrow(sourceVideoPath), [
        `合成源派生物无法被 ffprobe 读取：${prepared.path}（${error.message}），`
          + '本次使用源视频；不会自动重转，需要时请显式准备 8 bit 副本。',
      ]);
    }
    throw error;
  }

  // 新鲜度基准必须来自「当前源视频」；派生物自身时长等于旧源时长，不能自证新鲜。
  const sourceProbe = probeOrThrow(sourceVideoPath);
  const recorded = prepared.sourceDurationSec;
  const measured = sourceProbe?.durationSec;
  const fresh = typeof recorded === 'number' && Number.isFinite(recorded) && recorded >= 0
    && typeof measured === 'number' && Number.isFinite(measured)
    && Math.abs(recorded - measured) <= PROBED_DURATION_TOLERANCE_SEC;
  if (!fresh) {
    const delta = typeof recorded === 'number' && Number.isFinite(measured)
      ? Math.abs(recorded - measured).toFixed(3)
      : '未知';
    return fallback(sourceProbe, [
      `合成源派生物记录值过期：sourceVideo.prepared.sourceDurationSec ${recorded} s`
        + ` 与源视频实测 ${measured} s 相差 ${delta} s`
        + `（超过 ${PROBED_DURATION_TOLERANCE_SEC} s），`
        + '本次使用源视频；不会自动重转，需要时请显式准备 8 bit 副本。',
    ]);
  }

  return { videoPath: preparedPath, videoSource: 'prepared', video: derivedVideo, warnings: [] };
}

/**
 * 色深错误附一条可照抄的转码命令，参数与派生物计划同源（ADR 0022）。
 *
 * 判定只认 `videoBitDepthIssue` 返回的那一条文本，不按中文错误文本做控制流：
 * 文案改动不该改变「附不附命令」。命令的 `-i` 永远是**源视频**（按 projectDir 解析），
 * 不是本次的合成源——合成源可能正是需要被替换的 10 bit 派生物，用它做输入会覆盖自己。
 */
function appendPrepareCommand(issues, { sourcePath, projectDir, bitDepthIssue }) {
  if (bitDepthIssue === null || bitDepthIssue === undefined) return issues;
  const sourceAbsolutePath = path.resolve(projectDir, sourcePath);
  const outputPath = path.join(projectDir, derivedPath(sourcePath));
  const command = formatPrepareCommand(sourceAbsolutePath, outputPath);
  return issues.map((issue) => (issue === bitDepthIssue
    ? `${issue}\n生成 8 bit 副本可直接执行：${command}`
    : issue));
}

/**
 * 跑完导出前的 5 个校验环节。
 *
 * 失败即抛出 `StageError`（含环节标识与退出码）；多目标预设未指定 `--preset`
 * 属于参数用法错误，保持 `UsageError` 原样上抛，由 CLI 统一转成退出码 2。
 *
 * @param {{
 *   project: object, schema: object, projectDir: string, presetId?: string,
 *   mode?: 'export'|'preview', createFrameCanvas?: Function, probe?: Function,
 * }} options `mode` 默认 export：两种口径共用几何比对，只有色深在 preview 下降级为提示。
 * @returns {Promise<{ preset: object, presets: object[], presetIds: string[],
 *                     videoPath: string, videoSource: 'prepared'|'source',
 *                     video: object, warnings: string[] }>}
 */
export async function runExportValidation({
  project,
  schema,
  projectDir,
  presetId,
  mode = 'export',
  createFrameCanvas = createCanvas,
  probe = probeVideo,
}) {
  // 1. 配置 Schema（含 version / gridVersion、组件 id 不重复等语义约束）。
  const schemaErrors = validateProject(project, schema);
  if (schemaErrors.length > 0) {
    throw new StageError('schema', schemaErrors);
  }

  // Schema 把 sourceVideo 标为可选，但出片离不开源视频：缺字段时在这里给出能照着改的路径，
  // 而不是让后面 `project.sourceVideo.path` 抛 TypeError（那会漏成退出码 1 和栈回溯）。
  const sourcePath = project.sourceVideo?.path;
  if (typeof sourcePath !== 'string' || sourcePath.trim() === '') {
    throw new StageError('schema', [
      'sourceVideo.path 缺失：请在 project.json 里指向源视频（相对路径，相对 project.json 所在目录）',
    ]);
  }

  // 2. 本次出片预设：工程唯一的画布预设（ADR 0019），--preset 只作一致性断言。
  const presetIds = planPresets({
    targetPresets: [projectPreset(project)],
    presetId,
    mode: 'render',
  });
  const preset = resolvePreset(presetIds[0]);

  // 3. 联合校验：同一份候选布局跑该工程的画布预设（重叠只提示，不在这里失败）。
  const presets = [preset];
  const joint = jointValidate({
    layout: project.layout,
    targetPresets: presetIds,
    presets,
  });
  if (!joint.ok) {
    throw new StageError('joint', joint.errors.map((error) => error.message));
  }

  // 4. 字体与资源：文件存在 + SHA-256 一致 + 注册完成。
  try {
    verifyFontResources();
    await registerFonts();
  } catch (error) {
    throw new StageError('resources', [error.message]);
  }

  // 5. 先定合成源，再探测（ticket #50）：探测、比对、提示、报告一律针对同一份文件。
  //    几何（width / height / SAR / DAR / 旋转元数据）两种口径都比对；色深只在 export
  //    口径进 issues，preview 口径在 5b 降级为提示（ADR 0022）。文件缺失或 ffprobe
  //    失败属于数据源缺失（退出码 4），规格不符属于校验失败（退出码 2）。
  const { videoPath, videoSource, video, warnings: sourceWarnings } = resolveCompositingSource({
    project, projectDir, sourcePath, probe,
  });
  // 色深问题由同一函数算出并显式传递；命令只附在这一条上，不靠 `/色深/` 匹配散文。
  const bitDepthIssue = mode === 'export' ? videoBitDepthIssue(video, preset) : null;
  const issues = appendPrepareCommand(
    compareVideoSpec(video, preset, mode),
    { sourcePath, projectDir, bitDepthIssue },
  );
  if (issues.length > 0) {
    throw new StageError('ffprobe', issues);
  }

  // 5b. 不阻断但有信息量的规格事实：合成源缺失/过期、色深（仅 preview）、帧率重采样、
  //     probed 记录值新鲜度。素材替换与帧率重采样都是合法操作，只提示不阻断。
  const warnings = [...sourceWarnings];
  if (mode === 'preview') {
    const bitDepthWarning = videoBitDepthWarning(video, preset);
    if (bitDepthWarning !== null) warnings.push(bitDepthWarning);
  }
  const targetFps = Number.isFinite(project.output?.fps) ? project.output.fps : 30;
  warnings.push(...videoSpecWarnings(video, targetFps));
  const staleDuration = staleProbedDuration(project, video, videoPath);
  if (staleDuration !== null) warnings.push(staleDuration);

  // 6. HUD 帧尺寸：必须在启动 FFmpeg（以及任何编码前工作）之前确认。
  checkHudFrameSize({ preset, createFrameCanvas });

  return { preset, presets, presetIds, videoPath, videoSource, video, warnings };
}
