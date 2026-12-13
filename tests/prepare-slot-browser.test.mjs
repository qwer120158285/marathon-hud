/**
 * 素材槽位的浏览器行为（ticket #52）：入口只在 10 bit 时出现，确认弹窗带估时 / 占用，
 * 未确认不启动；确认后才发 POST，任务状态与取消按钮随服务端快照变化。
 *
 * 用真实 Chrome 与本地 HTTP 服务；`window.confirm` 被页面内的测试桩替换，
 * 这样能直接断言「弹窗文案」与「未确认不启动」，而不是猜浏览器点了哪个按钮。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { probeVideoDetails } from '../cli/ffprobe.mjs';
import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';
import { makeVideo, videoWorkDir } from './helpers/video.mjs';

const SLOT_SNAPSHOT = `(() => ({
  hidden: document.getElementById('slot-video-prepare').hidden,
  cancelHidden: document.getElementById('slot-video-prepare-cancel').hidden,
  status: document.getElementById('slot-video-prepare-status').textContent,
  spec: document.getElementById('asset-probe-spec').textContent,
  consoleErrors: document.body.dataset.consoleErrors,
}))()`;

function make10BitSource(seconds = 8) {
  const file = path.join(videoWorkDir(), `spec48-prepare-ui-10bit-${seconds}s.mp4`);
  if (!existsSync(file)) {
    const result = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=0x123456:s=1920x1080:r=30',
      '-t', String(seconds),
      '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-preset', 'ultrafast',
      '-x265-params', 'log-level=none',
      file,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, `合成 10 bit 样本失败：${result.stderr}`);
  }
  return file;
}

test(
  '浏览器：10 bit 规格行给出准备入口，确认弹窗含估时与占用，未确认不启动',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 用例' : false, timeout: 180000 },
  async (t) => {
    const dir = mkdtempSync(path.join(REPO_ROOT, 'out', `prepare-ui-${process.pid}-`));
    t.after(() => removeQuietly(t, dir));
    copyFileSync(make10BitSource(), path.join(dir, 'source.mp4'));
    const probe = probeVideoDetails(path.join(dir, 'source.mp4'));
    const project = readValidProject();
    project.sourceVideo = {
      path: 'source.mp4',
      probed: {
        width: probe.width,
        height: probe.height,
        sar: probe.sar,
        dar: probe.dar,
        rotation: probe.rotation,
        durationSec: probe.durationSec,
      },
    };
    project.tcx = {
      ...project.tcx,
      path: path.relative(dir, path.join(REPO_ROOT, 'activity_662602587.tcx')),
    };
    const projectFile = path.join(dir, 'project.json');
    writeFileSync(projectFile, JSON.stringify(project, null, 2));
    const relativeProject = path.relative(REPO_ROOT, projectFile).split(path.sep).join('/');

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await evaluate(cdp, sessionId, `(() => {
        document.getElementById('project-path').value = ${JSON.stringify(relativeProject)};
        document.getElementById('load').click();
        return true;
      })()`);
      await waitFor(
        cdp,
        sessionId,
        SLOT_SNAPSHOT,
        (value) => value?.hidden === false && /10 bit/.test(value.spec ?? ''),
        '载入 10 bit 工程后规格行出现准备入口',
      );

      await evaluate(cdp, sessionId, `(() => {
        window.__confirmMessages = [];
        window.confirm = (message) => { window.__confirmMessages.push(message); return false; };
        return true;
      })()`);
      await evaluate(cdp, sessionId, 'document.getElementById("slot-video-prepare").click()');
      await waitFor(
        cdp,
        sessionId,
        'window.__confirmMessages.length',
        (count) => count >= 1,
        '点击入口弹出确认框',
      );
      const message = await evaluate(cdp, sessionId, 'window.__confirmMessages[0]');
      assert.match(message, /预计用时：[\d.]+–[\d.]+ 分钟/);
      assert.match(message, /预计磁盘占用：[\d.]+–[\d.]+ GB/);

      // 未确认：入口仍在、没有进入进行中状态（服务端没有收到 POST）。
      await new Promise((resolve) => { setTimeout(resolve, 1200); });
      const declined = await evaluate(cdp, sessionId, SLOT_SNAPSHOT);
      assert.equal(declined.hidden, false);
      assert.doesNotMatch(declined.status, /进行中|已完成/);

      await evaluate(cdp, sessionId, 'window.confirm = () => true; true');
      await evaluate(cdp, sessionId, 'document.getElementById("slot-video-prepare").click()');
      const running = await waitFor(
        cdp,
        sessionId,
        SLOT_SNAPSHOT,
        (value) => /进行中|已完成/.test(value?.status ?? ''),
        '确认后任务状态进入进行中 / 已完成',
      );
      assert.equal(running.hidden, true, '有任务时不应再出现第二个入口');
      assert.equal(running.cancelHidden, false);

      await evaluate(cdp, sessionId, 'document.getElementById("slot-video-prepare-cancel").click()');
      const terminal = await waitFor(
        cdp,
        sessionId,
        SLOT_SNAPSHOT,
        (value) => /已取消|已完成|准备失败/.test(value?.status ?? ''),
        '取消后状态落到终态',
      );
      assert.equal(terminal.consoleErrors, '0');
    });
  },
);

test(
  '浏览器：派生物新鲜时规格行陈述已准备；换源后旧副本报过期并重新给出入口',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 用例' : false, timeout: 180000 },
  async (t) => {
    const dir = mkdtempSync(path.join(REPO_ROOT, 'out', `prepare-ui-ready-${process.pid}-`));
    t.after(() => removeQuietly(t, dir));
    copyFileSync(make10BitSource(1), path.join(dir, 'source.mp4'));
    const sourceProbe = probeVideoDetails(path.join(dir, 'source.mp4'));

    const derived = makeVideo({
      key: 'prepare-ui-8bit-derived', width: 1920, height: 1080, seconds: 1,
    });
    const derivedRelative = 'out/derived/source.8bit.mp4';
    mkdirSync(path.join(dir, 'out/derived'), { recursive: true });
    copyFileSync(derived, path.join(dir, derivedRelative));

    const project = readValidProject();
    project.sourceVideo = {
      path: 'source.mp4',
      probed: {
        width: sourceProbe.width,
        height: sourceProbe.height,
        sar: sourceProbe.sar,
        dar: sourceProbe.dar,
        rotation: sourceProbe.rotation,
        durationSec: sourceProbe.durationSec,
      },
      prepared: {
        path: derivedRelative,
        sourceDurationSec: sourceProbe.durationSec,
        durationSec: probeVideoDetails(derived).durationSec,
        bitDepth: 8,
        createdAt: '2026-12-13T01:02:03.000Z',
        params: 'ffmpeg -i source.mp4 -c:v libx264 -crf 14 -preset medium -pix_fmt yuv420p -c:a copy out/derived/source.8bit.mp4',
      },
    };
    project.tcx = {
      ...project.tcx,
      path: path.relative(dir, path.join(REPO_ROOT, 'activity_662602587.tcx')),
    };
    const projectFile = path.join(dir, 'project.json');
    writeFileSync(projectFile, JSON.stringify(project, null, 2));
    const relativeProject = path.relative(REPO_ROOT, projectFile).split(path.sep).join('/');
    const reload = `(() => {
      document.getElementById('project-path').value = ${JSON.stringify(relativeProject)};
      document.getElementById('load').click();
      return true;
    })()`;

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await evaluate(cdp, sessionId, reload);
      const ready = await waitFor(
        cdp,
        sessionId,
        SLOT_SNAPSHOT,
        (value) => /已准备 8 bit 副本/.test(value?.spec ?? ''),
        '新鲜派生物让规格行陈述已准备',
      );
      assert.equal(ready.hidden, true, '已准备时不应再出现转码入口');
      assert.doesNotMatch(ready.spec, /转成 8 bit|需先转码/);
      assert.match(ready.status, /已准备 8 bit 副本/);

      copyFileSync(make10BitSource(4), path.join(dir, 'other.mp4'));
      const changed = structuredClone(project);
      changed.sourceVideo.path = 'other.mp4';
      writeFileSync(projectFile, JSON.stringify(changed, null, 2));
      await evaluate(cdp, sessionId, reload);
      const stale = await waitFor(
        cdp,
        sessionId,
        SLOT_SNAPSHOT,
        (value) => /过期|重新准备/.test(value?.spec ?? ''),
        '换源后旧派生物被报过期',
      );
      assert.equal(stale.hidden, false, '过期时重新给出准备入口');
      assert.match(stale.status, /过期/);
      assert.doesNotMatch(stale.spec, /已准备 8 bit 副本/);
      assert.equal(stale.consoleErrors, '0');
    });
  },
);
