/**
 * CLI 进度协议：`--progress` 时 stdout 每行一个纯 NDJSON 事件（规格 #30 §4.4 / DECISIONS Q33）。
 *
 * 约定（改口径必须同步 `--help`、README 与服务端消费者）：
 * - 每行一个 `JSON.stringify` 结果，无前缀、无缩进，人读不友好是刻意的：机器逐行解析。
 * - `version` 与 `type` 必填；`stage`（进入阶段时一次）、`progress`（每帧一次，帧号 0 起）、
 *   `report`（成功时一次，正文与不带 `--progress` 时写到 stdout 的文本报告逐字一致）；
 *   抽帧预览额外发 `preview-frame`（每张完成后一次，记张数与时间点，不复用 `progress`）
 *   与 `warning`（校验结论，每条提示一次，不带帧号与百分比，不进 `progress`）。
 * - 失败时不发 `report` 事件：错误全文只走 stderr，退出码不变。这样 stdout 里永远不会出现
 *   半条 JSON，也不会有第二处错误文本需要跟 stderr 对齐。
 * - 人读的普通日志与提示仍写 stderr；本模块只在 stdout 上另发机器可读的 warning 事件，
 *   不改写提示原文、也不把 stderr 散文解析成事件。
 * - 版本号与阶段枚举来自 `shared/progress-protocol.js`，不要在两端各写一份。
 */

import { PREVIEW_FRAME_EVENT, PROGRESS_VERSION, WARNING_EVENT } from '../shared/progress-protocol.js';

// 版本号与阶段枚举只有一处定义（shared/progress-protocol.js），发射端与消费端共用。
export { PROGRESS_VERSION };

/**
 * 建一个进度发射器。
 *
 * 不开 `--progress` 时全部方法都是空操作，调用点不必到处 `if`，也保证既有 stdout 输出不变。
 * `stage` 自带去重：同一阶段重复进入只发一次，避免调用点被复用（如 `--dry-run` 与出片共用
 * `prepareExport`）时刷出重复事件。
 *
 * @param {{ enabled?: boolean, stream?: { write(text: string): unknown }, now?: () => number }} [options]
 * @returns {{
 *   enabled: boolean,
 *   stage(name: string): void,
 *   frame(frame: number, totalFrames: number): void,
 *   previewFrame(event: { index: number, total: number, frameIndex: number, timeSec: number }): void,
 *   warning(text: string): void,
 *   report(text: string): void,
 * }}
 */
export function createProgressEmitter({ enabled = false, stream = process.stdout, now = Date.now } = {}) {
  let lastStage = null;

  const emit = (event) => {
    stream.write(`${JSON.stringify({ version: PROGRESS_VERSION, ...event })}\n`);
  };

  return {
    enabled,

    stage(name) {
      if (!enabled || name === lastStage) return;
      lastStage = name;
      emit({ type: 'stage', stage: name, at: now() });
    },

    // 只有「已经画完并交给 sink」的帧才会走到这里，不提前报帧。
    frame(frame, totalFrames) {
      if (!enabled) return;
      emit({ type: 'progress', frame, totalFrames });
    },

    // 抽帧预览专用：只记「第几张 / 共几张 / 对应视频帧号与时间点」，
    // 不写进 progress，避免与正式渲染的逐帧进度混淆（ADR-0013）。
    previewFrame({ index, total, frameIndex, timeSec }) {
      if (!enabled) return;
      emit({ type: PREVIEW_FRAME_EVENT, index, total, frameIndex, timeSec });
    },

    // 规格提示只给活动流看：没有 stage / frame / percent，旧服务会把未知 type 安全跳过。
    warning(text) {
      if (!enabled) return;
      emit({ type: WARNING_EVENT, text });
    },

    report(text) {
      if (!enabled) return;
      emit({ type: 'report', text });
    },
  };
}

/**
 * 落地最终文本报告：开协议时包成 `report` 事件，否则原样写 stdout（既有行为）。
 *
 * @param {ReturnType<typeof createProgressEmitter>} progress
 * @param {string} text 报告正文（不带结尾换行，与各 `format*Report` 的返回值一致）
 */
export function emitReport(progress, text) {
  if (progress.enabled) {
    progress.report(text);
    return;
  }
  process.stdout.write(`${text}\n`);
}
