/**
 * 编辑器 UI 冒烟测试：Chrome headless 真实加载页面，检查
 * 「无 console 报错 + 预览画出像素 + 预设展示 + 预设切换 + 保存拒绝」。
 *
 * 不模拟鼠标手势（ticket 明确不测），几何正确性由 editor-layout.test.mjs 覆盖；
 * 这里验证的是事件绑定、DOM 渲染与接口联动真的能跑起来。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadSchema, validateProject } from '../cli/project.mjs';
import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { makeVideo } from './helpers/video.mjs';

test(
  '编辑器页面载入示例配置：无 console 报错、预览有像素、预设与组件正确渲染',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const snapshot = await evaluate(cdp, sessionId, `(() => ({
        consoleErrors: document.body.dataset.consoleErrors,
        renderedPixels: Number(document.body.dataset.renderedPixels ?? '0'),
        projectMeta: document.getElementById('project-meta').textContent,
        summary: document.getElementById('validation-summary').textContent,
        components: [...document.querySelectorAll('#component-list li')].map((li) => li.textContent),
        targets: [...document.querySelectorAll('#target-presets li')].map((li) => li.textContent),
        sourcePreset: document.getElementById('source-preset').value,
        canvasWidth: document.getElementById('preview').width,
        canvasCssWidth: getComputedStyle(document.getElementById('preview')).width,
      }))()`);

      assert.equal(snapshot.consoleErrors, '0');
      assert.ok(snapshot.renderedPixels > 10000, `预览非透明像素过少：${snapshot.renderedPixels}`);
      assert.match(snapshot.projectMeta, /已载入 project\.json：5 个组件/);
      assert.match(snapshot.summary, /全部目标预设通过联合校验/);
      assert.equal(snapshot.components.length, 5);
      assert.equal(snapshot.targets.length, 2);
      assert.match(snapshot.targets.join(' '), /抖音竖屏/);
      assert.match(snapshot.targets.join(' '), /B 站横屏/);
      assert.equal(snapshot.sourcePreset, 'douyin-portrait');
      // 画布内部坐标是预设像素；CSS 尺寸只是等比缩放后的显示尺寸。
      assert.equal(snapshot.canvasWidth, 1080);
      assert.notEqual(snapshot.canvasCssWidth, '1080px');

      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      const shotPath = path.join(tmpdir(), 'hud-editor-initial.png');
      writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
      t.diagnostic(`初始截图：${shotPath}`);
    });
  },
);

test(
  '切换编辑预设：画布变为横屏，组件跨格数保持不变',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await evaluate(cdp, sessionId, `(() => {
        const select = document.getElementById('source-preset');
        select.value = 'bilibili-landscape';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);

      const snapshot = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          canvasWidth: document.getElementById('preview').width,
          canvasHeight: document.getElementById('preview').height,
          readout: document.getElementById('readout').textContent,
          metrics: [...document.querySelectorAll('#component-list li')]
            .find((li) => li.textContent.includes('指标卡'))?.textContent ?? '',
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => value?.canvasWidth === 1920,
        '切换到横屏画布',
      );

      assert.equal(snapshot.canvasHeight, 1080);
      assert.match(snapshot.readout, /B 站横屏 1920 × 1080/);
      assert.match(snapshot.metrics, /bottom-left/);
      assert.match(snapshot.metrics, /col 2 \/ row 6/);
      assert.match(snapshot.metrics, /6 × 8 格/);
      assert.equal(snapshot.consoleErrors, '0');
    });
  },
);

test(
  '横屏越界的候选布局保存被拒绝，列出预设、组件与越界量',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await evaluate(cdp, sessionId, `(() => {
        const input = document.getElementById('project-path');
        input.value = 'tests/fixtures/project.landscape-overflow.json';
        document.getElementById('load').click();
        return true;
      })()`);

      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("project-meta").textContent',
        (value) => /landscape-overflow/.test(value),
        '载入横屏越界样例',
      );

      await evaluate(cdp, sessionId, 'document.getElementById("save").click()');

      const snapshot = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          summary: document.getElementById('validation-summary').textContent,
          errors: [...document.querySelectorAll('#errors li')].map((li) => li.textContent),
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => /保存已拒绝/.test(value?.summary ?? ''),
        '保存被拒绝',
      );

      assert.match(snapshot.summary, /保存已拒绝：1 处越界/);
      assert.match(snapshot.errors.join('\n'), /预设 bilibili-landscape · 组件 metrics/);
      assert.match(snapshot.errors.join('\n'), /上边越界 520 px（13 格）/);
      assert.equal(snapshot.consoleErrors, '0');

      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      const shotPath = path.join(tmpdir(), 'hud-editor-save-rejected.png');
      writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
      t.diagnostic(`保存拒绝截图：${shotPath}`);
    });
  },
);

test(
  '载入示例配置、切换组件显隐后保存，落盘 JSON 通过 Schema 校验',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    // 写进 gitignored 的 out/，避免动到仓库里的示例配置。
    const outDir = path.join(REPO_ROOT, 'out');
    mkdirSync(outDir, { recursive: true });
    const target = path.join(outDir, `editor-e2e-${process.pid}.json`);
    writeFileSync(target, readFileSync(path.join(REPO_ROOT, 'tests/fixtures/project.valid.json'), 'utf8'));
    t.after(() => rmSync(target, { force: true }));
    const relative = path.relative(REPO_ROOT, target);

    await withEditorPage(t, async ({ cdp, sessionId }) => {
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
        '载入临时示例配置',
      );

      // 用侧栏的显隐开关制造一次真实修改（不模拟鼠标手势）。
      await evaluate(cdp, sessionId, `(() => {
        const item = [...document.querySelectorAll('#component-list li')]
          .find((li) => li.textContent.includes('天气'));
        const checkbox = item.querySelector('input[data-action="visible"]');
        checkbox.checked = false;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);

      await evaluate(cdp, sessionId, 'document.getElementById("save").click()');

      const snapshot = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          summary: document.getElementById('validation-summary').textContent,
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => /已保存/.test(value?.summary ?? ''),
        '保存成功',
      );

      assert.match(snapshot.summary, /全部目标预设联合校验通过/);
      assert.equal(snapshot.consoleErrors, '0');
    });

    const saved = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(saved.layout.components.find((item) => item.id === 'weather').visible, false);
    assert.deepEqual(validateProject(saved, loadSchema()), []);
  },
);

test(
  '渲染面板：目标预设来自项目，启动后先显示渲染中再显示成功、退出码与 CLI 报告',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 120000 },
  async (t) => {
    // 3 s 竖屏视频 + 同时含横屏目标预设：真实出片留出足够时间观察运行中的三态转换。
    const video = makeVideo({
      key: 'editor-render-panel-success', width: 1080, height: 1920, seconds: 3, color: '0x2E8B57',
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
      key: 'editor-render-reload', width: 1080, height: 1920, seconds: 3, color: '0x2E8B57',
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

/** 素材面板的可观测快照；每个冒烟用例都复用同一组选择器。 */
const ASSET_SNAPSHOT = `(() => ({
  headings: [...document.querySelectorAll('.sidebar section.panel h2')].map((h) => h.textContent),
  roots: document.getElementById('asset-roots')?.textContent ?? '',
  dir: document.getElementById('asset-dir-input')?.value ?? '',
  entries: [...document.querySelectorAll('#asset-entries li')].map((li) => ({
    name: li.dataset.name, path: li.dataset.path, type: li.dataset.type, selectable: li.dataset.selectable,
  })),
  status: document.getElementById('asset-status')?.textContent ?? '',
  statusBad: document.getElementById('asset-status')?.classList.contains('bad') ?? false,
  consoleErrors: document.body.dataset.consoleErrors,
}))()`;

test(
  '素材面板：列出授权根与目录项，进入子目录后可返回上级',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const initial = await waitFor(
        cdp,
        sessionId,
        ASSET_SNAPSHOT,
        (value) => (value?.entries?.length ?? 0) > 0,
        '素材面板列出授权根目录项',
      );
      assert.ok(initial.headings.indexOf('素材') > initial.headings.indexOf('联合校验'));
      assert.match(initial.roots, /授权根目录/);
      assert.ok(initial.entries.some((entry) => entry.name === 'editor' && entry.type === 'dir'));
      assert.ok(initial.entries.some((entry) => entry.type === 'file'));
      assert.equal(initial.consoleErrors, '0');

      await evaluate(cdp, sessionId, `(() => {
        const item = [...document.querySelectorAll('#asset-entries li[data-type="dir"]')]
          .find((li) => li.dataset.name === 'editor');
        item.click();
        return true;
      })()`);

      const inside = await waitFor(
        cdp,
        sessionId,
        ASSET_SNAPSHOT,
        (value) => value?.dir === 'editor',
        '进入素材子目录',
      );
      assert.ok(inside.entries.some((entry) => entry.name === 'serve.mjs'
        && entry.type === 'file' && entry.selectable === 'false'));
      assert.equal(inside.consoleErrors, '0');

      await evaluate(cdp, sessionId, 'document.getElementById("asset-up").click()');

      const back = await waitFor(
        cdp,
        sessionId,
        ASSET_SNAPSHOT,
        (value) => value?.dir === '',
        '返回上级授权根',
      );
      assert.ok(back.entries.some((entry) => entry.name === 'editor' && entry.type === 'dir'));
      assert.equal(back.consoleErrors, '0');
    });
  },
);

test(
  '素材面板越权时在面板内显示具体原因，不弹错也不崩溃',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await evaluate(cdp, sessionId, `(() => {
        const input = document.getElementById('asset-dir-input');
        input.value = '../../etc';
        document.getElementById('asset-go').click();
        return true;
      })()`);

      const snapshot = await waitFor(
        cdp,
        sessionId,
        ASSET_SNAPSHOT,
        (value) => value?.statusBad === true && /越界|授权/.test(value.status),
        '越权错误显示在素材面板',
      );
      assert.match(snapshot.status, /越界|授权/);
      assert.equal(snapshot.entries.length, 0);
      assert.equal(snapshot.consoleErrors, '0');
    });
  },
);
