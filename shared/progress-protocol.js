/**
 * CLI 进度协议的共享常量（#35 / ADR-0009）。
 *
 * 为什么单独成模块：发射端（`cli/progress.mjs`）与消费端（`editor/render-progress.mjs`）
 * 必须对「版本号」与「阶段枚举」有同一个定义。过去两处各写一份、只靠注释「对齐」，
 * 改协议时漏改一侧不会被任何测试发现。这里放纯常量、不依赖 Node 或 DOM，两端直接 import。
 *
 * 只放形状里的**枚举值**，不放状态机与文案：阶段顺序、版本号属于协议本身，
 * 消费端的容忍规则（非法行忽略、帧号单调）仍住在消费者里。
 */

/** 协议版本；事件结构有不兼容变更时递增（发射与消费必须同时改这一处）。 */
export const PROGRESS_VERSION = 1;

/**
 * 三阶段的固定顺序与边界：准备 → 渲染 → 收尾。
 *
 * 只有 `rendering` 有真实百分比；其余阶段只显示阶段名与已用时间。
 * 顺序即「只允许前进」的判据，消费端用下标比较。
 */
export const RENDER_STAGES = Object.freeze(['preparing', 'rendering', 'finalizing']);

/**
 * 抽帧预览的逐张完成事件类型（ADR-0013）。
 *
 * 刻意不复用 `progress`：后者的 `frame` 语义是「视频帧号」，而预览关心的是
 * 「第几张 / 共几张」。两种含义塞进同一个 type 会让服务端把「第 3 张预览图」
 * 误读成「视频第 3 帧」。
 */
export const PREVIEW_FRAME_EVENT = 'preview-frame';

/**
 * 规格提示事件（spec #48 / ADR-0022）：文案来自校验结论，给活动流看。
 *
 * 刻意不复用 `progress`：`progress.frame/totalFrames` 是视频帧号，驱动百分比；
 * 提示既没有帧号也没有百分比，把它塞进 `progress` 会让服务端凭空造出帧进度。
 * 也刻意不复用 `preview-frame`：提示不对应任何一张预览图。
 */
export const WARNING_EVENT = 'warning';
