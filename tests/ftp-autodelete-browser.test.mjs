/**
 * 自动删除开关（#64）的浏览器冒烟：复用 editor-page 接缝。
 *
 * 只验证使用者看得见的行为：默认关闭、勾选后不可逆转提示、取消勾选后提示消失，
 * 以及勾选状态不写 localStorage / sessionStorage。不测内部私有状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';
import { evaluate, chrome, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { startFakeFtp } from './helpers/fake-ftp.mjs';
import { makeVideo } from './helpers/video.mjs';

const STORAGE_DUMP = `(() => {
  const dump = (store) => Array.from({ length: store.length }, (_, i) => {
    const key = store.key(i);
    return [key, store.getItem(key)];
  });
  return dump(localStorage).concat(dump(sessionStorage));
})()`;

const CHECKBOX_STATE = `(() => {
  const box = document.getElementById('ftp-auto-delete');
  const warning = document.getElementById('ftp-auto-delete-warning');
  return {
    exists: !!box,
    checked: box?.checked,
    warningExists: !!warning,
    warningHidden: warning?.hidden,
    warningDisplay: warning ? getComputedStyle(warning).display : null,
    warningText: warning?.textContent,
    storage: ${STORAGE_DUMP},
  };
})()`;

function assertNoPersistence(storage) {
  const leaking = storage.filter(([key, value]) => (
    /ftp|transfer|remote|cred|pass/i.test(key)
    || /auto-?delete/i.test(String(key))
    || /auto-?delete|不可逆/.test(String(value))
  ));
  assert.deepEqual(leaking, [], '自动删除勾选状态不得写入浏览器存储');
}

test(
  'FTP 面板自动删除默认关闭，勾选显示不可逆提示且不写浏览器存储',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 120000 },
  async (t) => {
    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const initial = await evaluate(cdp, sessionId, CHECKBOX_STATE);
      assert.deepEqual(
        { exists: initial.exists, checked: initial.checked, warningExists: initial.warningExists,
          warningHidden: initial.warningHidden, warningDisplay: initial.warningDisplay },
        { exists: true, checked: false, warningExists: true, warningHidden: true,
          warningDisplay: 'none' },
      );
      assertNoPersistence(initial.storage);

      await evaluate(cdp, sessionId, `(() => {
        const box = document.getElementById('ftp-auto-delete');
        box.checked = true;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      const checked = await evaluate(cdp, sessionId, CHECKBOX_STATE);
      assert.equal(checked.checked, true);
      assert.equal(checked.warningHidden, false, '勾选后必须显示提示');
      assert.notEqual(checked.warningDisplay, 'none');
      assert.match(checked.warningText, /不可逆/);
      assert.match(checked.warningText, /成片/);
      assertNoPersistence(checked.storage);

      await evaluate(cdp, sessionId, `(() => {
        const box = document.getElementById('ftp-auto-delete');
        box.checked = false;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      const unchecked = await evaluate(cdp, sessionId, CHECKBOX_STATE);
      assert.equal(unchecked.warningHidden, true, '取消勾选后提示必须消失');
      assert.equal(unchecked.warningDisplay, 'none');
      assertNoPersistence(unchecked.storage);
    });
  },
);

async function prepareRenderedProject(t, key) {
  const video = makeVideo({
    key, width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
  });
  const outDir = path.join(REPO_ROOT, 'out');
  mkdirSync(outDir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${key}`;
  const renderDirName = `ftp-autodelete-browser-${suffix}`;
  const renderOutDir = path.join(outDir, renderDirName);
  mkdirSync(renderOutDir, { recursive: true });
  const target = path.join(outDir, `ftp-autodelete-browser-${suffix}.json`);
  const project = readValidProject();
  project.sourceVideo = { path: path.relative(outDir, video) };
  project.tcx = { path: path.relative(outDir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
  project.output = { ...project.output, path: `./${renderDirName}/final.mp4` };
  writeFileSync(target, JSON.stringify(project, null, 2));
  t.after(() => {
    try { chmodSync(renderOutDir, 0o700); } catch { /* 清理失败只记诊断 */ }
    removeQuietly(t, target);
    removeQuietly(t, renderOutDir);
  });
  return {
    relative: path.relative(REPO_ROOT, target),
    renderDirName,
    renderOutDir,
    finalVideo: path.join(renderOutDir, 'final.mp4'),
  };
}

async function loadAndRender(cdp, sessionId, prepared) {
  await evaluate(cdp, sessionId, `(() => {
    const input = document.getElementById('project-path');
    input.value = ${JSON.stringify(prepared.relative)};
    document.getElementById('load').click();
    return true;
  })()`);
  await waitFor(
    cdp,
    sessionId,
    'document.getElementById("project-meta").textContent',
    (value) => typeof value === 'string' && value.includes(prepared.relative),
    '载入自动删除冒烟用的临时项目',
  );
  await evaluate(cdp, sessionId, `(() => {
    document.getElementById('render-out').value = ${JSON.stringify(`./${prepared.renderDirName}/final.mp4`)};
    document.getElementById('render-start').click();
    return true;
  })()`);
  await waitFor(
    cdp,
    sessionId,
    'document.getElementById("ftp-send").disabled',
    (value) => value === false,
    '渲染出可交付的成片',
  );
}

async function openPanelAndCheck(cdp, sessionId, ftp) {
  await evaluate(cdp, sessionId, `(() => {
    window.__ftpBodies = [];
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (String(input).includes('/api/transfer') && init?.body) {
        window.__ftpBodies.push({ url: String(input), body: JSON.parse(init.body) });
      }
      return original(input, init);
    };
    document.getElementById('ftp-toggle').click();
    document.getElementById('ftp-host').value = ${JSON.stringify(ftp.host)};
    document.getElementById('ftp-port').value = ${JSON.stringify(String(ftp.port))};
    const box = document.getElementById('ftp-auto-delete');
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}

const TERMINAL_STATE = `(() => ({
  status: document.getElementById('ftp-status').textContent,
  errors: document.getElementById('ftp-errors').textContent,
  warningHidden: document.getElementById('ftp-auto-delete-warning').hidden,
  consoleErrors: document.body.dataset.consoleErrors,
  storage: ${STORAGE_DUMP},
}))()`;

test(
  '勾选自动删除发送：POST 带 autoDelete，终态同时显示交付成功与本地成片已删除',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 180000 },
  async (t) => {
    const prepared = await prepareRenderedProject(t, 'delete-success');
    const ftp = await startFakeFtp(t, { dirs: ['/uploads'] });

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await loadAndRender(cdp, sessionId, prepared);
      await openPanelAndCheck(cdp, sessionId, ftp);
      assert.equal((await evaluate(cdp, sessionId, CHECKBOX_STATE)).warningHidden, false);
      await evaluate(cdp, sessionId, `document.getElementById('ftp-send').click()`);
      const result = await waitFor(
        cdp,
        sessionId,
        TERMINAL_STATE,
        (value) => /交付成功/.test(value?.status ?? ''),
        'FTP 交付走到成功终态',
      );
      assert.match(result.status, /交付成功/);
      assert.match(result.status, /已删除/, '终态必须同时报告自动删除结果');
      assert.doesNotMatch(result.status, /失败/);
      assert.equal(result.errors, '');
      assert.equal(result.consoleErrors, '0');
      assert.equal(existsSync(prepared.finalVideo), false, '本地成片应被删除');
      assertNoPersistence(result.storage);

      const bodies = await evaluate(cdp, sessionId, `window.__ftpBodies`);
      const sent = bodies.find(({ url }) => url.includes('/api/transfer')
        && !url.includes('/browse') && !url.includes('/cancel'));
      assert.equal(sent?.body.autoDelete, true, '勾选状态必须进入 POST /api/transfer');
      assert.equal(ftp.uploads.length, 1);
    });
  },
);

test(
  '删除失败终态同时显示交付成功与自动删除失败，并给出本地成片路径',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 180000 },
  async (t) => {
    const prepared = await prepareRenderedProject(t, 'delete-failure');
    const ftp = await startFakeFtp(t, { dirs: ['/uploads'] });
    let original;

    try {
      await withEditorPage(t, async ({ cdp, sessionId }) => {
        await loadAndRender(cdp, sessionId, prepared);
        // 成片已就位后让目录不可写：上传可读，自动删除失败。
        chmodSync(prepared.renderOutDir, 0o500);
        original = readFileSync(prepared.finalVideo);
        await openPanelAndCheck(cdp, sessionId, ftp);
        await evaluate(cdp, sessionId, `document.getElementById('ftp-send').click()`);
        const result = await waitFor(
          cdp,
          sessionId,
          TERMINAL_STATE,
          (value) => /交付成功/.test(value?.status ?? ''),
          'FTP 交付走到成功但删除失败的终态',
        );
        assert.match(result.status, /交付成功/, '上传成功仍是交付成功');
        assert.match(result.status, /自动删除失败/, '删除失败必须单独出现在终态文案里');
        assert.match(result.errors, /自动删除失败/);
        assert.ok(result.errors.includes(prepared.finalVideo), '错误列表应带本地成片路径');
        assert.equal(result.consoleErrors, '0');
        assert.equal(ftp.uploads.length, 1);
      });
      assert.equal(existsSync(prepared.finalVideo), true, '删不掉的成片应保留');
      assert.deepEqual(readFileSync(prepared.finalVideo), original);
    } finally {
      chmodSync(prepared.renderOutDir, 0o700);
    }
  },
);
