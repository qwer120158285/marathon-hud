/**
 * 原型外壳：状态、动作、切换器。
 *
 * 原型只做一件事 —— 让你对比页面骨架与素材选择器的形态。
 * 因此没有持久化、没有真实探测、没有真实渲染：所有写操作只改内存。
 */

import { h } from './dom.js';
import { BUILTIN_PRESETS, loadProject, browse, kindOf } from './data.js';
import { renderPicker } from './picker.js';
import { renderSkeleton, SKELETON_LABEL, PICKER_LABEL } from './skeletons.js';

const params = new URLSearchParams(location.search);
const app = document.getElementById('app');
const toastNode = document.getElementById('toast');
const timers = new Map();

const state = {
  skeleton: params.get('skeleton') ?? 'a',
  picker: params.get('picker') ?? 'a',
  step: 1,
  inspector: 'assets',
  selectedComponentId: null,
  projectPath: 'project.json',
  project: null,
  presets: BUILTIN_PRESETS,
  source: 'sample',
  roots: [],
  rootEntries: [],
  browse: null,
  treeOpen: {},
  treeCache: {},
  filter: 'all',
  dirty: false,
  task: {
    render: { state: 'idle', pct: 0 },
    preview: { state: 'idle', done: 0, events: [] },
  },
};

// ---------------------------------------------------------------------------
// 通用
// ---------------------------------------------------------------------------

function clock() {
  return new Date().toTimeString().slice(0, 8);
}

let toastTimer = null;
function toast(text) {
  toastNode.textContent = text;
  toastNode.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastNode.hidden = true; }, 2600);
}

const actions = {
  toast,

  setSkeleton(id) {
    if (state.skeleton === id) return;
    state.skeleton = id;
    state.selectedComponentId = null;
    if (id === 'c') state.inspector = 'assets';
    syncUrl();
    render();
  },

  setPicker(id) {
    state.picker = id;
    state.browse = null;
    syncUrl();
    render();
  },

  setStep(step) {
    state.step = step;
    state.selectedComponentId = null;
    render();
  },

  setInspector(key) {
    state.inspector = key;
    state.selectedComponentId = null;
    render();
  },

  selectComponent(id) {
    state.selectedComponentId = state.selectedComponentId === id ? null : id;
    render();
  },

  toggleComponent(id) {
    const component = (state.project?.layout?.components ?? []).find((item) => item.id === id);
    if (!component) return;
    component.visible = component.visible === false;
    state.dirty = true;
    render();
  },

  setPreset(id) {
    if (state.project === null) return;
    state.project.layout.sourcePresetId = id;
    state.dirty = true;
    render();
  },

  setOffset(value) {
    if (state.project === null) return;
    state.project.alignmentOffsetMs = value;
    state.dirty = true;
    render();
  },

  setOutputPath(value) {
    if (state.project === null) return;
    state.project.output.path = value;
    state.dirty = true;
    render();
  },

  setFilter(key) {
    state.filter = key;
    render();
  },

  save() {
    toast('原型不写盘：真实实现走 PUT /api/project，并在落盘前做联合校验');
  },

  openBrowse(slot) {
    state.browse = {
      slot,
      dir: '',
      entries: state.rootEntries,
      loading: false,
      errors: [],
    };
    state.filter = 'all';
    render();
  },

  closeBrowse() {
    state.browse = null;
    render();
  },

  async navigate(dir) {
    if (state.browse === null) return;
    state.browse.loading = true;
    state.browse.errors = [];
    render();
    const result = await browse(dir);
    state.browse.loading = false;
    if (!result.ok) {
      state.browse.errors = result.errors;
    } else {
      state.browse.dir = result.dir;
      state.browse.entries = result.entries;
      state.roots = result.roots;
      state.treeCache[result.dir] = result.entries;
      if (result.dir !== '') state.treeOpen[result.dir] = true;
    }
    render();
  },

  async expandTree(dir) {
    state.treeOpen[dir] = state.treeOpen[dir] !== true;
    if (state.treeOpen[dir] && state.treeCache[dir] === undefined) {
      const result = await browse(dir);
      if (result.ok) {
        state.treeCache[dir] = result.entries;
        state.roots = result.roots;
      } else {
        state.treeCache[dir] = [];
      }
    }
    render();
  },

  choose(entry) {
    const kind = kindOf(entry);
    if (kind === null || state.project === null) return;
    if (kind === 'video') {
      state.project.sourceVideo = { path: entry.path, probed: null };
    } else {
      state.project.tcx = { path: entry.path };
    }
    state.dirty = true;
    state.browse = null;
    toast(`已选择${kind === 'video' ? '源视频' : '运动记录'}：${entry.path}（仅内存）`);
    render();
  },

  startTask(kind) {
    if (state.skeleton === 'c' && kind === 'preview') state.inspector = 'preview';
    clearInterval(timers.get(kind));

    if (kind === 'render') {
      const startedAt = Date.now();
      const task = { state: 'running', pct: 0, stage: 'rendering', startedAt };
      state.task.render = task;
      timers.set(kind, setInterval(() => {
        const elapsed = Date.now() - startedAt;
        task.pct = Math.min(100, (elapsed / 11000) * 100);
        task.stage = task.pct < 12 ? 'preparing' : task.pct < 94 ? 'rendering' : 'finalizing';
        if (task.pct >= 100) {
          clearInterval(timers.get(kind));
          task.state = 'done';
          task.pct = 100;
          task.elapsedMs = elapsed;
        }
        render();
      }, 200));
      render();
      return;
    }

    const total = 7;
    const task = { state: 'running', done: 0, stage: 'preparing', events: [] };
    state.task.preview = task;
    const push = (text) => {
      task.events.push({ at: clock(), text });
      if (task.events.length > 40) task.events.shift();
    };
    push('预览开始：准备渲染上下文');
    let index = 0;
    task.stage = 'rendering';
    push('进入抽帧阶段：共 7 张');
    timers.set(kind, setInterval(() => {
      index += 1;
      task.done = index;
      push(`第 ${index}/7 张完成 · 帧 ${Math.round((index / total) * 49390)}`);
      if (index >= total) {
        clearInterval(timers.get(kind));
        task.stage = 'finalizing';
        push('写 manifest、对齐产物事实');
        setTimeout(() => {
          task.state = 'done';
          task.stage = 'done';
          push('预览完成：7 张全部就绪');
          render();
        }, 600);
      }
      render();
    }, 700));
    render();
  },

  stopTask(kind) {
    clearInterval(timers.get(kind));
    state.task[kind] = kind === 'render'
      ? { state: 'idle', pct: 0 }
      : { state: 'idle', done: 0, events: state.task.preview.events };
    toast('已取消（原型只停本地定时器）');
    render();
  },
};

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function captureScroll() {
  return [...app.querySelectorAll('.sidebar, .step-wrap, .inspector, .rail, .browse-list, .tree')]
    .map((node) => node.scrollTop);
}

function restoreScroll(values) {
  const nodes = [...app.querySelectorAll('.sidebar, .step-wrap, .inspector, .rail, .browse-list, .tree')];
  nodes.forEach((node, index) => {
    if (values[index] !== undefined) node.scrollTop = values[index];
  });
}

function render() {
  const scrolls = captureScroll();
  const picker = () => renderPicker(state.picker, state, actions);
  app.replaceChildren(renderSkeleton(state.skeleton, state, actions, picker));
  restoreScroll(scrolls);
  paintSwitcher();
}

function paintSwitcher() {
  for (const [group, values] of [['skeleton', SKELETON_LABEL], ['picker', PICKER_LABEL]]) {
    const host = document.getElementById(`switch-${group}`);
    host.replaceChildren(...Object.entries(values).map(([key, label]) => h(
      'button',
      {
        class: `seg-btn${state[group] === key ? ' on' : ''}`,
        type: 'button',
        text: label,
        onclick: () => (group === 'skeleton' ? actions.setSkeleton(key) : actions.setPicker(key)),
      },
    )));
  }
  const host = document.getElementById('datasource');
  host.textContent = state.source === 'sample'
    ? '示例数据（未连接本地服务）'
    : `真实数据 · ${state.projectPath}`;
  host.dataset.state = state.source;
}

function syncUrl() {
  const next = new URL(location.href);
  next.searchParams.set('skeleton', state.skeleton);
  next.searchParams.set('picker', state.picker);
  history.replaceState(null, '', next);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const loaded = await loadProject('project.json');
state.project = loaded.project;
state.source = loaded.source;
if (loaded.project === null) {
  toast(`读取工程失败：${loaded.errors.join('；')}`);
}

const rootBrowse = await browse('');
state.roots = rootBrowse.roots;
state.rootEntries = rootBrowse.entries;
state.treeCache[''] = rootBrowse.entries;

// 评审便利：?browse=video 直接展开该槽位的浏览层，省得每次手点。
const presetBrowse = params.get('browse');
if (presetBrowse === 'video' || presetBrowse === 'tcx') actions.openBrowse(presetBrowse);

// 深链：?step=3 直达分步页的出片页，?inspector=calibrate 直达工作台的校准阶段。
const presetStep = Number(params.get('step'));
if (Number.isInteger(presetStep) && presetStep >= 1 && presetStep <= 3) state.step = presetStep;
const presetInspector = params.get('inspector');
if (['assets', 'calibrate', 'layout', 'render', 'preview'].includes(presetInspector)) {
  state.inspector = presetInspector;
}
// 深链也不能绕过门禁：素材没选齐就退回素材页。
if (state.inspector === 'calibrate'
  && !(state.project?.sourceVideo?.path && state.project?.tcx?.path)) {
  state.inspector = 'assets';
}

render();
