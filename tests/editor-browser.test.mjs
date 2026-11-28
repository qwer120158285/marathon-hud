/**
 * 编辑器渲染面板冒烟测试：Chrome headless 真实加载页面，启动真实渲染任务，
 * 检查状态区文案（阶段 + 渲染阶段百分比 + 已用时间）、CLI 报告保留与刷新恢复。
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
    // 5 s 竖屏视频 + 同时含横屏目标预设：真实出片留出观察运行中三态与进度的窗口。
    // 1 s 素材只有 30 帧，渲染阶段常常短于面板 1 s 的轮询间隔，会让「渲染中」整段被跳过
    // （并行跑测试时尤其明显）；5 s 素材把渲染阶段拉到 2 s 以上，采样才有稳定余量。
    const video = makeVideo({
      key: 'editor-render-panel-success', width: 1080, height: 1920, seconds: 5, color: '0x2E8B57',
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
        // 合并后状态区只有一个 #render-status（阶段 + 渲染阶段百分比 + 已用时间），
        // 另有暂停 / 取消两个动作入口；不再有独立的进度区。
        hasPause: !!document.getElementById('render-pause'),
        hasCancel: !!document.getElementById('render-cancel'),
      }))()`);
      assert.deepEqual(panel, {
        exists: true,
        hasPreset: true,
        hasOut: true,
        hasStart: true,
        hasStatus: true,
        hasReport: true,
        hasPause: true,
        hasCancel: true,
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
        window.__renderStatusTimer = setInterval(() => {
          const text = document.getElementById('render-status').textContent;
          if (window.__renderStatusLog.at(-1) !== text) window.__renderStatusLog.push(text);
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
      // 准备阶段只显示阶段名与耗时，绝不出现伪造百分比。
      const preparing = snapshot.statusLog.find((text) => /准备中/.test(text));
      assert.ok(preparing, `未观察到准备阶段文案：${JSON.stringify(snapshot.statusLog)}`);
      assert.doesNotMatch(preparing, /%/, `准备阶段不应出现百分比：${preparing}`);
      // 渲染阶段显示服务端算出的真实百分比（整数 + %）。
      assert.ok(
        snapshot.statusLog.some((text) => /渲染中 \d+%/.test(text)),
        `未观察到渲染阶段的百分比：${JSON.stringify(snapshot.statusLog)}`,
      );
      assert.match(snapshot.status, /成功 100%/);
      assert.match(snapshot.status, /已用/);
      assert.match(snapshot.status, /退出码 0/);
      assert.match(snapshot.report, /成片/);
      assert.match(snapshot.report, /帧数/);
      assert.equal(snapshot.consoleErrors, '0');

      // 状态区只有一行文本：阶段（准备 / 渲染 / 收尾）+ 渲染阶段百分比 + 已用时间，
      // 采样序列里的百分比必须单调不减，且 100% 只在成功终态出现。
      const percentOf = (text) => {
        const matched = text.match(/(\d+)%/);
        return matched === null ? null : Number(matched[1]);
      };
      let previousPct = -1;
      for (const text of snapshot.statusLog) {
        const pct = percentOf(text);
        if (pct === null) continue;
        assert.ok(pct >= previousPct, `已显示进度不得倒退：${previousPct} → ${pct}（${text}）`);
        assert.ok(pct < 100 || /成功/.test(text), `未成功前不得显示 100%：${text}`);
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

