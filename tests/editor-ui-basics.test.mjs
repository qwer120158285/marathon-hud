/**
 * 编辑器界面冒烟（非渲染面板部分）：Chrome headless 真实加载页面，检查
 * 「无 console 报错 + 预览画出像素 + 预设展示 + 预设切换 + 保存拒绝 + 素材浏览」。
 *
 * 拆自 editor-browser.test.mjs：单文件的真实 Chrome 总时长必须留在
 * `--test-timeout` 之内；渲染面板与进度展示仍留在 editor-browser.test.mjs。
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
import { removeQuietly } from './helpers/cleanup.mjs';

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
        canvasPreset: document.getElementById('canvas-preset').textContent,
        canvasWidth: document.getElementById('preview').width,
        canvasCssWidth: getComputedStyle(document.getElementById('preview')).width,
      }))()`);

      assert.equal(snapshot.consoleErrors, '0');
      assert.ok(snapshot.renderedPixels > 10000, `预览非透明像素过少：${snapshot.renderedPixels}`);
      assert.match(snapshot.projectMeta, /已载入 project\.json：4 个组件/);
      assert.match(snapshot.summary, /画布预设通过联合校验/);
      assert.equal(snapshot.components.length, 4);
      // ADR 0019：一个工程一个画布预设，顶栏只读展示的就是编辑画布用的那个。
      assert.match(snapshot.canvasPreset, /B 站横屏/);
      assert.match(snapshot.canvasPreset, /bilibili-landscape/);
      // 画布内部坐标是预设像素；CSS 尺寸只是等比缩放后的显示尺寸。
      assert.equal(snapshot.canvasWidth, 1920);
      assert.notEqual(snapshot.canvasCssWidth, '1920px');

      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      const shotPath = path.join(tmpdir(), 'hud-editor-initial.png');
      writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
      t.diagnostic(`初始截图：${shotPath}`);
    });
  },
);

test(
  '画布预设只读：页面没有任何切换画布的入口，画幅完全由工程决定',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const snapshot = await evaluate(cdp, sessionId, `(() => ({
        hasSourceSelect: !!document.getElementById('source-preset'),
        hasTargetList: !!document.getElementById('target-presets'),
        hasRenderSelect: !!document.getElementById('render-preset'),
        canvasPreset: document.getElementById('canvas-preset').textContent,
        renderPresetName: document.getElementById('render-preset-name').textContent,
        canvasWidth: document.getElementById('preview').width,
        canvasHeight: document.getElementById('preview').height,
        consoleErrors: document.body.dataset.consoleErrors,
      }))()`);

      // ADR 0019：换画幅是换工程文件，界面上不能有第二处画幅答案。
      assert.equal(snapshot.hasSourceSelect, false);
      assert.equal(snapshot.hasTargetList, false);
      assert.equal(snapshot.hasRenderSelect, false);

      // 顶栏与渲染面板展示的是同一个值，且就是画布实际尺寸的来源。
      assert.equal(snapshot.canvasPreset, snapshot.renderPresetName);
      assert.match(snapshot.canvasPreset, /bilibili-landscape/);
      assert.equal(snapshot.canvasWidth, 1920);
      assert.equal(snapshot.canvasHeight, 1080);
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
    t.after(() => removeQuietly(t, target));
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

      assert.match(snapshot.summary, /画布预设联合校验通过/);
      assert.equal(snapshot.consoleErrors, '0');
    });

    const saved = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(saved.layout.components.find((item) => item.id === 'weather').visible, false);
    assert.deepEqual(validateProject(saved, loadSchema()), []);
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
