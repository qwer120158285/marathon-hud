/**
 * 成片区「发送到 FTP」面板的浏览器冒烟（#61）：复用 editor-page 接缝。
 *
 * 只验证 UI 接线：默认匿名、只读目录树、没有认证开关 / 取消 / 自动删除，
 * 有成功成片后发送按钮走通并显示终态文案。真实上传连的是本地假 FTP 服务。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { evaluate, chrome, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';
import { startFakeFtp } from './helpers/fake-ftp.mjs';
import { makeVideo } from './helpers/video.mjs';

test(
  'FTP 面板：默认匿名、只读目录树、同名覆盖提示，发送后显示成功终态',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 180000 },
  async (t) => {
    const video = makeVideo({
      key: 'ftp-browser-final', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
    });
    const outDir = path.join(REPO_ROOT, 'out');
    mkdirSync(outDir, { recursive: true });
    const suffix = `${process.pid}-${Date.now()}`;
    const renderDirName = `ftp-browser-${suffix}`;
    const renderOutDir = path.join(outDir, renderDirName);
    mkdirSync(renderOutDir, { recursive: true });
    const target = path.join(outDir, `ftp-browser-${suffix}.json`);
    const project = readValidProject();
    project.sourceVideo = { path: path.relative(outDir, video) };
    project.tcx = { path: path.relative(outDir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
    project.output = { ...project.output, path: `./${renderDirName}/final.mp4` };
    writeFileSync(target, JSON.stringify(project, null, 2));
    t.after(() => {
      removeQuietly(t, target);
      removeQuietly(t, renderOutDir);
    });
    const relative = path.relative(REPO_ROOT, target);
    const ftp = await startFakeFtp(t, {
      dirs: ['uploads'],
      files: { '/uploads/final.mp4': 'OLD' },
    });

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      const panel = await evaluate(cdp, sessionId, `(() => ({
        exists: !!document.getElementById('ftp-panel'),
        toggle: !!document.getElementById('ftp-toggle'),
        body: !!document.getElementById('ftp-body'),
        host: !!document.getElementById('ftp-host'),
        port: document.getElementById('ftp-port')?.value,
        browse: !!document.getElementById('ftp-browse'),
        dirs: !!document.getElementById('ftp-dirs'),
        dirStatus: !!document.getElementById('ftp-dir-status'),
        warning: !!document.getElementById('ftp-overwrite-warning'),
        autoDeleteChecked: document.getElementById('ftp-auto-delete')?.checked,
        autoDeleteWarningHidden: document.getElementById('ftp-auto-delete-warning')?.hidden,
        send: !!document.getElementById('ftp-send'),
        cancel: !!document.getElementById('ftp-cancel'),
        status: document.getElementById('ftp-status')?.textContent,
        errors: !!document.getElementById('ftp-errors'),
        forbidden: ['ftp-create-dir']
          .filter((id) => !!document.getElementById(id)),
        sendDisabled: document.getElementById('ftp-send')?.disabled,
        cancelDisabled: document.getElementById('ftp-cancel')?.disabled,
      }))()`);
      assert.deepEqual(panel, {
        exists: true,
        toggle: true,
        body: true,
        host: true,
        port: '21',
        browse: true,
        dirs: true,
        dirStatus: true,
        warning: true,
        autoDeleteChecked: false,
        autoDeleteWarningHidden: true,
        send: true,
        cancel: true,
        status: '没有成功成片，请先渲染',
        errors: true,
        forbidden: [],
        sendDisabled: true,
        cancelDisabled: true,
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
        '载入 FTP 冒烟用的临时项目',
      );

      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('render-out').value = ${JSON.stringify(`./${renderDirName}/final.mp4`)};
        document.getElementById('render-start').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("render-status").textContent',
        (value) => /成功/.test(value ?? ''),
        '渲染出可交付的成片',
      );
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("ftp-send").disabled',
        (value) => value === false,
        '有成功成片后发送按钮可用',
      );

      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('ftp-toggle').click();
        document.getElementById('ftp-host').value = ${JSON.stringify(ftp.host)};
        document.getElementById('ftp-port').value = ${JSON.stringify(String(ftp.port))};
        document.getElementById('ftp-browse').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("ftp-dir-status").textContent',
        (value) => typeof value === 'string' && value.includes('uploads'),
        '匿名浏览到远程目录',
      );
      const expanded = await evaluate(cdp, sessionId,
        `document.getElementById('ftp-body').hidden === false`);
      assert.equal(expanded, true);

      await evaluate(cdp, sessionId, `(() => {
        const button = [...document.querySelectorAll('[data-ftp-dir]')]
          .find((item) => item.dataset.ftpDir === 'uploads');
        button.click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        `(() => ({
          dir: document.getElementById('ftp-dir-status').textContent,
          warning: document.getElementById('ftp-overwrite-warning').hidden,
          text: document.getElementById('ftp-overwrite-warning').textContent,
        }))()`,
        (value) => value?.dir.includes('/uploads') && value.warning === false,
        '选中已有目录并提示同名覆盖',
      );
      assert.match((await evaluate(cdp, sessionId,
        `document.getElementById('ftp-overwrite-warning').textContent`)), /覆盖/);

      await evaluate(cdp, sessionId, `document.getElementById('ftp-send').click()`);
      const result = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          status: document.getElementById('ftp-status').textContent,
          errors: document.getElementById('ftp-errors').textContent,
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => /交付成功/.test(value?.status ?? ''),
        'FTP 交付走到成功终态',
      );
      assert.match(result.status, /交付成功/);
      assert.equal(result.consoleErrors, '0');
      assert.equal(ftp.uploads.length, 1);
      assert.equal(ftp.uploads[0].path, '/uploads/final.mp4');

      // 只读浏览也要能回到上级：进入子目录后出现「.. 返回上级」，点击后回到父目录（根）。
      assert.equal(await evaluate(cdp, sessionId,
        `document.querySelectorAll('[data-ftp-up]').length`), 1, '子目录应显示返回上级控件');
      assert.match(await evaluate(cdp, sessionId,
        `document.querySelector('[data-ftp-up]').textContent`), /返回上级/);
      await evaluate(cdp, sessionId, `document.querySelector('[data-ftp-up]').click()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("ftp-dir-status").textContent',
        (value) => typeof value === 'string' && /^远程目录 \/（/.test(value),
        '返回上级回到根目录',
      );
      assert.equal(await evaluate(cdp, sessionId,
        `document.querySelectorAll('[data-ftp-up]').length`), 0, '根目录不应显示返回上级控件');
    });
  },
);

test(
  'FTP 面板：传送中点取消后显示「已取消」终态，半成品删除、本地成片保留',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false, timeout: 180000 },
  async (t) => {
    const video = makeVideo({
      key: 'ftp-browser-cancel', width: 1080, height: 1920, seconds: 1, color: '0x2E8B57',
    });
    const outDir = path.join(REPO_ROOT, 'out');
    mkdirSync(outDir, { recursive: true });
    const suffix = `${process.pid}-${Date.now()}`;
    const renderDirName = `ftp-cancel-browser-${suffix}`;
    const renderOutDir = path.join(outDir, renderDirName);
    mkdirSync(renderOutDir, { recursive: true });
    const target = path.join(outDir, `ftp-cancel-browser-${suffix}.json`);
    const project = readValidProject();
    project.sourceVideo = { path: path.relative(outDir, video) };
    project.tcx = { path: path.relative(outDir, path.join(REPO_ROOT, 'activity_662602587.tcx')) };
    project.output = { ...project.output, path: `./${renderDirName}/final.mp4` };
    writeFileSync(target, JSON.stringify(project, null, 2));
    t.after(() => {
      removeQuietly(t, target);
      removeQuietly(t, renderOutDir);
    });
    const finalVideo = path.join(renderOutDir, 'final.mp4');
    const ftp = await startFakeFtp(t, { dirs: ['/uploads'], uploadDelayMs: 3000 });

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await evaluate(cdp, sessionId, `(() => {
        const input = document.getElementById('project-path');
        input.value = ${JSON.stringify(path.relative(REPO_ROOT, target))};
        document.getElementById('load').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("project-meta").textContent',
        (value) => typeof value === 'string' && value.includes(path.relative(REPO_ROOT, target)),
        '载入取消冒烟用的临时项目',
      );
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('render-out').value = ${JSON.stringify(`./${renderDirName}/final.mp4`)};
        document.getElementById('render-start').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("ftp-send").disabled',
        (value) => value === false,
        '有成功成片后发送按钮可用',
      );
      const original = readFileSync(finalVideo);

      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('ftp-toggle').click();
        document.getElementById('ftp-host').value = ${JSON.stringify(ftp.host)};
        document.getElementById('ftp-port').value = ${JSON.stringify(String(ftp.port))};
        document.getElementById('ftp-send').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        'document.getElementById("ftp-cancel").disabled',
        (value) => value === false,
        '传送中取消按钮可用',
      );
      await evaluate(cdp, sessionId, `document.getElementById('ftp-cancel').click()`);
      const result = await waitFor(
        cdp,
        sessionId,
        `(() => ({
          status: document.getElementById('ftp-status').textContent,
          cancelDisabled: document.getElementById('ftp-cancel').disabled,
          errors: document.getElementById('ftp-errors').textContent,
          consoleErrors: document.body.dataset.consoleErrors,
        }))()`,
        (value) => /已取消/.test(value?.status ?? ''),
        'FTP 交付走到已取消终态',
      );
      assert.match(result.status, /已取消/);
      assert.equal(result.cancelDisabled, true);
      assert.equal(result.consoleErrors, '0');
      assert.equal(ftp.files.has('/uploads/final.mp4'), false, '假服务半成品应被删除');
      assert.equal(ftp.uploads.length, 0);
      assert.deepEqual(readFileSync(finalVideo), original, '本地成片逐字节保留');
    });
  },
);
