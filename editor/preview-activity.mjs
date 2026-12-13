/**
 * 抽帧预览活动流的纯投影（ADR-0013）。
 *
 * CLI 在 stdout 上发 `preview-frame`（每张预览图写完一条）与 `warning`（每条规格提示一次），
 * 本模块把这些行投影成面向使用者的活动流条目；前者还会带出一张可立刻展示的预览图。
 *
 * 边界：不读时间（`at` 由调用方给）、不做 I/O（图片 URL 由调用方给的 `toImageUrl`
 * 算出）、不碰任务状态与终态。因此可以直接喂一行不可信文本做单测。
 *
 * 为什么与 `render-progress.mjs` 分开：`progress` 的 `frame` 是视频帧号，单调、
 * 决定百分比；预览的 `index` 是「第几张」，两者语义不同，绝不共用消费路径。
 */
import {
  PREVIEW_FRAME_EVENT, PROGRESS_VERSION, RENDER_STAGES, WARNING_EVENT,
} from '../shared/progress-protocol.js';

export { PREVIEW_FRAME_EVENT, WARNING_EVENT };

/** 活动流保留上限：超出丢最旧，避免抽帧数量被填得很大时任务对象膨胀。 */
export const PREVIEW_ACTIVITY_LIMIT = 100;

/** 阶段事件的活动流文案：阶段名来自协议枚举，文案只在这里写一份。 */
export const STAGE_ACTIVITY_TEXT = Object.freeze({
  preparing: '准备：校验工程与预设、探测源视频帧率',
  rendering: '抽帧：按帧号逐张合成',
  finalizing: '收尾：写入 manifest.json 与产物目录',
});

const isPositiveInteger = (value) => Number.isInteger(value) && value > 0;

/**
 * 追加一条活动流条目并守住上限。
 *
 * @param {object} task 预览任务快照（原地更新）
 * @param {{ at: string, kind: string, text: string }} entry
 */
export function appendActivityEvent(task, entry) {
  if (!Array.isArray(task.events)) task.events = [];
  task.events.push(entry);
  if (task.events.length > PREVIEW_ACTIVITY_LIMIT) {
    task.events.splice(0, task.events.length - PREVIEW_ACTIVITY_LIMIT);
  }
}

/**
 * 消费一行 NDJSON，把 stage / preview-frame 投影进任务快照。
 *
 * 容忍口径与进度协议一致：非法 JSON、空行、未知 type、字段缺失或类型不对，
 * 一律只忽略该行；同一阶段重复进入不重复记条目；同一视频帧号不重复追加图片。
 *
 * @param {object} task 预览任务快照（原地更新 `events` / `images`）
 * @param {string} line 一行 stdout 文本
 * @param {{ at?: () => string, toImageUrl?: (frameIndex: number) => string }} [options]
 */
export function applyPreviewActivityToTask(task, line, { at = () => new Date().toISOString(), toImageUrl } = {}) {
  if (typeof line !== 'string') return;
  const text = line.trim();
  if (text === '') return;

  let event;
  try {
    event = JSON.parse(text);
  } catch {
    return;
  }
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return;
  if (event.version !== PROGRESS_VERSION) return;

  if (event.type === WARNING_EVENT) {
    // 规格提示只进活动流：不写 images，也不碰 progress，旧服务读到未知 type 自然跳过。
    if (typeof event.text !== 'string' || event.text.trim() === '') return;
    appendActivityEvent(task, { at: at(), kind: 'warning', text: event.text });
    return;
  }

  if (event.type === 'stage') {
    if (!RENDER_STAGES.includes(event.stage)) return;
    const last = Array.isArray(task.events) ? task.events.at(-1) : undefined;
    if (last?.kind === 'stage' && last.stage === event.stage) return;
    appendActivityEvent(task, {
      at: at(), kind: 'stage', stage: event.stage,
      text: STAGE_ACTIVITY_TEXT[event.stage] ?? event.stage,
    });
    return;
  }

  if (event.type === PREVIEW_FRAME_EVENT) {
    const { index, total, frameIndex, timeSec } = event;
    if (!isPositiveInteger(index) || !isPositiveInteger(total) || index > total) return;
    if (!Number.isInteger(frameIndex) || frameIndex < 0) return;
    if (typeof timeSec !== 'number' || !Number.isFinite(timeSec) || timeSec < 0) return;
    // 与 ADR-0009 的容忍口径一致：重复帧号整行忽略，既不追加图片也不刷活动流。
    if (Array.isArray(task.images) && task.images.some((image) => image.frameIndex === frameIndex)) return;

    appendActivityEvent(task, {
      at: at(), kind: 'frame', index, total, frameIndex, timeSec,
      text: `第 ${index}/${total} 张完成 · 帧 ${frameIndex} · ${timeSec.toFixed(3)} s`,
    });

    if (typeof toImageUrl === 'function') {
      if (!Array.isArray(task.images)) task.images = [];
      task.images.push({
        index, total, frameIndex, timeSec,
        url: toImageUrl(frameIndex),
      });
    }
  }
}
