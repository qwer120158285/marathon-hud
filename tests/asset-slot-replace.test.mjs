/**
 * 「更换…」的可见性回归（ADR-0015 修订 1）。
 *
 * 这个按钮的反馈发生在按钮下方三百多像素的素材列表里：早先的实现既不搬运视野，
 * 又被 `dir !== ''` 的空目录守卫挡住——文件在授权根时（TCX 就是这种）永远跳不回去，
 * 连点两次则是逐字节相同的 DOM。三条用例各自对着一个病征：
 *
 * 1. 根目录文件点「更换…」必须真的跳回授权根，并把焦点交给列表；
 * 2. 矮窗口下列表必须被滚进视野，当前文件行带「当前」徽标，连点两次也要有反馈；
 * 3. 过滤视图 0 个同类文件时给空态与直达入口，不再播报「已隐藏 N 个其他文件」。
 *
 * 单独成一个文件而不是塞进 editor-ui-basics：那个文件的注释放着
 * 「单文件的真实 Chrome 总时长必须留在 --test-timeout 之内」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../editor/serve.mjs';
import { readValidProject } from './helpers/cli.mjs';
import { chrome, evaluate, waitFor, withEditorPage } from './helpers/editor-page.mjs';
import { makeVideo } from './helpers/video.mjs';
import { removeQuietly } from './helpers/cleanup.mjs';

/** 面板可观测快照：断言只取这几个字段，别绑死内部状态。 */
const SLOT_STATE = `(() => {
  const list = document.getElementById('asset-entries');
  const rect = list.getBoundingClientRect();
  const current = list.querySelector('li.current');
  return {
    crumbs: [...document.querySelectorAll('#asset-crumbs [data-crumb]')].map((b) => b.textContent).join('/'),
    note: document.getElementById('asset-filter-note').textContent,
    dir: document.getElementById('asset-dir-input').value,
    focused: document.activeElement?.id ?? '',
    pulsing: list.classList.contains('pulse'),
    listFullyVisible: rect.top >= 0 && rect.bottom <= innerHeight + 1,
    currentName: current?.dataset.name ?? null,
    currentBadge: current?.querySelector('.asset-tag.current')?.textContent ?? null,
    emptyNote: document.querySelector('.asset-empty-note')?.textContent ?? null,
    emptyGoto: document.querySelector('[data-empty-goto]')?.textContent ?? null,
    consoleErrors: document.body.dataset.consoleErrors,
  };
})()`;

const repoRelative = (absolute) => path.relative(REPO_ROOT, absolute).split(path.sep).join('/');

/** 载入指定工程，等素材面板的屏幕阅读器播报行反映出来。 */
async function loadProject(cdp, sessionId, relativeProject, pathPattern) {
  await evaluate(cdp, sessionId, `(() => {
    document.getElementById('project-path').value = ${JSON.stringify(relativeProject)};
    document.getElementById('load').click();
    return true;
  })()`);
  await waitFor(
    cdp,
    sessionId,
    'document.getElementById("asset-source-tcx").textContent',
    (value) => pathPattern.test(value ?? ''),
    '工程载入后素材面板反映新的 TCX 路径',
  );
}

/** 进到某个子目录，确保后续「跳回根」这件事可观测。 */
async function enterDir(cdp, sessionId, dir) {
  await evaluate(cdp, sessionId, `(() => {
    document.getElementById('asset-dir-input').value = ${JSON.stringify(dir)};
    document.getElementById('asset-go').click();
    return true;
  })()`);
  await waitFor(
    cdp,
    sessionId,
    'document.getElementById("asset-dir-input").value',
    (value) => value === dir,
    `浏览进入目录 ${dir}`,
  );
}

test(
  '浏览器：根目录里的 TCX 点「更换…」跳回授权根，并把焦点交给列表',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    const dir = path.join(REPO_ROOT, 'out', `slot-replace-root-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    t.after(() => removeQuietly(t, dir));

    // tcx.path 不带斜杠 → 所在目录就是授权根本身，也就是当初被空串守卫吞掉的那条路径。
    const project = readValidProject();
    project.sourceVideo = { path: 'ghost-root-video.mp4' };
    project.tcx = { path: 'ghost-root.tcx' };
    const projectFile = path.join(dir, 'project.json');
    writeFileSync(projectFile, JSON.stringify(project, null, 2));

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await loadProject(cdp, sessionId, repoRelative(projectFile), /ghost-root\.tcx/);
      await enterDir(cdp, sessionId, 'editor');

      await evaluate(cdp, sessionId, 'document.getElementById("slot-tcx-choose").click()');

      const after = await waitFor(
        cdp,
        sessionId,
        SLOT_STATE,
        (value) => value?.dir === '' && value?.focused === 'asset-entries',
        '点「更换…」后回到授权根并聚焦列表',
      );
      assert.equal(after.crumbs, 'marathon-hud');
      assert.match(after.note, /只显示 TCX 文件与目录/);
      assert.equal(after.consoleErrors, '0');
    });
  },
);

test(
  '浏览器：「更换…」把列表滚进视野、标出当前行，连点两次仍有反馈',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    const dir = path.join(REPO_ROOT, 'out', `slot-replace-reveal-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    t.after(() => removeQuietly(t, dir));

    const clip = path.join(dir, 'clip.mp4');
    copyFileSync(makeVideo({ key: 'slot-replace-1080x1920', width: 1080, height: 1920, seconds: 1 }), clip);

    const project = readValidProject();
    project.sourceVideo = { path: repoRelative(clip) };
    project.tcx = { path: 'ghost-root.tcx' };
    const projectFile = path.join(dir, 'project.json');
    writeFileSync(projectFile, JSON.stringify(project, null, 2));

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      // 700 px 高的窗口：素材列表原本在折叠线以下，不滚就看不见任何反馈。
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      }, sessionId);

      await loadProject(cdp, sessionId, repoRelative(projectFile), /ghost-root\.tcx/);
      await enterDir(cdp, sessionId, 'editor');

      await evaluate(cdp, sessionId, 'document.getElementById("slot-video-choose").click()');

      const first = await waitFor(
        cdp,
        sessionId,
        SLOT_STATE,
        (value) => value?.currentName === 'clip.mp4' && value?.listFullyVisible === true,
        '点「更换…」后当前视频行被滚进视野',
      );
      assert.equal(first.dir, repoRelative(dir));
      assert.equal(first.focused, 'asset-entries');
      assert.equal(first.pulsing, true);
      assert.equal(first.currentBadge, '当前');
      assert.equal(first.consoleErrors, '0');

      // 幂等点击：状态本就正确，但按钮必须仍然「有反应」——先主动丢焦点，再点一次。
      await evaluate(cdp, sessionId, 'document.getElementById("asset-entries").blur()');
      const blurred = await evaluate(cdp, sessionId, SLOT_STATE);
      assert.equal(blurred.focused, '');

      await evaluate(cdp, sessionId, 'document.getElementById("slot-video-choose").click()');
      const second = await waitFor(
        cdp,
        sessionId,
        SLOT_STATE,
        (value) => value?.focused === 'asset-entries',
        '第二次点「更换…」重新拿到焦点',
      );
      assert.equal(second.listFullyVisible, true);
      assert.equal(second.pulsing, true);
      assert.equal(second.consoleErrors, '0');
    });
  },
);

test(
  '浏览器：过滤视图没有同类文件时给空态与直达入口，不再播报「已隐藏」',
  { skip: chrome === null ? '未找到 Chrome，跳过编辑器 UI 冒烟' : false },
  async (t) => {
    const dir = path.join(REPO_ROOT, 'out', `slot-replace-empty-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    t.after(() => removeQuietly(t, dir));

    const project = readValidProject();
    project.sourceVideo = { path: 'ghost-root-video.mp4' };
    project.tcx = { path: 'ghost-root.tcx' };
    const projectFile = path.join(dir, 'project.json');
    writeFileSync(projectFile, JSON.stringify(project, null, 2));

    await withEditorPage(t, async ({ cdp, sessionId }) => {
      await loadProject(cdp, sessionId, repoRelative(projectFile), /ghost-root\.tcx/);
      // editor/ 里没有任何 TCX：点卡片只切过滤视图，不搬家，于是停在一个空结果上。
      await enterDir(cdp, sessionId, 'editor');
      await evaluate(cdp, sessionId, 'document.getElementById("slot-tcx").click()');

      const empty = await waitFor(
        cdp,
        sessionId,
        SLOT_STATE,
        (value) => value?.emptyNote !== null,
        '过滤视图给出空态',
      );
      assert.equal(empty.dir, 'editor');
      assert.doesNotMatch(empty.note, /已隐藏/);
      assert.match(empty.note, /这个目录没有 TCX 文件/);
      assert.match(empty.emptyNote, /这个目录里选不出运动记录/);
      assert.match(empty.emptyGoto, /去授权根目录/);

      await evaluate(cdp, sessionId, 'document.querySelector("[data-empty-goto]").click()');
      const jumped = await waitFor(
        cdp,
        sessionId,
        SLOT_STATE,
        (value) => value?.dir === '',
        '空态的直达入口把浏览带到授权根',
      );
      assert.equal(jumped.consoleErrors, '0');
    });
  },
);
