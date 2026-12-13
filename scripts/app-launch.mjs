/**
 * 桌面图标的启动逻辑（`马拉松 HUD.app/Contents/MacOS/launch` 最终 exec 到这里）。
 *
 * 这里承担三件事，且只有这三件：
 * 1) 单实例：8787 上如果已经是本程序，直接打开浏览器，不重复起服务；
 * 2) 端口回退：8787 被别的程序占用时依次试 8788…，不把用户挡在门外；
 * 3) 收尾：页面「退出」按钮发出 `shutdown-requested`，或系统发来 TERM/INT/HUP 时，
 *    走 `server.shutdown()` 把渲染 / 预览进程组一起收走，再退出进程。
 *
 * 不复制任何服务端逻辑，全部复用 editor/serve.mjs。
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../editor/serve.mjs';

const APP_ID = 'marathon-hud';
const HOST = '127.0.0.1';
const FIRST_PORT = Number(process.env.HUD_PORT ?? 8787);
const PORT_ATTEMPTS = 10;

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (...parts) => console.log(`[${stamp()}]`, ...parts);

/**
 * 启动自检：宿主自带的受管 node 把 `fs` 挂在 broker 通道上，离开宿主会话后
 * `createReadStream` 会同步抛错 —— 症状是 /api/ping 正常、页面却整片空白。
 * 与其让用户对着白屏猜，不如启动时就说清楚。
 */
function assertReadableFs() {
  try {
    createReadStream(path.join(REPO_ROOT, 'package.json')).destroy();
  } catch (error) {
    throw new Error(
      `当前 Node 运行时读不了仓库文件（${process.execPath}）：${error.message}。`
      + '请改用系统安装的 Node.js 启动。',
    );
  }
}

/**
 * 问端口上的服务「你是谁」。
 * 老版本没有 /api/ping，会返回 404 → 当作「不是本程序」处理，走端口回退。
 */
async function probe(port) {
  try {
    const response = await fetch(`http://${HOST}:${port}/api/ping`, {
      signal: AbortSignal.timeout(700),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.app === APP_ID ? body : null;
  } catch {
    return null;
  }
}

function openInBrowser(url) {
  // detached + unref：`open` 与浏览器都不该成为本进程的子进程，否则退出时会被牵连。
  spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
}

async function main() {
  log(`node ${process.version}（${process.execPath}）`);
  assertReadableFs();

  const existing = await probe(FIRST_PORT);
  if (existing !== null) {
    const port = existing.port ?? FIRST_PORT;
    log(`已有实例在跑（pid ${existing.pid}），直接打开页面`);
    openInBrowser(`http://${HOST}:${port}/`);
    return;
  }

  let handle = null;
  let lastError = null;
  for (let index = 0; index < PORT_ATTEMPTS; index += 1) {
    const port = FIRST_PORT + index;
    try {
      handle = await startEditorServer({ port, host: HOST });
      break;
    } catch (error) {
      lastError = error;
      if (error.code !== 'EADDRINUSE') throw error;
      log(`端口 ${port} 已被占用，试下一个`);
    }
  }
  if (handle === null) {
    throw new Error(`从 ${FIRST_PORT} 起连续 ${PORT_ATTEMPTS} 个端口都不可用：${lastError?.message ?? '未知原因'}`);
  }

  log(`服务已监听 ${handle.url}（pid ${process.pid}）`);

  let closing = false;
  const shutdown = async (reason) => {
    if (closing) return;
    closing = true;
    log(`收到关闭请求（${reason}）`);
    try {
      const stopped = await handle.shutdown();
      for (const item of stopped) {
        log(`已终止 ${item.kind} 进程组 ${item.pgid}${item.forced ? '（SIGKILL）' : ''}`);
      }
    } catch (error) {
      log(`关闭时出错：${error.message}`);
    }
    log('已退出');
    process.exit(0);
  };

  handle.server.on('shutdown-requested', () => { shutdown('页面退出按钮'); });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { shutdown(signal); });
  }

  openInBrowser(`${handle.url}/`);
  log('已在浏览器打开编辑器');
}

main().catch((error) => {
  log(`启动失败：${error.message}`);
  process.exit(1);
});
