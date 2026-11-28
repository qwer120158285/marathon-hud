/**
 * CLI 的受管启动协议（#36 / ADR-0008）：启动信号 + 父进程存活看门狗。
 *
 * 两件事都只在 `--supervised` 下启用，正常命令行用法（人在终端里跑）行为与以前完全一致：
 *
 * 1. **启动信号**：CLI 先等 stdin 的一行再开始校验与渲染。编辑器服务在写完
 *    `out/.render-state/runs/<runId>.json` 之后才写这一行，所以「监管记录先于第一帧」是硬保证；
 *    服务在放行前死掉时 stdin 直接 EOF，CLI 什么都不做就退出（不会留下无人知晓的孤儿渲染）。
 *
 * 2. **看门狗**：每 200 ms 检查父进程是否还在。服务被 SIGKILL 时任何进程内退出钩子都不会执行，
 *    只有仍然活着的子进程能观察到这件事。发现父进程消失后先自证「本进程是进程组组长」，
 *    再 `SIGKILL` 整个进程组（连同 FFmpeg）；不是组长时**不投递任何整组信号**，避免误杀别人的组。
 */

/** 看门狗轮询周期：与 docs/service-supervision.md §5.1 的「≤ 1 s 整组消失」预算对齐。 */
export const WATCHDOG_INTERVAL_MS = 200;

/**
 * 等待启动信号（stdin 的一行）。
 *
 * 输入流结束而没有收到任何内容 → 不开始渲染。宁可什么都不做，也不要在没人记录的情况下出片。
 *
 * @param {{ stdin?: NodeJS.ReadableStream }} [options]
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export function awaitStartSignal({ stdin = process.stdin } = {}) {
  return new Promise((resolve) => {
    if (stdin.readableEnded === true || stdin.destroyed === true) {
      resolve({ ok: false, reason: 'stdin 已关闭，没有收到启动信号' });
      return;
    }

    let buffer = '';
    const done = (result) => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      if (typeof stdin.pause === 'function') stdin.pause();
      resolve(result);
    };
    const onData = (chunk) => {
      buffer += chunk;
      if (buffer.includes('\n')) done({ ok: true });
    };
    const onEnd = () => {
      done(buffer.trim() === ''
        ? { ok: false, reason: 'stdin 已关闭且没有收到启动信号' }
        : { ok: true });
    };
    const onError = (error) => {
      done({ ok: false, reason: `读取启动信号失败：${error.message}` });
    };

    // 二进制流也接受：只看有没有换行，不解释内容。
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    if (typeof stdin.resume === 'function') stdin.resume();
  });
}

/**
 * 本进程是否是进程组组长。
 *
 * Node 没有 getpgid：`kill(-pid, 0)` 成功当且仅当存在 pgid === 本进程 pid 的进程组，
 * 而进程组 id 就是组长 pid、pid 唯一，所以成功即代表「组长就是本进程」。
 */
export function isGroupLeader(pid = process.pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * 启动父进程存活看门狗。
 *
 * 返回 `{ armed, reason?, stop() }`：不是组长时 `armed: false` 且**不会**投递任何信号；
 * 正常渲染结束时应调用 `stop()`，避免定时器拖住进程退出（定时器本身也 unref 了）。
 *
 * @param {{ intervalMs?: number, log?: (message: string) => void }} [options]
 */
export function startParentWatchdog({
  intervalMs = WATCHDOG_INTERVAL_MS,
  log = (message) => { process.stderr.write(`${message}\n`); },
} = {}) {
  if (!isGroupLeader()) {
    return {
      armed: false,
      reason: '当前进程不是进程组组长（启动时没有 detached:true），拒绝投递整组信号',
      stop() {},
    };
  }

  const originalPpid = process.ppid;
  let fired = false;
  let stopped = false;

  const parentGone = () => {
    // 被 launchd 收养后 ppid 会变成 1，比 kill(ppid, 0) 更早暴露「父进程已死」。
    if (process.ppid !== originalPpid) return true;
    try {
      process.kill(originalPpid, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  };

  const timer = setInterval(() => {
    if (fired || stopped || !parentGone()) return;
    fired = true;
    clearInterval(timer);
    // SIGKILL 自己之后不会再有代码执行：先留诊断（服务已死，没人能落报告）。
    log(`提示：父进程 ${originalPpid} 已退出，整组终止渲染（pgid=${process.pid}）`);
    try {
      process.kill(-process.pid, 'SIGKILL');
    } catch {
      // 组已经空了，忽略。
    }
  }, intervalMs);
  timer.unref?.();

  return {
    armed: true,
    pgid: process.pid,
    originalPpid,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
