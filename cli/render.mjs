#!/usr/bin/env node
/**
 * CLI 入口：加载 project.json、导出前全量校验、逐帧出 RGBA、交 FFmpeg 合成。
 * 参数与退出码定义见 docs/SPEC-v1.md 第 4 节。
 */
import path from 'node:path';

import {
  parseArgs,
  planPresets,
  UsageError,
  EXIT_SUCCESS,
  EXIT_CONFIG_ERROR,
  EXIT_FFMPEG_ERROR,
  EXIT_DATA_MISSING,
} from './args.mjs';
import { loadProject, loadSchema, validateProject } from './project.mjs';
import {
  DataSourceError,
  formatDataSourceReport,
  formatFrameReport,
  loadDataSource,
} from './data.mjs';
import { createCanvas } from './adapter.mjs';
import { createCountingSink, runFrameLoop } from './frame-loop.mjs';
import { createProgressEmitter, emitReport } from './progress.mjs';
import { createProgressReporter, openProgressChannel, ProgressFileError } from './progress-file.mjs';
import { probeFormatDurationMs } from './ffprobe.mjs';
import { buildFfmpegArgs, outputFormatOf, startFfmpeg, FfmpegError } from './ffmpeg.mjs';
import {
  DEFAULT_PREVIEW_FRAMES,
  renderPreviewFrames,
  resolvePreviewDir,
  selectPreviewFrames,
  writePreviewManifest,
} from './preview.mjs';
import {
  commitRenderedOutput,
  discardTempOutput,
  OutputCheckError,
  tempOutputPath,
  verifyRenderedOutput,
} from './output-file.mjs';
import { StageError, runExportValidation } from './validate-pipeline.mjs';
import { awaitStartSignal, startParentWatchdog } from './supervision.mjs';
import { createHudRenderer } from '../core/hud-core.mjs';
import { formatFadeSummary } from '../shared/fade.js';
import { motionAtFrame } from '../data/interpolate.mjs';
import { projectPreset, resolvePreset } from '../shared/presets.js';
import { jointValidate } from '../shared/layout.js';
import { formatNumber } from '../shared/format.js';

const USAGE = `用法：node cli/render.mjs --project <path/to/project.json> [options]

  --project <path>   必填，project.json 路径
  --preset <id>      本次出片预设，必须在 targetPresets 内；出片时存在多个目标预设必须指定。
                     --validate-only 总是校验全部目标预设，不受本参数影响
  --at-frame <n>     打印第 n 帧（0 起）对应的运动时刻与运动指标，用于核对数据源
  --validate-only    只做 Schema 与联合预设校验并打印报告（含数据源解析结果），
                     不加载媒体、不启动 ffprobe、不启动 FFmpeg；总是覆盖全部目标预设
  --dry-run          执行到导出前全量校验为止（含 ffprobe 尺寸比对），再跑完整帧循环、
                     把每帧 RGBA 写进计数 sink；不启动 FFmpeg
  --out <path>       覆盖 output.path（相对当前目录；未指定时用 project.json 里的相对路径）
  --preview          抽帧预览（#42）：只对指定帧调用同一共享核心与同一 FFmpeg 合成规则，
                     输出合成后的 PNG；不写正式成片、不产生临时成片、不触发原子替换。
                     与 --out / --dry-run / --validate-only / --at-frame 互斥。
  --preview-frames <n>  本次抽帧数量，默认 ${DEFAULT_PREVIEW_FRAMES}（正整数，只作本次请求参数，不写入配置）。
                     首帧与尾帧必选，中间按视频时间均匀分布；总帧数不足时不重复。
  --preview-dir <path>  预览产物目录，相对 project.json 所在目录解析；
                     默认 out/preview/<UTC 时间戳>/。产物为 frame-<6 位补零>.png 与 manifest.json。
                     预览发 --progress 时发 stage / warning / preview-frame / report：预览图数量与视频帧号
                     是两回事，逐张完成用独立的 preview-frame 事件，不发逐帧 progress；规格提示
                     用独立的 warning 事件，不带帧号与百分比。
  --progress         stdout 改发纯 NDJSON 进度事件（每行一个 JSON，普通日志仍走 stderr）：
                     {"version":1,"type":"stage","stage":"preparing"|"rendering"|"finalizing","at":<ms>}
                     {"version":1,"type":"progress","frame":<0 起>,"totalFrames":<n>}
                     {"version":1,"type":"preview-frame","index":<1 起>,"total":<n>,"frameIndex":<视频帧号>,"timeSec":<秒>}（仅 --preview）
                     {"version":1,"type":"warning","text":"<规格提示原文>"}（仅 --preview）
                     {"version":1,"type":"report","text":"<最终文本报告原文>"}
                     阶段边界：preparing 含 Schema / 联合校验 / 合成源探测 / 字体与静态层；
                     rendering 是帧循环；finalizing 含合成器退出、输出检查、原子替换与报告落定
                     （report 事件一定晚于成片替换）。
                     --dry-run 三个阶段的 stage / progress / report 照发；--validate-only 与
                     --at-frame 没有渲染阶段，只发 preparing + report。失败时不发 report 事件，
                     错误全文只走 stderr，退出码不变。
  --progress-file <path>  额外写一条文件快照型进度通道（spec #19）：NDJSON 每行一个完整快照，
                     含 hud / ffmpeg 两段进度与加权后的 overallPct，供外部工具轮询；
                     与 --progress 可同时使用（编辑器用的是 stdout 事件流）。路径不可写时退出码 2。
  --supervised       编辑器服务专用（ADR-0008）：先等 stdin 的一行启动信号再开始渲染
                     （服务写完监管记录才发这一行；stdin 提前关闭则什么都不做），并在启动后
                     监视父进程存活，父进程消失时 SIGKILL 自己所在的整个进程组。
  -h, --help         显示本帮助

导出前校验顺序：配置 Schema → 联合校验（全部目标预设）→ 字体与资源 →
ffprobe 的 width/height/SAR/DAR/旋转元数据 → HUD 帧尺寸 → 启动 FFmpeg。

成片落定：正式渲染先写同目录的 .<basename>.partial-<pid>，FFmpeg 正常退出、输出检查
与报告生成全部通过后才 rename 成 --out / output.path 指定的成片。失败或中断只删本次
临时文件，上一次成功的成片始终完好。

退出码：0 成功；2 配置或校验失败；3 FFmpeg 失败（含输出检查不过、被信号中断）；4 数据源缺失。`;

/**
 * 比例字段 → 报告文本。
 *
 * ffmpeg 用 `0:1` 表示「未标注」（见 cli/ffprobe.mjs 的 parseRatio），直接印出来会被读成
 * 「零比一」。未标注时写清楚实际按什么处理，避免看报告的人以为校验被跳过。
 *
 * @param {string} value ffprobe 的 sar / dar
 * @param {string} fallback 未标注时的处理口径，例如「按 1:1」
 */
function formatRatio(value, fallback) {
  return value === '0:1' || value === 'N/A' ? `未标注（${fallback}）` : value;
}

/** 合成源规格一行：宽高、SAR、DAR、旋转、时长；报告与 `--dry-run` 共用。 */
function formatVideoSpec(video) {
  return `视频规格      ${video.width}×${video.height}，`
    + `SAR ${formatRatio(video.sar, '按 1:1 处理')}，`
    + `DAR ${formatRatio(video.dar, '按画面宽高处理')}，`
    + `旋转 ${video.rotation}°，时长 ${video.durationSec.toFixed(3)} s`;
}

/** 单个画布预设一段报告：画布尺寸、安全边距、格边长、网格规模、可放置格位范围。 */
function formatPresetReport(preset) {
  const { placeable, grid } = preset;
  const placeableCols = placeable.colEnd - placeable.colStart + 1;
  const placeableRows = placeable.rowEnd - placeable.rowStart + 1;
  const title = preset.displayName === undefined
    ? `画布预设 ${preset.id}`
    : `画布预设 ${preset.id}（${preset.displayName}）`;

  return [
    title,
    `  画布尺寸      ${formatNumber(preset.width)} × ${formatNumber(preset.height)}`,
    `  安全边距      左右 ${formatNumber(preset.safeInset.left)} px，`
      + `顶部 ${formatNumber(preset.safeInset.top)} px，底部 ${formatNumber(preset.safeInset.bottom)} px`,
    `  格边长        ${formatNumber(preset.cellSize)} px`,
    `  网格规模      ${grid.cols} 列 × ${grid.rows} 行`,
    `  可放置格位    列 ${placeable.colStart}–${placeable.colEnd}，行 ${placeable.rowStart}–${placeable.rowEnd}`
      + `（${placeableCols} 列 × ${placeableRows} 行）`,
  ].join('\n');
}

/** `--dry-run` 报告：校验结论 + 帧循环统计（字节数等式必须一眼可核对）。 */
function formatDryRunReport({
  projectPath, preset, videoPath, video, fps, alignmentOffsetMs, fadeSummary, stats,
}) {
  const title = preset.displayName === undefined
    ? `画布预设  ${preset.id}`
    : `画布预设  ${preset.id}（${preset.displayName}）`;

  return [
    `校验通过：${projectPath}`,
    '',
    title,
    `  画布尺寸      ${preset.width} × ${preset.height}`,
    `  合成源        ${videoPath}`,
    `  ${formatVideoSpec(video)}`,
    `  帧率          ${formatNumber(fps)} fps（固定），对齐偏移 ${formatNumber(alignmentOffsetMs)} ms`,
    `  淡入淡出      ${fadeSummary}`,
    '',
    `帧循环完成：${stats.frames} 帧`,
    `  每帧字节     ${stats.width} × ${stats.height} × 4 = ${stats.bytesPerFrame} 字节`,
    `  写入 RGBA 管道 ${stats.bytesWritten} 字节（= ${stats.bytesPerFrame} × ${stats.frames}）`,
    '未启动 FFmpeg（--dry-run 只做导出前校验与出帧，不合成）',
  ].join('\n');
}

/** 成片报告：校验结论 + 实际写出的成片规格与帧循环统计。 */
function formatRenderReport({
  projectPath, preset, videoPath, video, fps, alignmentOffsetMs, fadeSummary, totalFrames,
  outputPath, stats,
}) {
  const title = preset.displayName === undefined
    ? `画布预设  ${preset.id}`
    : `画布预设  ${preset.id}（${preset.displayName}）`;

  return [
    `校验通过：${projectPath}`,
    '',
    title,
    `  画布尺寸      ${preset.width} × ${preset.height}`,
    `  合成源        ${videoPath}`,
    `  ${formatVideoSpec(video)}`,
    `  帧率          ${formatNumber(fps)} fps（固定），对齐偏移 ${formatNumber(alignmentOffsetMs)} ms`,
    `  淡入淡出      ${fadeSummary}`,
    '',
    `成片  ${outputPath}`,
    `  宽高          ${preset.width} × ${preset.height}`,
    `  帧率          ${formatNumber(fps)} fps`,
    `  帧数          ${totalFrames}（= round(${formatNumber(video.durationSec)} × ${formatNumber(fps)})）`,
    `  合成          overlay 0:0，合成源构图未被 scale / crop / pad 改动`,
    `  RGBA 管道     ${stats.frames} 帧，${stats.bytesWritten} 字节`
      + `（= ${stats.bytesPerFrame} × ${stats.frames}）`,
  ].join('\n');
}

/** 数据源缺失 / 不可解析统一退出码 4。 */
function loadDataOrExit(project, projectDir) {
  try {
    return loadDataSource(project, projectDir);
  } catch (error) {
    if (error instanceof DataSourceError) {
      process.stderr.write(`错误：${error.message}\n`);
      return null;
    }
    throw error;
  }
}

/**
 * 出片前的一切准备工作：导出前全量校验 → 数据源 → 共享 HUD 核心渲染器。
 *
 * `--dry-run` 与完整渲染共用这一段，保证两条路径的校验完全一致，
 * 差别只在最后的 sink 是计数 sink 还是 FFmpeg 的 stdin。
 * 静态层由核心内部预绘（ADR-0007）：这里只传布局、运动数据与静态覆盖，不拼 prepareStatic 入参。
 *
 * @returns {Promise<object>} 失败时返回 `{ exitCode }`
 */
async function prepareExport({ args, loaded, progress }) {
  const { project, path: projectPath, dir: projectDir } = loaded;

  // 阶段边界（规格 §4.4）：校验、探测、字体与静态层全部属于 preparing，进入时只报一次。
  progress.stage('preparing');

  let validation;
  try {
    validation = await runExportValidation({
      project,
      schema: loadSchema(),
      projectDir,
      presetId: args.preset,
      // 抽帧预览只写 PNG、不经过成片编码器：只挡几何，色深走提示（ADR 0022）。
      mode: args.preview ? 'preview' : 'export',
    });
  } catch (error) {
    if (error instanceof StageError) {
      for (const message of error.message.split('\n')) {
        process.stderr.write(`错误：${message}\n`);
      }
      return { exitCode: error.exitCode };
    }
    if (error instanceof UsageError) {
      process.stderr.write(`错误：${error.message}\n`);
      return { exitCode: EXIT_CONFIG_ERROR };
    }
    throw error;
  }

  const fps = project.output?.fps ?? 30;
  const alignmentOffsetMs = project.alignmentOffsetMs ?? 0;
  // 提示不阻断导出：记录值过期、素材替换这类情况照常出片，只是把话说清楚。
  for (const warning of validation.warnings ?? []) {
    process.stderr.write(`提示：${warning}\n`);
  }

  const totalFrames = Math.round(validation.video.durationSec * fps);
  if (totalFrames <= 0) {
    process.stderr.write(
      `错误：[ffprobe] 合成源时长 ${validation.video.durationSec} s × fps ${fps} 得到 0 帧，无法出片\n`,
    );
    return { exitCode: EXIT_CONFIG_ERROR };
  }

  const data = loadDataOrExit(project, projectDir);
  if (data === null) return { exitCode: EXIT_DATA_MISSING };

  // 共享核心：静态层只预绘一次，之后按帧号取 HUD（时间轴、区间、alpha 与合成都由核心负责）。
  const { preset } = validation;
  const renderer = createHudRenderer({
    preset,
    components: project.layout.components,
    motion: data.motion,
    // 整场活动：路线轨迹、总距离与真实 Lap 刻度都从这里取。
    activity: data.activity,
    // 静态覆盖：天气只读配置里的快照，渲染期不联网、不读时钟（ticket #10）。
    weatherSnapshot: project.weatherSnapshot,
    timezone: project.timezone,
    fps,
    alignmentOffsetMs,
    // 淡入淡出（#40）：只作用于 HUD alpha，缺省视为两端关闭（老工程行为不变）。
    fade: project.fade ?? null,
    createCanvas,
  });

  // 淡入淡出被截断时（任一端超过有效区间一半）只提示不阻断：报告里写实际生效时长，
  // 提示文案由 shared/fade.js 统一产出，与编辑器面板同一来源。
  for (const warning of renderer.warnings) {
    process.stderr.write(`提示：${warning}\n`);
  }

  return {
    projectPath,
    validation,
    preset,
    data,
    fps,
    alignmentOffsetMs,
    totalFrames,
    renderer,
    fadeSummary: formatFadeSummary(renderer.resolvedFade),
  };
}

/** 抽帧预览报告：产物目录 + 每张图的帧号与视频时间点（可照着核对）。 */
function formatPreviewReport({
  projectPath, preset, videoPath, video, fps, alignmentOffsetMs, fadeSummary,
  totalFrames, previewDir, frames,
}) {
  const title = preset.displayName === undefined
    ? `画布预设  ${preset.id}`
    : `画布预设  ${preset.id}（${preset.displayName}）`;

  return [
    `预览完成：${projectPath}`,
    '',
    title,
    `  画布尺寸      ${preset.width} × ${preset.height}`,
    `  合成源        ${videoPath}`,
    `  ${formatVideoSpec(video)}`,
    `  帧率          ${formatNumber(fps)} fps（固定），对齐偏移 ${formatNumber(alignmentOffsetMs)} ms`,
    `  淡入淡出      ${fadeSummary}`,
    '',
    `预览目录  ${previewDir}`,
    `  总帧数        ${totalFrames}`,
    `  预览帧        ${frames.length} 张`,
    ...frames.map((entry) => `  ${path.basename(entry.path)}  帧号 ${entry.frameIndex}，`
      + `时间点 ${entry.timeSec.toFixed(3)} s`),
    '只合成指定帧，未启动完整视频编码；上一次正式成片未改动。',
  ].join('\n');
}

/** 抽帧预览：校验 → 指定帧号 → 共享核心出 HUD → FFmpeg 单帧合成 PNG → manifest。 */
async function previewFrames({ args, loaded, progress }) {
  const prepared = await prepareExport({ args, loaded, progress });
  // 预览不开文件快照通道（spec #19：该通道只服务完整出片），所以这条失败路径无需收尾。
  if (prepared.exitCode !== undefined) return prepared.exitCode;

  const {
    projectPath, validation, preset, fps, alignmentOffsetMs, totalFrames, renderer, fadeSummary,
  } = prepared;

  // 校验结论（含 10 bit 的「出片前需准备 8 bit 副本」）也给预览活动流一份机器可读事件。
  // 只读 validation.warnings：这些提示已经在 prepareExport 里写过 stderr，那里保留给人读的原文。
  for (const warning of validation.warnings ?? []) {
    progress.warning(warning);
  }

  const frames = selectPreviewFrames({
    totalFrames,
    count: args.previewFrames ?? DEFAULT_PREVIEW_FRAMES,
  });
  const previewDir = resolvePreviewDir({
    projectDir: loaded.dir,
    requested: args.previewDir,
  });

  // 预览按三阶段报事件，逐张完成用独立的 preview-frame 事件（ADR-0013）：
  // 张数与视频帧号是两回事，绝不能塞进 progress 让服务端误读成「视频第 3 帧」。
  progress.stage('rendering');

  let entries;
  try {
    entries = await renderPreviewFrames({
      renderer,
      videoPath: validation.videoPath,
      fps,
      width: preset.width,
      height: preset.height,
      frames,
      dir: previewDir,
      onFrame: (frame, done, total) => {
        progress.previewFrame({ index: done, total, frameIndex: frame, timeSec: frame / fps });
        process.stderr.write(`预览：${done}/${total}（帧号 ${frame}）\n`);
      },
      // 临时文件清理失败只提示，不改变退出码：产物已经落盘，这条只是卫生问题。
      onWarning: (message) => process.stderr.write(`提示：${message}\n`),
    });
  } catch (error) {
    for (const message of String(error.message).split('\n')) {
      process.stderr.write(`错误：${message}\n`);
    }
    return EXIT_FFMPEG_ERROR;
  }

  progress.stage('finalizing');

  writePreviewManifest({
    dir: previewDir,
    project: projectPath,
    preset: preset.id,
    fps,
    totalFrames,
    frames: entries,
  });

  emitReport(progress, formatPreviewReport({
    projectPath,
    preset,
    videoPath: validation.videoPath,
    video: validation.video,
    fps,
    alignmentOffsetMs,
    fadeSummary,
    totalFrames,
    previewDir,
    frames: entries,
  }));
  return EXIT_SUCCESS;
}

/**
 * `--dry-run`：导出前全量校验 → 真实跑完整帧循环 → 统计报告。
 * 帧循环把 RGBA 写进计数 sink，不 spawn 任何进程。
 */
async function dryRun({ args, loaded, progress }) {
  const prepared = await prepareExport({ args, loaded, progress });
  if (prepared.exitCode !== undefined) return prepared.exitCode;

  const {
    projectPath, validation, preset, data, fps, alignmentOffsetMs, totalFrames, renderer, fadeSummary,
  } = prepared;


  const sink = createCountingSink();
  progress.stage('rendering');
  const stats = await runFrameLoop({
    preset,
    fps,
    totalFrames,
    renderer,
    sink,
    onFrame: (frame, total) => progress.frame(frame, total),
  });

  // 收尾阶段：没有合成器，但报告生成与落定仍属于收尾，阶段序列与出片保持一致。
  progress.stage('finalizing');

  emitReport(progress, formatDryRunReport({
    projectPath,
    preset,
    videoPath: validation.videoPath,
    video: validation.video,
    fps,
    alignmentOffsetMs,
    fadeSummary,
    stats,
  }));
  return EXIT_SUCCESS;
}

/**
 * 完整渲染：校验通过后启动 FFmpeg，把帧循环的 sink 接到它的 stdin。
 *
 * 成片落定走「临时成片 + 原子替换」（ADR-0006 修订 2）：FFmpeg 写的是同目录的
 * `.<basename>.partial-<pid>`，只有 FFmpeg 正常退出、输出检查与报告生成都通过之后，
 * 才 `rename` 成目标成片。所以失败、中断都不会删掉或覆盖上一次成功的成片。
 *
 * 退出码口径：校验失败 2 / 数据源缺失 4 / FFmpeg 启动失败、非零退出、提前退出、
 * 输出检查不过、被信号中断一律 3。
 * 输出路径不做自动建目录：写不进去就交给 FFmpeg 报错，工具不隐式改动文件系统。
 */
async function renderVideo({ args, loaded, progress }) {
  const { project, dir: projectDir } = loaded;

  // 成片路径：--out 优先（相对当前目录），否则 output.path（相对 project.json 所在目录）。
  const configuredPath = project.output?.path;
  if (args.out === undefined && (typeof configuredPath !== 'string' || configuredPath.trim() === '')) {
    process.stderr.write(
      '错误：未指定成片路径：请用 --out <path> 指定，或在 project.json 里配置 output.path\n',
    );
    return EXIT_CONFIG_ERROR;
  }
  const outputPath = args.out === undefined
    ? path.resolve(projectDir, configuredPath)
    : path.resolve(args.out);
  const tempPath = tempOutputPath(outputPath);

  // 文件快照型进度通道（spec #19）：渲染启动前打开，路径不可写就立刻失败，不白跑几小时。
  let channel = null;
  let reporter = null;
  if (args.progressFile !== undefined) {
    try {
      channel = openProgressChannel(path.resolve(args.progressFile));
    } catch (error) {
      if (error instanceof ProgressFileError) {
        process.stderr.write(`错误：${error.message}\n`);
        return EXIT_CONFIG_ERROR;
      }
      throw error;
    }
  }

  /** 关掉文件快照通道；reporter 持有同一句柄，先它后通道，避免重复 close。 */
  function closeProgress() {
    if (reporter !== null) {
      reporter.close();
      reporter = null;
      return;
    }
    if (channel !== null) {
      channel.close();
      channel = null;
    }
  }

  /**
   * 失败统一收尾：删本次临时成片（删不掉就把原因说清楚），逐行打印错误，返回退出码。
   * 目标成片一律不碰——这是本票唯一不可协商的约束。
   */
  function fail(stageId, messages, exitCode) {
    closeProgress();
    const cleanup = discardTempOutput({ tempPath, outputPath });
    const lines = [...messages];
    if (cleanup.error !== null) {
      lines.push(`临时成片清理失败（${cleanup.error.message}）：${tempPath}`);
    }
    const stage = new StageError(stageId, lines, exitCode);
    for (const message of stage.message.split('\n')) {
      process.stderr.write(`错误：${message}\n`);
    }
    return exitCode;
  }

  const prepared = await prepareExport({ args, loaded, progress });
  if (prepared.exitCode !== undefined) return prepared.exitCode;

  const {
    projectPath, validation, preset, data, fps, alignmentOffsetMs, totalFrames, renderer, fadeSummary,
  } = prepared;

  if (channel !== null) {
    // 分母优先取容器 format.duration（spec #19）：流时长可能被旋转/裁剪改写。
    const expectedDurationMs = probeFormatDurationMs(validation.videoPath)
      ?? Math.round(validation.video.durationSec * 1000);
    reporter = createProgressReporter({ channel, totalFrames, totalTimeMs: expectedDurationMs });
  }

  const argsForFfmpeg = buildFfmpegArgs({
    inputPath: validation.videoPath,
    outputPath: tempPath,
    width: preset.width,
    height: preset.height,
    fps,
    totalFrames,
    codec: project.output?.codec ?? 'libx264',
    pixFmt: project.output?.pixFmt ?? 'yuv420p',
    // 编码配置来自 project.output（spec #19 ticket #27）：crf / preset 由 Schema 约束取值范围。
    crf: project.output?.crf ?? 19,
    preset: project.output?.preset ?? 'medium',
    // 写的是临时成片名（.partial-<pid> 结尾），容器只能按目标成片的扩展名显式指定。
    outputFormat: outputFormatOf(outputPath),
  });

  const ffmpeg = startFfmpeg({
    args: argsForFfmpeg,
    onProgress: reporter === null
      ? undefined
      : (snapshot) => reporter.ffmpegTime(snapshot.processedTimeMs),
  });

  // 中断（SIGTERM / SIGINT）：中止 FFmpeg、删本次临时成片、以非 0 退出码退出。
  // 这不是取消接口（那是票 06），只是保证「被打断时上一版成片还完整可用」。
  let interrupted = false;
  const onSignal = (signal) => {
    if (interrupted) return;
    interrupted = true;
    ffmpeg.abort();
    const cleanup = discardTempOutput({ tempPath, outputPath });
    process.stderr.write(
      `错误：收到 ${signal}，渲染已中断；目标成片未改动：${outputPath}\n`,
    );
    if (cleanup.error !== null) {
      process.stderr.write(`错误：临时成片清理失败（${cleanup.error.message}）：${tempPath}\n`);
    }
    process.exit(EXIT_FFMPEG_ERROR);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    let stats;
    try {
      progress.stage('rendering');
      stats = await runFrameLoop({
        preset,
        fps,
        totalFrames,
        renderer,
        sink: ffmpeg.sink,
        onFrame: (frame, total) => {
          progress.frame(frame, total);
          // 帧快照只在帧真正写进 sink（含背压等待）后前进，与 stdout 事件的时机一致。
          reporter?.hudFrame(frame + 1);
        },
      });
      // 收尾从帧循环返回开始：合成器退出、输出检查、原子替换与报告落定都在这个阶段里，
      // 因此 `report` 事件一定晚于 `rename`，不会出现「报告已说成功、成片还没替换」。
      progress.stage('finalizing');
      await ffmpeg.finish();
    } catch (error) {
      ffmpeg.abort();
      if (error instanceof FfmpegError) {
        // 环节名沿用导出前校验的最后一步，错误文本里能看出是 FFmpeg 这一步挂的。
        return fail('ffmpeg-start', error.message.split('\n'), EXIT_FFMPEG_ERROR);
      }
      throw error;
    }

    // 输出检查：临时成片存在、非空，ffprobe 读回的宽高 / 帧数 / 时长与本次预期一致。
    // 不过属于出片失败（退出码 3），与 FFmpeg 非零退出同一类，不新造退出码。
    try {
      verifyRenderedOutput({ tempPath, preset, fps, totalFrames });
    } catch (error) {
      if (error instanceof OutputCheckError) {
        return fail('ffmpeg-output', error.issues, EXIT_FFMPEG_ERROR);
      }
      throw error;
    }

    // 报告先生成好（报告生成本身也可能失败），再一次性替换目标成片。
    const report = formatRenderReport({
      projectPath,
      preset,
      videoPath: validation.videoPath,
      video: validation.video,
      fps,
      alignmentOffsetMs,
      fadeSummary,
      totalFrames,
      outputPath,
      stats,
    });

    try {
      commitRenderedOutput({ tempPath, outputPath });
    } catch (error) {
      if (error instanceof OutputCheckError) {
        return fail('ffmpeg-output', error.issues, EXIT_FFMPEG_ERROR);
      }
      throw error;
    }

    // 成片已替换成功，文件快照通道才发 done / 100%。
    reporter?.complete();
    closeProgress();

    // 报告里只写目标成片路径：临时成片的文件名是内部细节，不暴露给使用者。
    emitReport(progress, report);
    return EXIT_SUCCESS;
  } catch (error) {
    // 没被上面各环节归类的异常（例如共享绘制层抛的普通 Error）会交给 CLI 边界定退出码；
    // 这里兜底清掉本次临时成片，免得失败后目录里留一个使用者看不懂的 .partial 文件。
    // 目标成片依旧不碰：`discardTempOutput` 本身拒绝动与目标同路径的文件。
    ffmpeg.abort();
    const cleanup = discardTempOutput({ tempPath, outputPath });
    if (cleanup.error !== null) {
      process.stderr.write(`错误：临时成片清理失败（${cleanup.error.message}）：${tempPath}\n`);
    }
    closeProgress();
    throw error;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}

/** `--validate-only` / `--at-frame`：只查配置、布局与数据源，不碰媒体文件。 */
function inspectOnly({ args, loaded, progress }) {
  const { project, path: projectPath, dir: projectDir } = loaded;

  // 没有渲染阶段：只报 preparing（校验与数据源解析）和最后的 report，不发 progress。
  progress.stage('preparing');

  const errors = validateProject(project, loadSchema());
  if (errors.length > 0) {
    for (const message of errors) {
      process.stderr.write(`错误：${message}\n`);
    }
    return EXIT_CONFIG_ERROR;
  }

  let presetIds;
  try {
    presetIds = planPresets({
      targetPresets: [projectPreset(project)],
      presetId: args.preset,
      mode: 'validate',
    });
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`错误：${error.message}\n`);
      return EXIT_CONFIG_ERROR;
    }
    throw error;
  }

  // 导出前校验顺序（SPEC-v1 第 4 节）：Schema 已完成 → 联合校验 → 数据源。
  // --at-frame 只查数据源、不产出成片，因此跳过联合校验，也不要求布局可用。
  let presetSnapshot = [];
  let joint = { ok: true, errors: [], warnings: [] };
  if (args.validateOnly) {
    // 同一版本预设配置：整份报告与联合校验都只用这一次解析出来的快照。
    presetSnapshot = presetIds.map((id) => resolvePreset(id));
    joint = jointValidate({
      layout: project.layout,
      targetPresets: presetIds,
      presets: presetSnapshot,
    });

    if (!joint.ok) {
      for (const error of joint.errors) {
        process.stderr.write(`错误：${error.message}\n`);
      }
      process.stderr.write(
        `联合校验失败：${joint.errors.length} 处错误，候选布局未保存\n`,
      );
      return EXIT_CONFIG_ERROR;
    }
  }

  const data = loadDataOrExit(project, projectDir);
  if (data === null) return EXIT_DATA_MISSING;

  if (args.atFrame !== undefined) {
    const fps = project.output?.fps ?? 30;
    const alignmentOffsetMs = project.alignmentOffsetMs ?? 0;
    const frame = motionAtFrame(data.motion, args.atFrame, { fps, alignmentOffsetMs });
    const report = formatFrameReport(frame, {
      fps,
      alignmentOffsetMs,
      availability: data.motion.availability,
    });
    emitReport(progress, report);
    return EXIT_SUCCESS;
  }

  // 渲染期预检：越界之外还有一类「校验放行、渲染放不下」——进度卡、指标卡、天气卡的内容高度
  // 只有绘制时才算得出来。这里按每个目标预设把静态层真绘一次，让 --validate-only 与出片同一口径。
  const preflightErrors = [];
  const preflightFps = project.output?.fps ?? 30;
  const preflightOffsetMs = project.alignmentOffsetMs ?? 0;
  for (const preset of presetSnapshot) {
    try {
      createHudRenderer({
        preset,
        components: project.layout.components,
        motion: data.motion,
        activity: data.activity,
        weatherSnapshot: project.weatherSnapshot,
        timezone: project.timezone,
        fps: preflightFps,
        alignmentOffsetMs: preflightOffsetMs,
        fade: project.fade ?? null,
        createCanvas,
      });
    } catch (error) {
      preflightErrors.push(`预设 ${preset.id}：${error.message}`);
    }
  }

  if (preflightErrors.length > 0) {
    for (const message of preflightErrors) process.stderr.write(`错误：${message}\n`);
    process.stderr.write(
      `渲染期预检失败：${preflightErrors.length} 处，这份布局出不了片\n`,
    );
    return EXIT_CONFIG_ERROR;
  }

  const lines = [
    `校验通过：${projectPath}`,
    '',
    presetSnapshot.map(formatPresetReport).join('\n\n'),
    '',
    `联合校验通过：${presetIds.join('、')}（${project.layout.components.length} 个组件）`,
    '',
    formatDataSourceReport(data),
  ];
  // 重叠只提示不阻止：提示与错误分开输出，且不影响退出码。
  if (joint.warnings.length > 0) {
    lines.push(
      '',
      '提示（仅提示，不阻止保存）：',
      ...joint.warnings.map((warning) => `  - ${warning.message}`),
    );
  }

  emitReport(progress, lines.join('\n'));
  return EXIT_SUCCESS;
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`错误：${error.message}\n`);
      return EXIT_CONFIG_ERROR;
    }
    throw error;
  }

  if (args.help) {
    // 帮助是给人读的：即使同时传了 --progress 也按原文打印，不进事件流。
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
    process.stderr.write(`错误：${error.message}\n`);
    return EXIT_CONFIG_ERROR;
  }

  if (args.dryRun && args.validateOnly) {
    process.stderr.write('错误：--dry-run 与 --validate-only 不能同时使用\n');
    return EXIT_CONFIG_ERROR;
  }

  // 抽帧预览不写正式成片，与 --out 天然互斥；其它只读模式也不与预览叠加，避免一份请求两套语义。
  if (args.preview && args.out !== undefined) {
    process.stderr.write('错误：--preview 与 --out 不能同时使用（预览产物写到 --preview-dir）\n');
    return EXIT_CONFIG_ERROR;
  }
  if (args.preview && (args.dryRun || args.validateOnly || args.atFrame !== undefined)) {
    process.stderr.write('错误：--preview 不能与 --dry-run / --validate-only / --at-frame 同时使用\n');
    return EXIT_CONFIG_ERROR;
  }
  if (!args.preview && (args.previewFrames !== undefined || args.previewDir !== undefined)) {
    process.stderr.write('错误：--preview-frames 与 --preview-dir 只能与 --preview 一起使用\n');
    return EXIT_CONFIG_ERROR;
  }

  // 进度协议在参数解析之后才建立：解析阶段的用法错误走 stderr + 退出码 2，stdout 保持为空。
  const progress = createProgressEmitter({ enabled: args.progress === true });

  // 受管启动（编辑器服务）：先等启动信号，再武装看门狗。信号必须在任何渲染动作之前拿到——
  // 服务要先落盘监管记录，才允许这里产出第一帧（ADR-0008）。
  let watchdog = null;
  if (args.supervised) {
    const gate = await awaitStartSignal();
    if (!gate.ok) {
      process.stderr.write(
        `错误：未开始渲染：${gate.reason}（--supervised 需要父进程先发启动信号）\n`,
      );
      return EXIT_CONFIG_ERROR;
    }
    watchdog = startParentWatchdog();
    if (!watchdog.armed) process.stderr.write(`提示：${watchdog.reason}\n`);
  }

  try {
    if (args.preview) {
      return await previewFrames({ args, loaded, progress });
    }

    if (args.dryRun) {
      return await dryRun({ args, loaded, progress });
    }

    if (args.validateOnly || args.atFrame !== undefined) {
      return inspectOnly({ args, loaded, progress });
    }

    return await renderVideo({ args, loaded, progress });
  } finally {
    // 看门狗不延长进程寿命：正常收尾时主动停表。
    watchdog?.stop();
  }
}

/**
 * CLI 边界：把渲染期漏出来的异常归类成约定退出码。
 *
 * 已经按环节处理的错误（`StageError` / `UsageError` / `DataSourceError` / `FfmpegError`）
 * 各自带了退出码；走到这里的多半是共享绘制层的普通 `Error`（例如「卡片放不下」），
 * 属于配置或布局问题：按退出码 2 处理并只打印中文原因，不把栈回溯丢给使用者。
 */
function exitCodeFor(error) {
  if (error instanceof FfmpegError) return EXIT_FFMPEG_ERROR;
  if (error instanceof DataSourceError) return EXIT_DATA_MISSING;
  return EXIT_CONFIG_ERROR;
}

let exitCode;
try {
  exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
  exitCode = exitCodeFor(error);
}
process.exitCode = exitCode;
