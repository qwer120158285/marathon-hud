/**
 * 编辑器渲染面板冒烟测试：Chrome headless 真实加载页面，启动真实渲染任务，
 * 检查三态文本、总体进度 + 当前阶段展示、CLI 报告保留与刷新恢复。
 *
 * 几何正确性由 editor-layout.test.mjs 覆盖；其余编辑器 UI 冒烟在
 * editor-ui-basics.test.mjs。拆文件是为了把单文件真实 Chrome 时长留在
 * `--test-timeout` 之内。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { makeVideo } from './helpers/video.mjs';

test(
  '渲染面板：目标预设来自项目，启动后先显示渲染中再显示成功、退出码与 CLI 报告',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 120000 },
  async (t) => {
    // 1 s 竖屏视频 + 同时含横屏目标预设：真实出片留出观察运行中三态与进度的窗口。
    const video = makeVideo({
      key: 'editor-render-panel-success', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
    });
    const outDir = path.join(REPO_ROOT, 'out');
    mkdirSync(outDir, { recursive: true });
    const renderOutDir = path.join(outDir, 'editor-render-out');
    mkdirSync(renderOutDir, { recursive: true });
    const finalVideo = path.join(renderOutDir, 'final.mp4');
    const target = path.join(outDir, `editor-render-${process.pid}.json`);
    const project = readValidProject();
    project.targetPresets = ['douyin-portrait', 'bilibili-landscape'];
    project.sourceVideo = { path: path.relative(outDir, video) };
    project.tcx = { path: path.relative(outDir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
    project.output = { ...project.output, path: './editor-render-out/final.mp4' };
    writeFileSync(target, JSON.stringify(project, null, 2));
    t.after(() => {
      rmSync(target, { force: true });
      rmSync(finalVideo, { force: true });
    });
    const relative = path.relative(REPO_ROOT, target);

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const panel = await evaluate(cdp, sessionId, `(() => ({
        exists: !!document.getElementById('render-panel'),
        hasPreset: !!document.getElementById('render-preset'),
        hasOut: !!document.getElementById('render-out'),
        hasStart: !!document.getElementById('render-start'),
        hasStatus: !!document.getElementById('render-status'),
        hasReport: !!document.getElementById('render-report'),
        hasProgress: !!document.getElementById('render-progress'),
        hasProgressPct: !!document.getElementById('render-progress-pct'),
        hasStage: !!document.getElementById('render-stage'),
      }))()`);
      assert.deepEqual(panel, {
        exists: true,
        hasPreset: true,
        hasOut: true,
        hasStart: true,
        hasStatus: true,
        hasReport: true,
        hasProgress: true,
        hasProgressPct: true,
        hasStage: true,
      });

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

      const presets = await evaluate(cdp, sessionId,
        `[...document.getElementById('render-preset').options].map((option) => option.value)`);
      assert.deepEqual(presets, ['douyin-portrait', 'bilibili-landscape']);
      const outDefault = await evaluate(cdp, sessionId,
        `document.getElementById('render-out').value`);
      assert.match(outDefault, /final\.mp4$/);

      // 在页面内高频采样状态与进度文本：渲染中只持续几秒，CDP 轮询可能刚好错过。
      await evaluate(cdp, sessionId, `(() => {
        window.__renderStatusLog = [];
        window.__renderProgressLog = [];
        window.__renderStatusTimer = setInterval(() => {
          const text = document.getElementById('render-status').textContent;
          if (window.__renderStatusLog.at(-1) !== text) window.__renderStatusLog.push(text);
          const box = document.getElementById('render-progress');
          const pct = document.getElementById('render-progress-pct').textContent;
          const stage = document.getElementById('render-stage').textContent;
          const last = window.__renderProgressLog.at(-1);
          if (box.hidden) {
            if (last?.hidden !== true) window.__renderProgressLog.push({ hidden: true, pct, stage });
          } else if (last?.hidden !== false || last.pct !== pct || last.stage !== stage) {
            window.__renderProgressLog.push({ hidden: false, pct, stage });
          }
        }, 30);
        return true;
      })()`);

      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('render-preset').value = 'douyin-portrait';
        document.getElementById('render-out').value = './editor-render-out/final.mp4';
        document.getElementById('render-start').click();
        return true;
      })()`);

      const snapshot = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          status: document.getElementById('render-status').textContent,
          errors: document.getElementById('render-errors').textContent,
          report: document.getElementById('render-report').textContent,
          statusLog: window.__renderStatusLog,
          progress: {
            hidden: document.getElementById('render-progress').hidden,
            pct: document.getElementById('render-progress-pct').textContent,
            stage: document.getElementById('render-stage').textContent,
          },
          progressLog: window.__renderProgressLog,
          panelText: document.getElementById('render-panel').textContent,
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => /成功/.test(value?.status ?? ''),
        '任务走到成功态',
      );
      assert.ok(
        snapshot.statusLog.some((text) => /渲染中/.test(text)),
        `未观察到渲染中状态：${JSON.stringify(snapshot.statusLog)}`,
      );
      assert.match(snapshot.status, /退出码 0/);
      assert.match(snapshot.report, /成片/);
      assert.match(snapshot.report, /帧数/);
      assert.equal(snapshot.consoleErrors, '0');

      // 面板只展示「总体进度 + 当前阶段」两项，成功终态为 100% / 完成。
      assert.equal(snapshot.progress.hidden, false, '有任务时进度区必须可见');
      assert.match(snapshot.progress.pct, /^总体进度 100%$/);
      assert.match(snapshot.progress.stage, /^当前阶段：完成$/);

      const progressEntries = snapshot.progressLog.filter((entry) => entry.hidden === false);
      assert.ok(progressEntries.length > 0, '采样期间应至少看到一次进度区内容');
      let previousPct = -1;
      for (const entry of progressEntries) {
        assert.match(entry.pct, /^总体进度 \d+%$/, `进度文案格式不符：${entry.pct}`);
        assert.match(
          entry.stage,
          /^当前阶段：(HUD 帧生成|FFmpeg 编码|完成)$/,
          `阶段文案必须是三阶段之一：${entry.stage}`,
        );
        const pct = Number(entry.pct.match(/(\d+)%/)[1]);
        assert.ok(pct >= previousPct, `已显示进度不得倒退：${previousPct} → ${pct}`);
        assert.ok(pct < 100 || /完成/.test(entry.stage), `未完成前不得显示 100%：${entry.pct}`);
        previousPct = pct;
      }
      // 只显示总体百分比：HUD / FFmpeg 分项百分比不得出现在面板里。
      assert.doesNotMatch(
        snapshot.panelText,
        /(HUD\s*帧生成|FFmpeg\s*编码)[^\n]{0,8}\d+\s*%/,
        `面板不得展示分项百分比：${snapshot.panelText}`,
      );

      // 越界输出：没有新任务启动，界面显示明确原因，上一次报告仍保留。
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('render-out').value = '../../../../../../../../tmp/escape.mp4';
        document.getElementById('render-start').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        `document.getElementById('render-errors').textContent`,
        (value) => /越界/.test(value ?? ''),
        '越界原因可见',
      );
      const afterReject = await evaluate(cdp, sessionId, `(() => ({
        status: document.getElementById('render-status').textContent,
        report: document.getElementById('render-report').textContent,
        consoleErrors: document.body.dataset.consoleErrors,
      }))()`);
      assert.match(afterReject.status, /成功/);
      assert.match(afterReject.report, /成片/);
      assert.equal(afterReject.consoleErrors, '0');
    });
  },
);

test(
  '页面刷新后仍从服务端恢复渲染任务：三态与 CLI 报告不会丢失',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 120000 },
  async (t) => {
    const video = makeVideo({
      key: 'editor-render-reload', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
    });
    const outDir = path.join(REPO_ROOT, 'out');
    mkdirSync(outDir, { recursive: true });
    const renderOutDir = path.join(outDir, 'editor-reload-out');
    mkdirSync(renderOutDir, { recursive: true });
    const finalVideo = path.join(renderOutDir, 'final.mp4');
    const target = path.join(outDir, `editor-reload-${process.pid}.json`);
    const project = readValidProject();
    project.targetPresets = ['douyin-portrait'];
    project.sourceVideo = { path: path.relative(outDir, video) };
    project.tcx = { path: path.relative(outDir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
    project.output = { ...project.output, path: './editor-reload-out/final.mp4' };
    writeFileSync(target, JSON.stringify(project, null, 2));
    t.after(() => {
      rmSync(target, { force: true });
      rmSync(finalVideo, { force: true });
    });
    const relative = path.relative(REPO_ROOT, target);

    await withEditorPage(t, async ({ cdp, sessionId, url }) => {
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('project-path').value = ${JSON.stringify(relative)};
        document.getElementById('load').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("project-meta").textContent',
        (value) => typeof value === 'string' && value.includes(relative),
        '刷新用例载入项目',
      );

      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('render-preset').value = 'douyin-portrait';
        document.getElementById('render-out').value = './editor-reload-out/final.mp4';
        document.getElementById('render-start').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("render-status").textContent',
        (value) => /渲染中/.test(value ?? ''),
        '渲染任务已启动',
      );

      // 刷新会重建整个页面状态；只有服务端内存里还留着任务。
      await cdp.send('Page.navigate', { url: `${url}/` }, sessionId);
      await waitFor(
        cdp,
        sessionId,
        'document.body.dataset.editorReady',
        (value) => value === 'true',
        '刷新后编辑器就绪',
      );

      const restored = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          status: document.getElementById('render-status').textContent,
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => /渲染中|成功|失败/.test(value?.status ?? ''),
        '刷新后任务状态可见',
      );
      assert.doesNotMatch(restored.status, /尚未启动/);
      assert.equal(restored.consoleErrors, '0');

      // 刷新时无论任务仍在运行还是已结束，都应推进到终态并带回 CLI 报告。
      const finished = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          status: document.getElementById('render-status').textContent,
          report: document.getElementById('render-report').textContent,
        }))()`,
        (value) => /成功|失败/.test(value?.status ?? ''),
        '刷新后任务推进到终态',
      );
      assert.match(finished.status, /成功/);
      assert.match(finished.report, /成片/);
    });
  },
);

