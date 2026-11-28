/**
 * 渲染进度事件消费者（#35）：把 CLI 的 NDJSON 单行解析成任务状态快照。
 *
 * 协议定义在 `cli/progress.mjs` 与 `docs/adr/0009-render-task-control.md`：
 * stdout 每行一个纯 JSON 事件，事件之间没有顺序保证之外的承诺。本模块刻意做成纯函数：
 * 一行进、一份新快照出，便于单元测试，也让服务端只负责拼接行与落定终态。
 *
 * 容忍口径（规格 #30 §4.4 / Q33）：
 * - 非法 JSON、空行、未知 type、未知阶段、缺字段、字段类型不对：**只忽略该行**，不改状态、不抛错；
 * - 帧号单调递增：重复帧与乱序帧忽略；
 * - 百分比可以因 `totalFrames` 变合法而重算，但 **只增不减**，且渲染阶段封顶 99；
 *   只有任务成功落定后才由 `settleProgress` 置 100（准备 / 收尾不靠阶段编造百分比）。
 */

/** 协议版本；与 `cli/progress.mjs` 的 PROGRESS_VERSION 对齐。 */
export const PROGRESS_VERSION = 1;

/** 三阶段的固定顺序（准备 / 渲染 / 收尾）；阶段只允许前进。 */
export const RENDER_STAGES = Object.freeze(['preparing', 'rendering', 'finalizing']);

/** 渲染阶段百分比上限：成片检查与落定完成前，哪怕帧已画完也只到 99。 */
const RENDERING_PERCENT_CAP = 99;

const isPositiveInteger = (value) => Number.isInteger(value) && value > 0;

const stageIndex = (stage) => RENDER_STAGES.indexOf(stage);

/**
 * 新任务的初始快照：停在准备阶段，没有任何帧与百分比。
 * @returns {{ stage: string, progress: { frame: number|null, totalFrames: number|null,
 *            percent: number|null }, report: string }}
 */
export function createProgressSnapshot() {
  return {
    stage: 'preparing',
    progress: { frame: null, totalFrames: null, percent: null },
    report: '',
  };
}

/**
 * 渲染阶段的百分比：floor(frame / totalFrames × 100)，封顶 99。
 * 只在帧号与总数都合法时调用。
 */
function percentOf(frame, totalFrames) {
  return Math.min(RENDERING_PERCENT_CAP, Math.floor((frame / totalFrames) * 100));
}

/**
 * 消费一行 NDJSON，返回新的状态快照。
 *
 * 不做 I/O、不读时间、不抛错；调用方把不可信的一行直接丢进来即可。
 *
 * @param {ReturnType<typeof createProgressSnapshot>} snapshot 当前快照
 * @param {string} line 一行文本（可含行尾空白）
 * @returns {ReturnType<typeof createProgressSnapshot>} 新快照；忽略该行时原样返回入参
 */
export function applyProgressLine(snapshot, line) {
  if (typeof line !== 'string') return snapshot;
  const text = line.trim();
  if (text === '') return snapshot;

  let event;
  try {
    event = JSON.parse(text);
  } catch {
    return snapshot;
  }
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return snapshot;

  switch (event.type) {
    case 'stage':
      return applyStage(snapshot, event.stage);
    case 'progress':
      return applyProgress(snapshot, event.frame, event.totalFrames);
    case 'report':
      return typeof event.text === 'string' ? { ...snapshot, report: event.text } : snapshot;
    default:
      return snapshot;
  }
}

/** 阶段只前进：未知阶段、重复阶段与回退阶段都忽略。 */
function applyStage(snapshot, stage) {
  const next = stageIndex(stage);
  if (next < 0 || next <= stageIndex(snapshot.stage)) return snapshot;

  // 极端情况下 progress 先于 stage 到达：进入渲染阶段时用已记录的帧补算一次百分比。
  const progress = next === stageIndex('rendering') && snapshot.progress.percent === null
    && Number.isInteger(snapshot.progress.frame) && isPositiveInteger(snapshot.progress.totalFrames)
    ? { ...snapshot.progress, percent: percentOf(snapshot.progress.frame, snapshot.progress.totalFrames) }
    : snapshot.progress;

  return { ...snapshot, stage, progress };
}

/** 帧号单调递增；总数变化以最后一次合法值为准，但百分比只增不减。 */
function applyProgress(snapshot, frame, totalFrames) {
  if (!Number.isInteger(frame) || frame < 0 || !isPositiveInteger(totalFrames)) return snapshot;

  const previous = snapshot.progress;
  if (previous.frame !== null && frame <= previous.frame) return snapshot;

  const computed = percentOf(frame, totalFrames);
  const percent = previous.percent === null ? computed : Math.max(previous.percent, computed);
  return { ...snapshot, progress: { frame, totalFrames, percent } };
}

/**
 * 落定终态：只有成功才把百分比补到 100；失败保留最后已知值。
 *
 * 任务的 `status` 由服务端掌握，本函数只负责百分比这一条与「成功才 100」强绑定的规则。
 *
 * @param {ReturnType<typeof createProgressSnapshot>} snapshot
 * @param {'success'|'failure'} status
 */
export function settleProgress(snapshot, status) {
  if (status !== 'success') return { ...snapshot, progress: { ...snapshot.progress } };
  return { ...snapshot, progress: { ...snapshot.progress, percent: 100 } };
}
