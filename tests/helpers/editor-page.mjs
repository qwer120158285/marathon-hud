/**
 * 编辑器浏览器冒烟测试的共享接缝：进程内本地服务 + headless Chrome。
 *
 * editor-browser.test.mjs 与 asset-probe.test.mjs 共用同一套页面驱动，
 * 避免两边各自维护一份 CDP 轮询与清理逻辑。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { REPO_ROOT, startEditorServer } from '../../editor/serve.mjs';
import { findChrome, launchChrome } from '../golden-browser.mjs';

export const chrome = findChrome();

export const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 在页面里执行表达式并取回可序列化结果。 */
export async function evaluate(cdp, sessionId, expression) {
  const { result } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
  return result?.value;
}

/**
 * 轮询页面状态，直到条件满足或超时。
 *
 * 预算 45 s 而不是 15 s：`node --test` 会并行跑多个浏览器用例，同机还有 ffmpeg 出片，
 * 一段 3 s 素材在满载时可能跑到 15 s 以上。等待预算只影响失败发现得早或晚，不放宽任何断言。
 */
export async function waitFor(cdp, sessionId, expression, predicate, label) {
  const deadline = Date.now() + 45000;
  let value;
  while (Date.now() < deadline) {
    value = await evaluate(cdp, sessionId, expression);
    if (predicate(value)) return value;
    await delay(100);
  }
  throw new Error(`${label} 等待超时，最后取值：${JSON.stringify(value)}`);
}

/** 关闭 Chrome，并等进程真正退出后再删临时 profile，避免与 Chrome 的写入抢文件。 */
async function stopChrome({ child, cdp, socket }) {
  try {
    await cdp.send('Browser.close');
  } catch {
    // 浏览器已退出时忽略。
  }
  socket.close();

  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGKILL');
  });
}

/** 打开页面、等就绪信号，然后把页面交给回调。 */
export async function withEditorPage(t, run) {
  const handle = await startEditorServer({ root: REPO_ROOT });
  t.after(() => handle.close());

  const profileDir = mkdtempSync(path.join(tmpdir(), 'hud-editor-chrome-'));
  const { child, cdp, socket } = await launchChrome({ chrome, profileDir });
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    await cdp.send('Page.navigate', { url: `${handle.url}/` }, sessionId);

    await waitFor(
      cdp,
      sessionId,
      'document.body.dataset.editorReady',
      (value) => value === 'true',
      '编辑器就绪信号',
    );

    return await run({ cdp, sessionId, url: handle.url });
  } finally {
    await stopChrome({ child, cdp, socket });
    // 临时 Chrome profile 的清理是尽力而为：受限沙箱可能拒绝成批删除（例如对单轮
    // 删除数量设阈值），清理失败不应把已经通过的用例判为失败，也不该掩盖断言本身。
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // 遗留的临时目录交给系统清理。
    }
  }
}
