/**
 * CLI 参数解析与预设选择规则（纯函数，不读文件、不启动进程）。
 * 参数与退出码定义见 docs/SPEC-v1.md 第 4 节。
 */

/** 参数用法错误 / 配置错误统一用这个错误类型，由 CLI 入口转成退出码 2。 */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

// 退出码（SPEC-v1 第 4 节）。
/** 成功 */
export const EXIT_SUCCESS = 0;
/** 配置或校验失败 */
export const EXIT_CONFIG_ERROR = 2;
/** FFmpeg 失败 */
export const EXIT_FFMPEG_ERROR = 3;
/** 数据源缺失 */
export const EXIT_DATA_MISSING = 4;

const VALUE_FLAGS = new Map([
  ['--project', 'project'],
  ['--preset', 'preset'],
  ['--out', 'out'],
  ['--at-frame', 'atFrame'],
  // 文件快照型进度通道（spec #19 遗留，供外部工具轮询）；编辑器用的是 stdout 事件流。
  ['--progress-file', 'progressFile'],
  // 抽帧预览（#42）：数量只作本次请求参数，不写进配置；目录相对 project.json 所在目录解析。
  ['--preview-frames', 'previewFrames'],
  ['--preview-dir', 'previewDir'],
]);

const BOOLEAN_FLAGS = new Map([
  ['--validate-only', 'validateOnly'],
  ['--dry-run', 'dryRun'],
  ['--progress', 'progress'],
  ['--preview', 'preview'],
  // 受管启动（编辑器服务专用）：等 stdin 的一行启动信号，再启用父进程存活看门狗（ADR-0008）。
  ['--supervised', 'supervised'],
  ['-h', 'help'],
  ['--help', 'help'],
]);

/**
 * `cli/weather.mjs` 的取值参数名 → 解析结果字段。
 *
 * 天气入口只有两个取值参数，不值得硬套渲染入口的 `parseArgs`；但参数名与 `UsageError`
 * 必须同源，避免两个入口对同一个拼写给出不同错误。
 */
export const WEATHER_VALUE_FLAGS = Object.freeze({
  '--project': 'project',
  '--endpoint': 'endpoint',
});

/**
 * 解析命令行参数。
 * @param {string[]} argv 不含 node 与脚本路径的参数数组
 * @returns {{ project?: string, preset?: string, out?: string, atFrame?: number,
 *             progressFile?: string, previewFrames?: number, previewDir?: string,
 *             dryRun: boolean, validateOnly: boolean, progress: boolean,
 *             preview: boolean, supervised: boolean, help: boolean }}
 */
export function parseArgs(argv) {
  const args = {
    dryRun: false, validateOnly: false, progress: false, supervised: false, help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    const booleanKey = BOOLEAN_FLAGS.get(token);
    if (booleanKey !== undefined) {
      args[booleanKey] = true;
      continue;
    }

    const valueKey = VALUE_FLAGS.get(token);
    if (valueKey !== undefined) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`${token} 需要一个取值，例如 ${token} <path>`);
      }
      if (valueKey === 'atFrame') {
        const frame = Number(value);
        if (!Number.isInteger(frame) || frame < 0) {
          throw new UsageError(`--at-frame 需要非负整数，实际为 "${value}"（第 n 帧，从 0 开始）`);
        }
        args.atFrame = frame;
      } else if (valueKey === 'previewFrames') {
        const count = Number(value);
        if (!Number.isInteger(count) || count < 1) {
          throw new UsageError(`--preview-frames 需要正整数，实际为 "${value}"（本次抽帧数量）`);
        }
        args.previewFrames = count;
      } else {
        args[valueKey] = value;
      }
      i += 1;
      continue;
    }

    throw new UsageError(`未知参数 "${token}"；可用参数见 --help`);
  }

  return args;
}

/**
 * 决定本次要处理的画布预设。
 *
 * - `mode: 'validate'`（`--validate-only`）：始终校验全部目标预设。`--preset` 只决定出片预设，
 *   不缩小校验范围（母票要求「同一份候选布局同时校验全部目标预设」）；但它仍必须是目标预设之一，
 *   拼错预设名和出片路径一样属于参数用法错误。
 * - `mode: 'render'`（出片 / `--dry-run`）：只能产出一个成片，多目标预设必须用 `--preset` 选定。
 *
 * @param {{ targetPresets: string[], presetId?: string, mode: 'validate' | 'render' }} options
 * @returns {string[]} 本次要校验或出片的画布预设标识
 */
export function planPresets({ targetPresets, presetId, mode }) {
  if (presetId !== undefined && !targetPresets.includes(presetId)) {
    throw new UsageError(
      `--preset "${presetId}" 不在 targetPresets 内（当前：${targetPresets.join('、')}）`,
    );
  }

  if (mode === 'render') {
    if (presetId !== undefined) {
      return [presetId];
    }
    if (targetPresets.length > 1) {
      throw new UsageError(
        `存在 ${targetPresets.length} 个目标预设，出片时必须用 --preset 指定其中一个：${targetPresets.join('、')}`,
      );
    }
    return [...targetPresets];
  }

  return [...targetPresets];
}
