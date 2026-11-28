/**
 * 渲染任务的暂停 / 恢复（#38 / ADR-0009「暂停与恢复」一节）。
 *
 * 口径（票 07 的实测结论，见 `docs/pause-validation-product.md`）：
 * - 对渲染进程组整体投递 `SIGSTOP` / `SIGCONT`，进程不退出、临时成片不动，恢复后从原帧继续；
 * - 信号只是「请求」，**确认组内成员真的停下 / 真的回到运行态之后才改任务状态**；
 *   确认不了就如实报错（HTTP 500），绝不谎报已暂停；
 * - 幂等写在控制面上：目标状态已是事实时只回当前快照，不重复投递信号；并发请求串行执行；
 * - 暂停只存在于服务端内存，服务重启即清空（本来也没有任务）。
 *
 * 这里刻意做成可注入依赖的工厂：真实运行时用 `proc-inspect.mjs` 的信号与状态探测，
 * 单元测试可以构造「怎么都停不下来」的组，验证失败路径确实不改状态。
 */
import { inspectGroupStates, signalGroup, sleep } from './proc-inspect.mjs';

/** 等「整组停下 / 整组恢复」的上限；票 07 实测 SIGSTOP 生效在毫秒级，1 s 足够宽裕。 */
export const PAUSE_CONFIRM_TIMEOUT_MS = 1000;

/** 确认轮询间隔：比 1 s 上限小一个数量级，既快又不会把 CPU 打满。 */
export const PAUSE_CONFIRM_INTERVAL_MS = 25;

/** 取消前「先 SIGCONT」的确认上限：只是给内核一点时间派发，等不到也照常继续取消。 */
export const CANCEL_RESUME_TIMEOUT_MS = 500;

/** 暂停 / 恢复失败的对内状态码：服务端确实没能达成请求的目标状态。 */
const FAILURE_STATUS = 500;

/** 只有运行中、且还没开始取消的任务才允许暂停 / 恢复。 */
function isControllable(task) {
  return task !== null && task.status === 'running' && task.cancelRequestedAt === undefined;
}

/** 进程组句柄是否可用：必须属于当前任务，且 pgid 是正整数。 */
function hasGroupHandle(run, task) {
  if (run === null || typeof run !== 'object') return false;
  if (!Number.isInteger(run.pgid) || run.pgid <= 0) return false;
  return run.task === undefined || run.task === task;
}

const describeMembers = (members) => members.map((item) => `${item.pid}:${item.state}`).join('、') || '（空）';

const failure = (task, message) => ({ ok: false, status: FAILURE_STATUS, task, errors: [message] });

/**
 * 创建暂停 / 恢复控制面。
 *
 * @param {{
 *   signalGroupFn?: typeof signalGroup,
 *   inspectGroupStatesFn?: typeof inspectGroupStates,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   nowFn?: () => string,
 *   confirmTimeoutMs?: number,
 *   confirmIntervalMs?: number,
 *   cancelResumeTimeoutMs?: number,
 * }} [deps]
 */
export function createRenderPause({
  signalGroupFn = signalGroup,
  inspectGroupStatesFn = inspectGroupStates,
  sleepFn = sleep,
  nowFn = () => new Date().toISOString(),
  confirmTimeoutMs = PAUSE_CONFIRM_TIMEOUT_MS,
  confirmIntervalMs = PAUSE_CONFIRM_INTERVAL_MS,
  cancelResumeTimeoutMs = CANCEL_RESUME_TIMEOUT_MS,
} = {}) {
  /**
   * 同一任务的暂停 / 恢复串行执行：多标签同时点「暂停」时，只有一个请求真正投递信号，
   * 后到者在队列里重新读到「已是暂停态」就只回快照（ADR-0009 幂等口径）。
   */
  function enqueue(run, operation) {
    const previous = run.pauseChain ?? Promise.resolve();
    const next = previous.then(operation, operation);
    // 队列只负责串行：链上留一个永不拒绝的尾，避免一次失败让后续请求全部短路。
    run.pauseChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * 轮询到「组内全部存活成员都处于停止态」。
   *
   * 僵尸进程不算：它已经不会再执行任何指令，也不响应 `SIGCONT`，把它当成「未停下」
   * 只会让一次正常的暂停被误判失败。组里一个存活成员都没有时判失败——此时没有可暂停的东西。
   */
  async function confirmStopped(pgid) {
    const deadline = Date.now() + confirmTimeoutMs;
    let last = [];
    for (;;) {
      const inspected = inspectGroupStatesFn(pgid);
      if (inspected.ok !== true) {
        return { ok: false, reason: `无法确认进程组 ${pgid} 的状态：${inspected.reason}` };
      }
      last = inspected.members;
      if (last.length === 0) {
        return { ok: false, reason: `进程组 ${pgid} 已不存在（渲染可能已经结束）` };
      }
      const alive = last.filter((item) => item.state !== 'zombie');
      if (alive.length > 0 && alive.every((item) => item.state === 'stop')) {
        return { ok: true, members: last };
      }
      if (Date.now() >= deadline) break;
      await sleepFn(confirmIntervalMs);
    }
    return {
      ok: false,
      reason: `SIGSTOP 后 ${confirmTimeoutMs} ms 内仍有成员未进入停止态：${describeMembers(last)}`,
    };
  }

  /**
   * 轮询到「组内没有成员仍处于停止态」；组已经消失视为已恢复（没有什么还在停着）。
   *
   * `timeoutMs` 允许取消前的唤醒用更短的确认预算（500 ms）：那里只是尽力唤醒，
   * 等不到就照常继续 `SIGTERM`，没必要沿用正常恢复的 1 s。
   */
  async function confirmRunning(pgid, timeoutMs = confirmTimeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let last = [];
    for (;;) {
      const inspected = inspectGroupStatesFn(pgid);
      if (inspected.ok !== true) {
        return { ok: false, reason: `无法确认进程组 ${pgid} 的状态：${inspected.reason}` };
      }
      last = inspected.members;
      if (last.length === 0) return { ok: true, groupGone: true };
      const alive = last.filter((item) => item.state !== 'zombie');
      if (alive.length === 0) return { ok: true, groupGone: false };
      if (alive.every((item) => item.state !== 'stop')) return { ok: true };
      if (Date.now() >= deadline) break;
      await sleepFn(confirmIntervalMs);
    }
    return {
      ok: false,
      reason: `SIGCONT 后 ${timeoutMs} ms 内进程组 ${pgid} 仍未恢复运行：${describeMembers(last)}`,
    };
  }

  /** 暂停：SIGSTOP → 确认全组停下 → 才落 `paused / pausedAt`。 */
  async function pause(task, run) {
    if (!isControllable(task)) return { ok: true, status: 200, task };
    if (!hasGroupHandle(run, task)) {
      return failure(task, '暂停失败：找不到当前任务的进程组记录，请人工检查是否仍有渲染进程在跑');
    }
    if (task.paused === true) return { ok: true, status: 200, task };

    return enqueue(run, async () => {
      // 排队期间任务可能已结束、开始取消或已被另一个请求暂停：重新判定，不重复投递。
      if (!isControllable(task) || task.paused === true) return { ok: true, status: 200, task };

      const { pgid } = run;
      const stopped = signalGroupFn(pgid, 'SIGSTOP');
      if (stopped.ok !== true) {
        return failure(task, `暂停失败：向进程组 ${pgid} 投递 SIGSTOP 失败（${stopped.message ?? stopped.code ?? '未知原因'}）`);
      }

      const confirmed = await confirmStopped(pgid);
      if (confirmed.ok !== true) {
        // 确认不了就尽量把组放回运行态：否则会出现「任务说没暂停、进程却停着」的僵局。
        signalGroupFn(pgid, 'SIGCONT');
        return failure(task, `暂停失败：${confirmed.reason}`);
      }

      task.paused = true;
      task.pausedAt = nowFn();
      return { ok: true, status: 200, task };
    });
  }

  /** 恢复：SIGCONT → 确认回到运行态 → 才清 `paused`、记 `resumedAt`。 */
  async function resume(task, run) {
    if (!isControllable(task)) return { ok: true, status: 200, task };
    if (!hasGroupHandle(run, task)) {
      return failure(task, '恢复失败：找不到当前任务的进程组记录，请人工检查是否仍有渲染进程在跑');
    }
    if (task.paused !== true) return { ok: true, status: 200, task };

    return enqueue(run, async () => {
      if (!isControllable(task) || task.paused !== true) return { ok: true, status: 200, task };

      const { pgid } = run;
      const continued = signalGroupFn(pgid, 'SIGCONT');
      if (continued.ok !== true) {
        return failure(task, `恢复失败：向进程组 ${pgid} 投递 SIGCONT 失败（${continued.message ?? continued.code ?? '未知原因'}）`);
      }

      const confirmed = await confirmRunning(pgid);
      if (confirmed.ok !== true) {
        return failure(task, `恢复失败：${confirmed.reason}`);
      }

      task.paused = false;
      task.resumedAt = nowFn();
      return { ok: true, status: 200, task };
    });
  }

  /**
   * 取消前释放暂停：**先 `SIGCONT` 再让取消流程投递 `SIGTERM`**。
   *
   * 停在 `T` 状态的进程收到 `SIGTERM` 只会挂起排队，直到被恢复才处理；
   * 不先唤醒，现有取消流程必然白等 3 s 升级 `SIGKILL`，丢掉 CLI 优雅清理临时文件的机会（票 07 §8.4）。
   * 这里只负责「尽量唤醒」，不改变取消的既有顺序与终态条件。
   */
  async function releaseForCancel(run) {
    const task = run?.task;
    if (task === undefined || task === null || task.paused !== true) return { resumed: false };

    // 等排队中的暂停请求落定，避免「刚 SIGSTOP 完就 SIGTERM」的顺序颠倒。
    if (typeof run.pauseChain?.then === 'function') await run.pauseChain;
    if (task.paused !== true) return { resumed: false };

    signalGroupFn(run.pgid, 'SIGCONT');
    // 等不到「已恢复」也继续取消：SIGTERM 已投递，最坏退化成原有的 3 s + SIGKILL。
    const confirmed = await confirmRunning(run.pgid, cancelResumeTimeoutMs);
    task.paused = false;
    task.resumedAt = nowFn();
    return { resumed: true, confirmed: confirmed.ok === true };
  }

  return { pause, resume, releaseForCancel };
}
