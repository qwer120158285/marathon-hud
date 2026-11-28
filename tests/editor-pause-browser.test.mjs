/**
 * 编辑器渲染面板的暂停 / 恢复按钮（#38）。
 *
 * 接缝：真实 Chrome headless + 进程内服务 + 真实 CLI。只断言页面可见事实：
 * 按钮文案是否随服务端 `paused` 变化、状态区是否显示暂停时刻、暂停期间百分比是否冻结。
 * 暂停的真实性（进程组状态、成片一致性）由 `render-pause.test.mjs` 在 HTTP 接缝上负责。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { chrome, delay, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { makeVideo } from './helpers/video.mjs';

/** 页面侧长等待：并行跑全量时出片可能被拖慢，15 s 的默认窗口不够。 */
async function waitText(cdp, sessionId, expression, predicate, label, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  while (Date.now() < deadline) {
    value = await evaluate(cdp, sessionId, expression);
    if (predicate(value)) return value;
    await delay(100);
  }
  throw new Error(`${label} 等待超时，最后取值：${JSON.stringify(value)}`);
}

test(
  '渲染面板：暂停按钮冻结进度、文案变为恢复渲染，恢复后继续到成功',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 240000 },
  async (t) => {
    // 6 s 竖屏视频：渲染窗口足够长，暂停期间能稳定采样两次状态文本。
    const video = makeVideo({
      key: 'editor-render-pause', width: 1080, height: 1920, seconds: 6, color: '0x2E8B57',
    });
    const outDir = path.join(REPO_ROOT, 'out');
    mkdirSync(outDir, { recursive: true });
    const renderOutDir = path.join(outDir, 'editor-pause-out');
    mkdirSync(renderOutDir, { recursive: true });
    const finalVideo = path.join(renderOutDir, 'final.mp4');
    const target = path.join(outDir, `editor-pause-${process.pid}.json`);
    const project = readValidProject();
    project.targetPresets = ['douyin-portrait'];
    project.sourceVideo = { path: path.relative(outDir, video) };
    project.tcx = { path: path.relative(outDir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
    project.output = { ...project.output, path: './editor-pause-out/final.mp4' };
    writeFileSync(target, JSON.stringify(project, null, 2));
    t.after(() => {
      rmSync(target, { force: true });
      rmSync(finalVideo, { force: true });
    });
    const relative = path.relative(REPO_ROOT, target);

    await withEditorPage(t, async ({ cdp, sessionId, url }) => {
      try {
        await evaluate(cdp, sessionId, `(() => {
          const input = document.getElementById('project-path');
          input.value = ${JSON.stringify(relative)};
          document.getElementById('load').click();
          return true;
        })()`);
        await waitFor(
          cdp,
          sessionId,
          'document.getElementById("project-meta").textContent',
          (value) => typeof value === 'string' && value.includes(relative),
          '渲染面板载入临时项目',
        );

        await evaluate(cdp, sessionId, `(() => {
          document.getElementById('render-preset').value = 'douyin-portrait';
          document.getElementById('render-out').value = './editor-pause-out/final.mp4';
          document.getElementById('render-start').click();
          return true;
        })()`);

        // 等运行中且按钮出现（取消入口与暂停入口都只在 running 时显示）。
        await waitFor(
          cdp,
          sessionId,
          `(() => ({
            status: document.getElementById('render-status').textContent,
            pauseHidden: document.getElementById('render-pause').hidden,
            pauseText: document.getElementById('render-pause').textContent,
          }))()`,
          (value) => value?.pauseHidden === false && /渲染中 \d+%/.test(value?.status ?? ''),
          '渲染中的暂停按钮出现',
        );

        await evaluate(cdp, sessionId, `(() => {
          document.getElementById('render-pause').click();
          return true;
        })()`);

        const paused = await waitText(
          cdp,
          sessionId,
          `(() => ({
            status: document.getElementById('render-status').textContent,
            pauseText: document.getElementById('render-pause').textContent,
            paused: document.getElementById('render-pause').dataset.paused,
          }))()`,
          (value) => value?.paused === 'true',
          '按钮变为恢复渲染',
        );
        assert.match(paused.status, /已暂停（可恢复）/);
        assert.match(paused.status, /暂停于 \d{1,2}:\d{2}:\d{2}/);
        assert.equal(paused.pauseText, '恢复渲染');

        // 1.5 s 后再采一次：百分比与文案完全不变（进度真的冻结，界面也不必改文案）。
        await delay(1500);
        const stillPaused = await evaluate(cdp, sessionId, `(() => ({
          status: document.getElementById('render-status').textContent,
          percent: document.getElementById('render-status').textContent.match(/停在 (\\d+)%/)?.[1] ?? null,
        }))()`);
        assert.match(stillPaused.status, /已暂停（可恢复）/);
        assert.equal(stillPaused.percent, paused.status.match(/停在 (\d+)%/)?.[1] ?? null);
        assert.doesNotMatch(stillPaused.status, /失败/);

        await evaluate(cdp, sessionId, `(() => {
          document.getElementById('render-pause').click();
          return true;
        })()`);

        const finished = await waitText(
          cdp,
          sessionId,
          'document.getElementById("render-status").textContent',
          (value) => /成功 100%/.test(value ?? ''),
          '恢复后任务成功',
        );
        assert.match(finished, /退出码 0/);
        const consoleErrors = await evaluate(cdp, sessionId, 'document.body.dataset.consoleErrors');
        assert.equal(consoleErrors, '0');
      } finally {
        // 断言失败时兜底恢复暂停：停在 T 状态的渲染组会挂住测试进程，且掩盖真正的失败原因。
        try {
          await fetch(`${url}/api/render/resume`, { method: 'POST' });
        } catch {
          // 服务已随页面关闭时忽略。
        }
      }
    });
  },
);
