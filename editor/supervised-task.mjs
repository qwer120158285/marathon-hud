/**
 * 受监管子进程的公共骨架（#35 / #36 / #38 / #42）：行缓冲解析 + 终态字段拼装。
 *
 * 为什么单独成模块：`editor/serve.mjs` 的 `launchRender` 与 `launchPreview` 共用同一套
 * 「spawn detached → 按行喂进度 → 收 stderr → 终态落定」形状，但此前各写一遍，已经出现分叉
 * （预览的 settle 不处理 `cancelRequestedAt`）。这里把两段**纯逻辑**抽出来，两个 launch 只保留
 * 各自的差异：任务字段、记录字段、终态能力（能否取消 / 暂停）。
 *
 * 边界：本模块不做 I/O、不碰 child 对象、不读时间（`finishedAt` 由调用方给），因此可以单测；
 * 进程生命周期仍由 `editor/serve.mjs` 持有。
 */
import { applyProgressLine, settleProgress } from './render-progress.mjs';

/** 任务快照里保留的 stderr 尾部长度：够看清「为什么停的」，又不会把整段日志塞进 HTTP 响应。 */
export const STDERR_TAIL_CHARS = 4000;

/**
 * 按行切分 stdout：跨 chunk 的半行留在缓冲区，进程结束时 `flush()` 再尝试消费最后一行。
 *
 * 只负责切行，不看内容——非法 JSON、未知 type 都由 `render-progress.mjs` 忽略。
 *
 * @param {(line: string) => void} onLine 每收到完整一行调用一次（不含换行符）
 * @returns {{ push(chunk: string): void, flush(): void }}
 */
export function createLineBuffer(onLine) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        onLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    },
    flush() {
      if (buffer.trim() === '') {
        buffer = '';
        return;
      }
      const rest = buffer;
      buffer = '';
      onLine(rest);
    },
  };
}

/**
 * 消费一行 NDJSON，只覆盖协议负责的三个字段（阶段、进度、报告），不碰任务状态。
 *
 * 渲染与预览共用：两者的进度语义完全相同，差异只在终态能力上。
 *
 * @param {object} task 任务快照（原地更新）
 * @param {string} line 一行文本
 */
export function applyProgressToTask(task, line) {
  const next = applyProgressLine(task, line);
  task.stage = next.stage;
  task.progress = next.progress;
  task.report = next.report;
}

/**
 * 子进程退出（或启动失败）时立刻要落到快照上的客观事实。
 *
 * 只写「已经发生的事实」：退出码、结束时刻、日志尾部，以及暂停态复位（进程都没了，
 * 就不可能还在停着；`pausedAt` / `resumedAt` 作为历史保留）。
 * **不写 status / error / report / lastProgress**——终态与「最后进度副本」由调用方按各自能力
 * 落定（预览任务本来就没有 `lastProgress` 字段，不能因为共用骨架就凭空长出来）。
 *
 * @param {object} task 任务快照（原地更新）
 * @param {{ exitCode: number|null, stderr: string, finishedAt?: string }} facts
 * @returns {string} 本次落定的 `finishedAt`
 */
export function captureExitFacts(task, { exitCode, stderr, finishedAt }) {
  const finished = finishedAt ?? new Date().toISOString();
  task.exitCode = exitCode;
  task.finishedAt = finished;
  task.logs = stderr.trim().slice(-STDERR_TAIL_CHARS);
  // 预览任务没有暂停能力，快照里也就没有 paused 字段：只复位本来就存在的字段，不凭空新增。
  if (Object.hasOwn(task, 'paused')) task.paused = false;
  return finished;
}

/**
 * 记下「最后一帧进度」副本：只有正式渲染有这个概念（取消 / 失败后仍要能说明停在哪）。
 *
 * @param {object} task 任务快照（原地更新）
 */
export function snapshotLastProgress(task) {
  task.lastProgress = { ...task.progress };
}

/**
 * 失败输出吸收：百分比按失败落定（绝不补到 100），stderr 全文并进报告。
 *
 * 单独成函数是因为「取消进行中」的终态也要吸收这两项，但不能改 status / error
 * （取消的终态只能由取消流程在确认进程组退出与清理完成后落定，ADR-0009 取消一节）。
 *
 * @param {object} task 任务快照（原地更新）
 * @param {string} stderr
 */
export function absorbFailureOutput(task, stderr) {
  task.progress = settleProgress(task, 'failure').progress;
  task.report = [task.report, stderr.trim()].filter(Boolean).join('\n');
}

/**
 * 终态落定的公共前缀：收尾缓冲区、写退出事实、（渲染 / 转码）记最后进度副本。
 *
 * 取消进行中只吸收输出，绝不改 status——终态只能由取消流程在确认进程组退出、
 * 清理完成后落定（ADR-0009 取消一节）。三个任务（渲染 / 预览 / 转码）共用这一段，
 * 各自的差异只留在 `onSuccess` 与记录字段里，避免三份 settle 各长一套规则。
 *
 * @param {object} task
 * @param {{ lines: { flush(): void }, stderr: string, exitCode: number|null,
 *           snapshotProgress?: boolean }} facts
 * @returns {{ canceled: boolean, finishedAt: string }}
 */
export function beginTaskSettlement(task, {
  lines, stderr, exitCode, snapshotProgress = true,
}) {
  // 进程退出时可能留下没有换行的最后一行；是合法 JSON 就会被应用，否则被忽略。
  lines.flush();
  const finishedAt = captureExitFacts(task, { exitCode, stderr });
  if (snapshotProgress) snapshotLastProgress(task);
  if (task.cancelRequestedAt !== undefined) {
    absorbFailureOutput(task, stderr);
    return { canceled: true, finishedAt };
  }
  return { canceled: false, finishedAt };
}

/**
 * 成功终态：百分比 100 只在这里落定（CLI 已确认成片 / 派生物就绪）。
 * 调用方在这之前完成自己要读的产物（预览的 manifest），失败就不要调用。
 */
export function settleTaskSuccess(task) {
  task.progress = settleProgress(task, 'success').progress;
  task.status = 'success';
}

/**
 * 失败终态：`settleFailure` 的窄名别名，让三个 settle 的公共骨架读起来是同一条线。
 * @param {object} task
 * @param {{ stderr: string, fallbackError?: string, exitCode: number|null, cliLabel: string }} facts
 */
export function settleTaskFailure(task, facts) {
  settleFailure(task, facts);
}

/**
 * 失败终态：在 `absorbFailureOutput` 之上补 status 与可诊断的 error。
 *
 * 错误文案优先用调用方给的自述（例如启动失败），其次 stderr 全文，最后才是退出码兜底，
 * 保证任何失败都能解释「为什么停的」。
 *
 * @param {object} task 任务快照（原地更新）
 * @param {{ stderr: string, fallbackError?: string, exitCode: number|null, cliLabel: string }} facts
 */
export function settleFailure(task, { stderr, fallbackError, exitCode, cliLabel }) {
  absorbFailureOutput(task, stderr);
  task.status = 'failure';
  task.error = fallbackError || stderr.trim() || `${cliLabel} 以退出码 ${exitCode} 结束`;
}
