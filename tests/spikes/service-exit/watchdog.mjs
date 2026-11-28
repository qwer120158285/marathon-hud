/**
 * 独立验证用：候选 A「CLI 内父进程存活监视」原型。不属于产品代码。
 *
 * 通过 `NODE_OPTIONS=--import <本文件>` 注入到真实 `cli/render.mjs` 进程，
 * 不修改 CLI 源码，也不依赖 Node 的 exit 钩子——服务被 SIGKILL 时钩子根本不会执行。
 *
 * 前提：CLI 由服务以 `spawn(..., { detached: true })` 启动，自己是进程组组长，
 * 组内还有它 spawn 的 FFmpeg。看门狗只碰 -PGID，不碰单个 pid。
 */
import { writeFileSync } from 'node:fs';

const ORIGINAL_PPID = process.ppid;
const SELF_PID = process.pid;
const REPORT = process.env.SPIKE_WATCHDOG_REPORT ?? '';
const INTERVAL_MS = Number(process.env.SPIKE_WATCHDOG_INTERVAL_MS ?? 200);

/**
 * 只在自己是进程组组长时启用整组杀。
 *
 * Node 没有 getpgid：`kill(-pid, 0)` 成功当且仅当存在 pgid === 本进程 pid 的进程组，
 * 而进程组 id 就是组长 pid；pid 唯一，所以该组只可能是「本进程当组长」的组。
 * 若 CLI 被误用在不 detached 的形态（组长是服务/终端），这里会失败 → 跳过，绝不错杀。
 */
function isGroupLeader() {
  try {
    process.kill(-SELF_PID, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const leader = isGroupLeader();

if (!leader) {
  if (REPORT !== '') {
    writeFileSync(REPORT, `${JSON.stringify({
      fired: false,
      skipped: true,
      reason: '当前进程不是进程组组长，拒绝启用整组杀（说明启动时没带 detached:true）',
    }, null, 2)}\n`);
  }
} else {
  let fired = false;

  // 先落一次「已武装」记录：正常跑完的对照场景靠它证明看门狗确实加载过且没有误触。
  if (REPORT !== '') {
    writeFileSync(REPORT, `${JSON.stringify({
      armed: true,
      fired: false,
      pgid: SELF_PID,
      originalPpid: ORIGINAL_PPID,
      intervalMs: INTERVAL_MS,
      armedAt: new Date().toISOString(),
    }, null, 2)}\n`);
  }

  function parentGone() {
    if (process.ppid !== ORIGINAL_PPID) return true;
    try {
      process.kill(ORIGINAL_PPID, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  }

  const timer = setInterval(() => {
    if (fired || !parentGone()) return;
    fired = true;
    clearInterval(timer);
    // 先落盘再自杀：SIGKILL 自己之后没有任何代码还会执行。
    if (REPORT !== '') {
      writeFileSync(REPORT, `${JSON.stringify({
        fired: true,
        detectedAt: new Date().toISOString(),
        originalPpid: ORIGINAL_PPID,
        pgid: SELF_PID,
        detectedAfterUptimeMs: Math.round(process.uptime() * 1000),
      }, null, 2)}\n`);
    }
    try {
      process.kill(-SELF_PID, 'SIGKILL');
    } catch {
      // 组已经空了，忽略。
    }
  }, INTERVAL_MS);
  // 看门狗不延长 CLI 的生命周期：帧循环结束时 CLI 该退就退。
  timer.unref?.();
}
