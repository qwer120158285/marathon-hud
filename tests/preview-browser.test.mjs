/**
 * 抽帧预览的浏览器冒烟（issue #42）：真实页面 DOM 上的禁用提示与缩略图网格。
 * 不模拟鼠标手势；只断言未保存时禁用、保存后能触发并出现 N 张图。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { makeVideo } from './helpers/video.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

test(
  '未保存改动时预览按钮禁用；保存后预览成功并出现 3 张缩略图',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 180000 },
  async (t) => {
    const video = makeVideo({
      key: 'preview-browser', width: 1080, height: 1920, seconds: 1, fps: 30, color: '0x4682B4',
    });
    mkdirSync(path.join(REPO_ROOT, 'out'), { recursive: true });
    const root = mkdtempSync(path.join(REPO_ROOT, 'out', 'preview-browser-'));
    t.after(() => removeQuietly(t, root));

    const project = readValidProject();
    project.targetPresets = ['douyin-portrait'];
    project.sourceVideo = { path: path.relative(root, video) };
    project.tcx = { path: path.relative(root, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
    project.output = { ...project.output, path: './out/final.mp4' };
    const target = path.join(root, 'project.json');
    writeFileSync(target, JSON.stringify(project, null, 2));
    const relative = path.relative(REPO_ROOT, target);

    await withEditorPage(t, async ({ cdp, sessionId }) => {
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
        '载入预览用例项目',
      );

      // 造一个未保存改动：切换组件可见性会立刻把 state.dirty 置真。
      await evaluate(cdp, sessionId, `(() => {
        const checkbox = document.querySelector('#component-list input[data-action="visible"]');
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);

      const dirty = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          disabled: document.getElementById('preview-start').disabled,
          hint: document.getElementById('preview-hint').textContent,
          meta: document.getElementById('project-meta').textContent,
        }))()`,
        (value) => value?.disabled === true && /请先保存工程再预览/.test(value?.hint ?? ''),
        '未保存时预览被禁用',
      );
      assert.match(dirty.meta, /未保存的修改/);

      // 保存后 dirty 清除，按钮恢复可用。
      await evaluate(cdp, sessionId, 'document.getElementById("save").click()');
      await waitFor(
        cdp,
        sessionId,
        `(() => ({
          disabled: document.getElementById('preview-start').disabled,
          meta: document.getElementById('project-meta').textContent,
        }))()`,
        (value) => value?.disabled === false && !/未保存的修改/.test(value?.meta ?? ''),
        '保存后预览按钮可用',
      );

      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('preview-frames').value = '3';
        document.getElementById('preview-start').click();
        return true;
      })()`);

      const snapshot = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          status: document.getElementById('preview-status').textContent,
          links: [...document.querySelectorAll('#preview-grid a')].map((a) => ({
            href: a.getAttribute('href'),
            frame: a.dataset.frame,
            src: a.querySelector('img')?.getAttribute('src') ?? null,
            alt: a.querySelector('img')?.getAttribute('alt') ?? null,
          })),
          activity: [...document.querySelectorAll('#preview-feed li')].map((li) => ({
            kind: [...li.classList].find((c) => c.startsWith('k-')),
            text: li.querySelector('.text')?.textContent ?? '',
          })),
          segments: [...document.querySelectorAll('#preview-segbar .seg')].map((seg) => ({
            stage: seg.dataset.previewStage,
            label: seg.querySelector('span').textContent,
            done: seg.classList.contains('done'),
          })),
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => /成功/.test(value?.status ?? '') && (value?.links?.length ?? 0) === 3,
        '预览成功并出现 3 张缩略图',
      );

      assert.deepEqual(snapshot.links.map((link) => link.frame), ['0', '15', '29']);
      for (const link of snapshot.links) {
        assert.match(link.href, /^\/api\/preview\/image\?path=/);
        assert.equal(link.src, link.href);
        assert.match(link.alt, /第 \d+ 帧预览/);
      }
      // 分段进度条：抽帧段显示真实张数，三段都完成。
      assert.deepEqual(snapshot.segments.map((seg) => seg.stage), ['preparing', 'rendering', 'finalizing']);
      assert.match(snapshot.segments[1].label, /抽帧 3\/3/);
      assert.ok(snapshot.segments.every((seg) => seg.done), '成功时三段都应标记完成');
      // 活动流：开始 / 三阶段 / 三张完成 / 成功，共 8 条。
      assert.equal(snapshot.activity.length, 8, JSON.stringify(snapshot.activity));
      assert.equal(snapshot.activity[0].kind, 'k-start');
      assert.equal(snapshot.activity.filter((item) => item.kind === 'k-frame').length, 3);
      assert.equal(snapshot.activity.at(-1).kind, 'k-success');
      assert.match(snapshot.activity.find((item) => item.kind === 'k-frame').text, /第 1\/3 张完成/);
      assert.equal(snapshot.consoleErrors, '0');

      // 点缩略图在页内打开大图查看器，不跳新标签；左右键切换、Esc 关闭。
      await evaluate(cdp, sessionId, `(() => {
        document.querySelector('#preview-grid a').click();
        return true;
      })()`);
      const viewer = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          hidden: document.getElementById('preview-viewer').hidden,
          frame: document.getElementById('viewer-frame').textContent,
          index: document.getElementById('viewer-index').textContent,
          src: document.getElementById('viewer-image').getAttribute('src'),
        }))()`,
        (value) => value?.hidden === false && /帧 0/.test(value?.frame ?? ''),
        '点缩略图打开页内大图',
      );
      assert.equal(viewer.index, '1 / 3');
      assert.match(viewer.src, /^\/api\/preview\/image\?path=/);

      await evaluate(cdp, sessionId, `(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("viewer-index").textContent',
        (value) => value === '2 / 3',
        '右方向键切到第二张',
      );
      await evaluate(cdp, sessionId, `(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("preview-viewer").hidden',
        (value) => value === true,
        'Esc 关闭查看器',
      );
    });
  },
);
