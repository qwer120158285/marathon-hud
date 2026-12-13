/**
 * 编辑器渲染面板的淡入淡出控件（#40）：真实 Chrome 加载页面 → 改控件 → 走 saveProject() 落盘。
 *
 * 期望值来源：
 * - 面板默认值必须与 shared/fade.js 同一口径（两端关闭、2000 ms）；
 * - 关闭的一端毫秒输入禁用，避免「看起来能填、实际不生效」；
 * - 非法值（0 ms）在界面拦下，不写盘（Schema 仍是最终把关方）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

test(
  '渲染面板：淡入淡出开关与毫秒写入 project.json，越界值被界面拦下',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 120000 },
  async (t) => {
    const outDir = path.join(REPO_ROOT, 'out');
    mkdirSync(outDir, { recursive: true });
    const target = path.join(outDir, `fade-editor-${process.pid}.json`);
    const project = readValidProject();
    delete project.fade;
    writeFileSync(target, JSON.stringify(project, null, 2));
    t.after(() => removeQuietly(t, target));
    const relative = path.relative(REPO_ROOT, target);

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const initial = await evaluate(cdp, sessionId, `(() => ({
        inChecked: document.getElementById('fade-in-enabled').checked,
        inMs: document.getElementById('fade-in-ms').value,
        inDisabled: document.getElementById('fade-in-ms').disabled,
        outChecked: document.getElementById('fade-out-enabled').checked,
        outMs: document.getElementById('fade-out-ms').value,
      }))()`);
      // 未载入项目时面板保持默认 DOM，载入后再核对，避免读到空值。
      assert.equal(initial.inMs === '' || initial.inMs === '2000', true);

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
        '淡入淡出面板载入临时项目',
      );

      const loaded = await evaluate(cdp, sessionId, `(() => ({
        inChecked: document.getElementById('fade-in-enabled').checked,
        inMs: document.getElementById('fade-in-ms').value,
        inDisabled: document.getElementById('fade-in-ms').disabled,
        outChecked: document.getElementById('fade-out-enabled').checked,
        outMs: document.getElementById('fade-out-ms').value,
        outDisabled: document.getElementById('fade-out-ms').disabled,
        summary: document.getElementById('fade-summary').textContent,
      }))()`);
      assert.deepEqual(loaded, {
        inChecked: false,
        inMs: '2000',
        inDisabled: true,
        outChecked: false,
        outMs: '2000',
        outDisabled: true,
        summary: '当前配置：淡入 未启用，淡出 未启用（区间内 alpha 恒 1）',
      });

      // 打开淡入并改时长：两次 change 各触发一次 saveProject()。
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('fade-in-enabled').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("validation-summary").textContent',
        (value) => typeof value === 'string' && /已保存/.test(value),
        '打开淡入后保存',
      );

      await evaluate(cdp, sessionId, `(() => {
        const input = document.getElementById('fade-in-ms');
        input.value = '800';
        input.dispatchEvent(new Event('change'));
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("fade-summary").textContent',
        (value) => typeof value === 'string' && /淡入 800 ms/.test(value),
        '淡入时长写入面板',
      );

      const saved = JSON.parse(readFileSync(target, 'utf8'));
      assert.deepEqual(saved.fade, { in: { enabled: true, ms: 800 }, out: { enabled: false, ms: 2000 } });

      // 非法值（0 ms）：界面拦下并写清要求，磁盘上的配置不变。
      await evaluate(cdp, sessionId, `(() => {
        const input = document.getElementById('fade-in-ms');
        input.value = '0';
        input.dispatchEvent(new Event('change'));
        return true;
      })()`);
      const errors = await waitFor(
        cdp,
        sessionId,
        '[...document.querySelectorAll("#fade-errors li")].map((li) => li.textContent)',
        (value) => Array.isArray(value) && value.length > 0,
        '越界值给出提示',
      );
      assert.match(errors[0], /大于 0 的整数/);
      assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).fade, {
        in: { enabled: true, ms: 800 },
        out: { enabled: false, ms: 2000 },
      });

      const consoleErrors = await evaluate(cdp, sessionId, 'document.body.dataset.consoleErrors');
      assert.equal(consoleErrors, '0');
    });
  },
);
