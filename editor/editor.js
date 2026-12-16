/**
 * 浏览器编辑器主程序：只做事件绑定、DOM 渲染与画布合成。
 *
 * 两条硬边界（本票验收项）：
 * 1. 几何计算全部调用 shared/ 的纯函数与 editor/layout-edit.js 的薄组合层，
 *    本文件不重算格边长、安全区、锚点或联合校验；
 * 2. 预览就是共享 HUD 核心（core/hud-core.mjs）的 renderMetrics 输出，编辑器只在其上叠加网格、组件轮廓等编辑辅助线。
 *
 * 依据 ADR 0006：原生 HTML/CSS/JS，零构建、不引框架。
 */
import { BUILTIN_PRESETS, BUILTIN_PRESET_IDS, projectPreset, resolvePreset } from '../shared/presets.js';
import { createHudRenderer } from '../core/hud-core.mjs';
import {
  formatFadeSummary,
  normalizeFade,
  resolveFade,
} from '../shared/fade.js';
import { describeOverflow, resolveComponentRect, safeAreaOverflow } from '../shared/layout.js';
import { formatNumber } from '../shared/format.js';
import { assetExtension, classifyAsset } from '../shared/asset-types.js';
import { subcomponentsOf } from '../shared/subcomponents.js';
import { createCanvas, registerFonts } from './preview.js';
import {
  changeLayer,
  commitComponent,
  layoutRects,
  replaceComponent,
  resizeRect,
  serializeProject,
  setSubcomponent,
  setVisible,
  toCandidateComponent,
  translateRect,
  validateCandidate,
} from './layout-edit.js';

const COMPONENT_LABELS = {
  route: '路线',
  progress: '进度',
  metrics: '指标卡',
  weather: '天气',
};

/** 渲染三阶段的中文名：与 CLI 进度协议（cli/progress.mjs）一一对应。 */
const RENDER_STAGE_LABELS = {
  preparing: '准备中',
  rendering: '渲染中',
  finalizing: '收尾中',
};

/** 编辑辅助线颜色（不进入预览像素）。 */
const GRID_COLOR = 'rgba(255, 255, 255, 0.11)';
const PLACEABLE_COLOR = 'rgba(110, 200, 255, 0.42)';
const SAFE_AREA_COLOR = 'rgba(240, 180, 41, 0.9)';
const SELECTED_COLOR = '#ffd166';
const OVERFLOW_COLOR = 'rgba(255, 92, 92, 0.95)';

/** 角点把手的边长与命中半径（预设像素）。 */
const HANDLE_SIZE = 26;
const HANDLE_HIT = 22;

const ui = {
  canvas: document.getElementById('preview'),
  stage: document.getElementById('stage'),
  wrap: document.getElementById('canvas-wrap'),
  readout: document.getElementById('readout'),
  // ADR 0019：画布预设只读展示，不再是可切换的控件。
  canvasPreset: document.getElementById('canvas-preset'),
  projectPath: document.getElementById('project-path'),
  projectMeta: document.getElementById('project-meta'),
  load: document.getElementById('load'),
  save: document.getElementById('save'),
  quit: document.getElementById('quit'),
  shutdownOverlay: document.getElementById('shutdown-overlay'),
  shutdownText: document.getElementById('shutdown-text'),
  gridToggle: document.getElementById('grid-toggle'),
  componentList: document.getElementById('component-list'),
  summary: document.getElementById('validation-summary'),
  warnings: document.getElementById('warnings'),
  errors: document.getElementById('errors'),
  consoleErrors: document.getElementById('console-errors'),
  renderPresetName: document.getElementById('render-preset-name'),
  renderOut: document.getElementById('render-out'),
  renderStart: document.getElementById('render-start'),
  renderPause: document.getElementById('render-pause'),
  renderCancel: document.getElementById('render-cancel'),
  fadeInEnabled: document.getElementById('fade-in-enabled'),
  fadeInMs: document.getElementById('fade-in-ms'),
  fadeOutEnabled: document.getElementById('fade-out-enabled'),
  fadeOutMs: document.getElementById('fade-out-ms'),
  fadeSummary: document.getElementById('fade-summary'),
  timezone: document.getElementById('timezone-input'),
  timezoneNote: document.getElementById('timezone-note'),
  timezoneErrors: document.getElementById('timezone-errors'),
  fadeErrors: document.getElementById('fade-errors'),
  fadeWarnings: document.getElementById('fade-warnings'),
  renderStatus: document.getElementById('render-status'),
  renderErrors: document.getElementById('render-errors'),
  renderReport: document.getElementById('render-report'),
  ftpPanel: document.getElementById('ftp-panel'),
  ftpToggle: document.getElementById('ftp-toggle'),
  ftpBody: document.getElementById('ftp-body'),
  ftpHost: document.getElementById('ftp-host'),
  ftpPort: document.getElementById('ftp-port'),
  ftpAnonymous: document.getElementById('ftp-anonymous'),
  ftpCredentials: document.getElementById('ftp-credentials'),
  ftpUser: document.getElementById('ftp-user'),
  ftpPassword: document.getElementById('ftp-password'),
  ftpBrowse: document.getElementById('ftp-browse'),
  ftpDirs: document.getElementById('ftp-dirs'),
  ftpDirStatus: document.getElementById('ftp-dir-status'),
  ftpOverwriteWarning: document.getElementById('ftp-overwrite-warning'),
  ftpAutoDelete: document.getElementById('ftp-auto-delete'),
  ftpAutoDeleteWarning: document.getElementById('ftp-auto-delete-warning'),
  ftpSend: document.getElementById('ftp-send'),
  ftpCancel: document.getElementById('ftp-cancel'),
  ftpStatus: document.getElementById('ftp-status'),
  ftpErrors: document.getElementById('ftp-errors'),
  cleanupStart: document.getElementById('cleanup-start'),
  cleanupStatus: document.getElementById('cleanup-status'),
  cleanupFailures: document.getElementById('cleanup-failures'),
  previewFrames: document.getElementById('preview-frames'),
  previewStart: document.getElementById('preview-start'),
  previewHint: document.getElementById('preview-hint'),
  previewStatus: document.getElementById('preview-status'),
  previewErrors: document.getElementById('preview-errors'),
  previewGrid: document.getElementById('preview-grid'),
  previewSegbar: document.getElementById('preview-segbar'),
  previewNow: document.getElementById('preview-now'),
  previewFeed: document.getElementById('preview-feed'),
  previewViewer: document.getElementById('preview-viewer'),
  viewerImage: document.getElementById('viewer-image'),
  viewerFrame: document.getElementById('viewer-frame'),
  viewerTime: document.getElementById('viewer-time'),
  viewerIndex: document.getElementById('viewer-index'),
  assetRoots: document.getElementById('asset-roots'),
  assetDirInput: document.getElementById('asset-dir-input'),
  assetGo: document.getElementById('asset-go'),
  assetUp: document.getElementById('asset-up'),
  assetEntries: document.getElementById('asset-entries'),
  assetStatus: document.getElementById('asset-status'),
  assetSourceVideo: document.getElementById('asset-source-video'),
  assetSourceTcx: document.getElementById('asset-source-tcx'),
  assetProbeSpec: document.getElementById('asset-probe-spec'),
  assetProbeTcxSpec: document.getElementById('asset-probe-tcx-spec'),
  assetCrumbs: document.getElementById('asset-crumbs'),
  assetBrowseAll: document.getElementById('asset-browse-all'),
  assetFilterNote: document.getElementById('asset-filter-note'),
  slotVideo: document.getElementById('slot-video'),
  slotTcx: document.getElementById('slot-tcx'),
  slotVideoSub: document.getElementById('slot-video-sub'),
  slotTcxSub: document.getElementById('slot-tcx-sub'),
  slotVideoState: document.getElementById('slot-video-state'),
  slotTcxState: document.getElementById('slot-tcx-state'),
  slotVideoPath: document.getElementById('slot-video-path'),
  slotTcxPath: document.getElementById('slot-tcx-path'),
  slotVideoPrepare: document.getElementById('slot-video-prepare'),
  slotVideoPrepareCancel: document.getElementById('slot-video-prepare-cancel'),
  slotVideoPrepareStatus: document.getElementById('slot-video-prepare-status'),
  prepareErrors: document.getElementById('prepare-errors'),
  slotVideoChoose: document.getElementById('slot-video-choose'),
  slotTcxChoose: document.getElementById('slot-tcx-choose'),
  stageNav: document.getElementById('stage-nav'),
  statusStage: document.getElementById('status-stage'),
  statusProject: document.getElementById('status-project'),
  statusTask: document.getElementById('status-task'),
  statusHint: document.getElementById('status-hint'),
  calibrateGate: document.getElementById('calibrate-gate'),
  calibrateOpen: document.getElementById('calibrate-open'),
  calibrateSkip: document.getElementById('calibrate-skip'),
  renderCalibrationHint: document.getElementById('render-calibration-hint'),
  offsetCreationTime: document.getElementById('offset-creation-time'),
  offsetFirstSample: document.getElementById('offset-first-sample'),
  offsetDelta: document.getElementById('offset-delta'),
  offsetSource: document.getElementById('offset-source'),
  offsetSuggestion: document.getElementById('offset-suggestion'),
  offsetReason: document.getElementById('offset-reason'),
  offsetCurrent: document.getElementById('offset-current'),
  offsetInput: document.getElementById('offset-input'),
  offsetApply: document.getElementById('offset-apply'),
  offsetSave: document.getElementById('offset-save'),
};

const state = {
  /** 当前载入的项目路径（相对仓库根）。 */
  projectPath: 'project.json',
  project: null,
  /** 当前编辑预设（shared/presets.js 解析结果）。 */
  preset: null,
  /** 固定示例采样（tests/fixtures/sample.json 的 full 样本）。 */
  metrics: null,
  /** 示意活动的整场数据（轨迹、Lap、总距离），路线与进度组件要用。 */
  activity: null,
  gridVisible: true,
  /** 已请求退出：停掉轮询，界面不再响应任务状态变化。 */
  quitting: false,
  selectionId: null,
  /** 拖动 / Resize 的临时状态；提交前不改布局。 */
  drag: null,
  previewRenderer: null,
  previewError: null,
  scale: 1,
  dirty: false,
  lastSavedAt: null,
  /** 首帧统计一次非透明像素，作为「预览真的画出来了」的运行时证据。 */
  pixelProbePending: true,
  runtimeErrors: [],
  serverErrors: [],
  actionError: null,
  /** 渲染任务来自 GET /api/render；null 表示本服务进程还没有任务。 */
  renderTask: null,
  /** 轮询定时器与在途请求标记；切换项目时必须清掉，避免旧任务覆盖新页面。 */
  renderPollingTimer: null,
  renderPollingInFlight: false,
  /** 启动请求被拒（409 / 403 / 422）的原因，保留到下一次启动。 */
  renderActionErrors: [],
  /** 输出框被用户改过后，不再用项目配置的默认值覆盖。 */
  renderOutTouched: false,
  /** 成片交付（#61）：独立任务槽与只读远程目录选择，只存会话内存。 */
  ftpTask: null,
  /** #64：自动删除只在当前页面会话内记住，绝不写工程配置或浏览器存储。 */
  ftpAutoDelete: ui.ftpAutoDelete.checked === true,
  ftpPollingTimer: null,
  ftpPollingInFlight: false,
  ftpActionErrors: [],
  ftpDir: '/',
  ftpDirs: [],
  ftpFiles: [],
  ftpDirStatus: '尚未浏览远程目录',
  ftpDirErrors: [],
  /** 抽帧预览任务（#42）：与正式渲染分开保存，预览失败不覆盖渲染报告。 */
  previewTask: null,
  previewPollingTimer: null,
  previewPollingInFlight: false,
  previewActionErrors: [],
  /** 8 bit 派生物准备任务（#52）：独立单例，与渲染 / 预览状态互不覆盖。 */
  prepareTask: null,
  preparePollingTimer: null,
  preparePollingInFlight: false,
  prepareActionErrors: [],
  /** GET /api/prepare 的最新准入结论（估时、派生物新鲜度）与视频探测事实。 */
  prepareSnapshot: null,
  /** 转码成功后必须先从服务端重载工程（CLI 已写入 prepared），在此之前不允许保存。 */
  prepareReloadPending: false,
  videoProbe: null,
  /** 大图查看器：当前选中的图片下标；null 表示未打开。 */
  previewViewerIndex: null,
  /** 淡入淡出输入被拒的原因（与 Schema 同口径的 UI 兜底）；保存成功后清空。 */
  fadeErrors: [],
  /** 时区输入的错误；空数组表示当前值是合法的工程时区。 */
  timezoneErrors: [],
  /** 素材面板：授权根（真实路径）、当前相对目录、表项与只读浏览的结果/错误。 */
  assetRoots: [],
  assetDir: '',
  assetEntries: [],
  assetStatus: '',
  assetErrors: [],
  /** 当前工作阶段（左导航）。检查器按它决定显示哪几块面板。 */
  stage: 'assets',
  /** 素材浏览的过滤目标：'video' | 'tcx' | null（null = 全部文件，也是初始态）。 */
  assetSlot: null,
  /** 目录分组是否展开：默认收起，先让视频与 TCX 露出来。 */
  dirExpanded: false,
  /** 「其他文件」分组是否展开：同样是默认收起。 */
  othersExpanded: false,
  /** 最近一次探测到的规格（纯展示；是否被写回以 project.sourceVideo / project.tcx 为准）。 */
  assetProbeSpec: '',
  assetProbeTcxSpec: '',
  /** 最近一次视频探测返回的建议偏移量依据（独立字段，不写进 project.json）。 */
  offsetSuggestion: null,
  /** 用户正在输入的对齐偏移草稿；null 表示跟随已保存的 alignmentOffsetMs。 */
  offsetDraft: null,
};

const components = () => state.project?.layout?.components ?? [];
const presetName = (id) => BUILTIN_PRESETS[id]?.displayName ?? id;
const selectedComponent = () => components().find((item) => item.id === state.selectionId) ?? null;

/**
 * 工作阶段：素材 → 校准 → 布局 → 出片 → 预览。
 *
 * 只有「校准」带门槛（两个素材槽位都已选定），其余阶段互不阻拦：
 * 不校准也能直接布局与出片，偏移量停在建议值，见 ADR 0015。
 */
const STAGES = [
  { key: 'assets', label: '素材', sub: '视频与运动记录', gate: null },
  { key: 'calibrate', label: '校准', sub: '对齐偏移（可选）', gate: 'assets' },
  { key: 'layout', label: '布局', sub: '组件与联合校验', gate: null },
  { key: 'render', label: '出片', sub: '编码与淡入淡出', gate: null },
  { key: 'preview', label: '预览', sub: '抽帧与活动流', gate: null },
];

/** 两个素材槽位是否都已选定：校准阶段唯一的门槛。 */
function assetsReady() {
  return Boolean(state.project?.sourceVideo?.path && state.project?.tcx?.path);
}

/** 切换阶段；未选齐素材时拒绝进入校准，返回 false 让调用方不必猜测。 */
function setStage(stage, { force = false } = {}) {
  const target = STAGES.find((item) => item.key === stage) ?? STAGES[0];
  if (!force && target.gate === 'assets' && !assetsReady()) return false;
  state.stage = target.key;
  document.body.dataset.stage = target.key;
  renderRail();
  renderStatusbar();
  // 建议值只活在内存里，进校准阶段时补一次（只读探测，不写回工程）。
  if (target.key === 'calibrate') refreshOffsetSuggestion();
  return true;
}

function renderRail() {
  const ready = assetsReady();
  ui.stageNav.replaceChildren(...STAGES.map((item) => {
    const locked = item.gate === 'assets' && !ready;
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.stage = item.key;
    button.className = `rail-item${state.stage === item.key ? ' on' : ''}`;
    button.disabled = locked;
    if (locked) button.title = '先选齐源视频与运动记录文件';

    const label = document.createElement('span');
    label.className = 'rail-label';
    label.textContent = item.label;
    const sub = document.createElement('span');
    sub.className = 'rail-sub';
    sub.textContent = locked ? '待选齐素材' : item.sub;
    button.append(label, sub);
    li.append(button);
    return li;
  }));
}

/** 底部状态栏：阶段、工程存盘状态、进行中的任务、当前偏移量。 */
function renderStatusbar() {
  const stage = STAGES.find((item) => item.key === state.stage) ?? STAGES[0];
  ui.statusStage.textContent = `阶段：${stage.label}`;

  if (state.project === null) {
    ui.statusProject.textContent = '尚未载入';
  } else if (state.dirty) {
    ui.statusProject.textContent = `${state.projectPath} · 有未保存修改`;
  } else {
    ui.statusProject.textContent = state.lastSavedAt === null
      ? state.projectPath
      : `${state.projectPath} · 已保存 ${state.lastSavedAt}`;
  }

  const running = [];
  const render = state.renderTask;
  if (render?.status === 'running') {
    running.push(`渲染${render.paused === true ? '已暂停' : `：${RENDER_STAGE_LABELS[render.stage] ?? '进行中'}`}`);
  }
  const preview = state.previewTask;
  if (preview?.status === 'running') {
    running.push(`预览：${RENDER_STAGE_LABELS[preview.stage] ?? '进行中'}`);
  }
  ui.statusTask.textContent = running.length > 0 ? running.join(' · ') : '空闲';
  ui.statusTask.classList.toggle('busy', running.length > 0);

  ui.statusHint.textContent = state.project === null
    ? ''
    : `对齐偏移 ${state.project.alignmentOffsetMs ?? 0} ms`;
}

/** 所有「像素矩形 → 格位」的提交都走这里；调用方只需要给指针位移。 */
function componentRect(component) {
  return resolveComponentRect(component, state.preset);
}

// ---------------------------------------------------------------------------
// 载入与保存
// ---------------------------------------------------------------------------

const projectApiUrl = (projectPath) => `/api/project?path=${encodeURIComponent(projectPath)}`;

/** 载入固定示意数据；指标数值不随配置保存，只用于预览。 */
async function loadSample() {
  const response = await fetch(new URL('../tests/fixtures/sample.json', import.meta.url));
  if (!response.ok) throw new Error(`示例采样读取失败（HTTP ${response.status}）`);
  const sample = await response.json();
  const entry = sample.samples.find((item) => item.id === 'full') ?? sample.samples[0];
  if (entry === undefined) throw new Error('示例采样为空');
  state.metrics = entry.metrics;
  state.activity = sample.activity ?? null;
}

async function loadProject(projectPath) {
  stopRenderPolling();
  stopPreviewPolling();
  stopPreparePolling();
  stopFtpPolling();
  state.ftpTask = null;
  state.ftpActionErrors = [];
  state.ftpDir = '/';
  state.ftpDirs = [];
  state.ftpFiles = [];
  state.ftpDirStatus = '尚未浏览远程目录';
  state.ftpDirErrors = [];
  state.prepareTask = null;
  state.prepareActionErrors = [];
  state.prepareSnapshot = null;
  state.prepareReloadPending = false;
  state.videoProbe = null;
  state.renderTask = null;
  state.renderActionErrors = [];
  state.renderOutTouched = false;
  state.previewTask = null;
  state.previewActionErrors = [];

  const response = await fetch(projectApiUrl(projectPath));
  const body = await response.json().catch(() => ({
    ok: false,
    errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
  }));
  if (!response.ok || body.ok !== true) {
    throw new Error(`载入失败：${(body.errors ?? [`HTTP ${response.status}`]).join('；')}`);
  }

  state.project = body.project;
  state.projectPath = body.path;
  state.preset = resolvePreset(projectPreset(body.project));
  state.selectionId = null;
  state.drag = null;
  state.serverErrors = [];
  state.actionError = null;
  state.runtimeErrors = [];
  state.dirty = false;
  state.lastSavedAt = null;
  state.pixelProbePending = true;
  state.assetErrors = [];
  state.assetProbeSpec = '';
  state.assetProbeTcxSpec = '';
  state.offsetSuggestion = null;
  state.offsetDraft = null;
  ui.projectPath.value = body.path;

  refresh();
  // 任务状态以服务端为准：刷新页面或重载项目后都要重新查一次，不能停在「尚未启动」。
  await syncRenderTaskFromServer();
  await syncPreviewTaskFromServer();
  await syncPrepareTaskFromServer();
  await syncFtpTaskFromServer();
}

/**
 * 保存：先对全部目标预设联合校验，通过后才 PUT；服务端再用同一份 Schema 复核。
 * 任何一步失败都把错误文本留在界面上，不静默吞掉。
 */
async function saveProject() {
  if (state.project === null) return false;

  // 转码完成后内存副本可能落后于磁盘（CLI 刚写了 prepared）：先重载，重载失败就不保存，
  // 否则会把 sourceVideo.prepared 这条记录抹掉（#52 评审）。
  if (state.prepareReloadPending && !(await reloadProjectAfterPrepare())) {
    state.actionError = '准备完成后无法重新载入工程，已暂缓保存；请稍后重试或重新载入工程';
    renderValidation();
    return false;
  }

  const presets = BUILTIN_PRESET_IDS.map(resolvePreset);
  const result = validateCandidate(state.project, presets);
  state.serverErrors = [];
  state.actionError = null;

  if (!result.ok) {
    renderValidation();
    ui.summary.classList.remove('good');
    ui.summary.classList.add('bad');
    ui.summary.textContent = `保存已拒绝：${result.errors.length} 处越界（${result.errors
      .map((error) => `${error.presetId ?? '布局'} / ${error.componentId ?? '—'}`)
      .join('、')}）`;
    return false;
  }

  // 越界之外还有一类「校验放行、渲染放不下」：进度卡、指标卡、天气卡的内容高度只在绘制期算得出来。
  // 预览刚刚按当前布局渲染过，它失败就等于这份布局出不了片，直接拒绝保存。
  if (state.previewError !== null) {
    renderValidation();
    ui.summary.classList.remove('good');
    ui.summary.classList.add('bad');
    ui.summary.textContent = `保存已拒绝：${state.previewError}`;
    return false;
  }

  ui.save.disabled = true;
  try {
    const response = await fetch(projectApiUrl(state.projectPath), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: serializeProject(state.project),
    });
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));

    if (!response.ok || body.ok !== true) {
      state.serverErrors = body.errors ?? [`HTTP ${response.status}`];
      renderValidation();
      ui.summary.classList.remove('good');
      ui.summary.classList.add('bad');
      ui.summary.textContent = `保存被服务端拒绝（HTTP ${response.status}）`;
      return false;
    }

    state.project = body.project;
    state.dirty = false;
    state.lastSavedAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    refresh();
    ui.summary.classList.remove('bad');
    ui.summary.classList.add('good');
    ui.summary.textContent = `已保存 ${body.path}：画布预设联合校验通过（${components().length} 个组件）`;
    return true;
  } catch (error) {
    state.serverErrors = [`保存请求失败：${error.message}`];
    renderValidation();
    return false;
  } finally {
    ui.save.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 渲染：预览 → 网格 → 组件轮廓 → 把手
// ---------------------------------------------------------------------------

/**
 * 重建共享 HUD 渲染器；布局、预设或示例数据变化时重建。
 *
 * 编辑器没有播放时间轴，核心只用 `renderMetrics` 合成当前示意指标这一帧；
 * 静态层仍由核心内部预绘，浏览器适配层只提供 createCanvas（ADR-0001 / ADR-0007）。
 */
function rebuildPreview() {
  if (state.project === null || state.preset === null) return;

  try {
    state.previewRenderer = createHudRenderer({
      preset: state.preset,
      components: components(),
      metrics: state.metrics ?? {},
      activity: state.activity ?? undefined,
      // 天气是静态覆盖：快照与时区都来自工程配置，编辑器不取数。
      weatherSnapshot: state.project.weatherSnapshot,
      timezone: state.project.timezone,
      createCanvas,
    });
    state.previewError = null;
  } catch (error) {
    state.previewRenderer = null;
    state.previewError = error.message;
  }
}

/** 按视口等比缩放画布；内部坐标仍是画布预设像素。 */
function applyScale() {
  const padding = 36;
  const availableWidth = Math.max(80, ui.stage.clientWidth - padding);
  const availableHeight = Math.max(80, ui.stage.clientHeight - padding);
  const fit = Math.min(availableWidth / state.preset.width, availableHeight / state.preset.height);

  state.scale = Math.min(1, Math.max(0.05, fit));
  const cssWidth = Math.round(state.preset.width * state.scale);
  const cssHeight = Math.round(state.preset.height * state.scale);

  if (ui.canvas.width !== state.preset.width) ui.canvas.width = state.preset.width;
  if (ui.canvas.height !== state.preset.height) ui.canvas.height = state.preset.height;
  ui.canvas.style.width = `${cssWidth}px`;
  ui.canvas.style.height = `${cssHeight}px`;
  ui.wrap.style.width = `${cssWidth}px`;
  ui.wrap.style.height = `${cssHeight}px`;
}

/** 主绘制：先由共享核心合成 HUD 帧，再叠加编辑辅助线。 */
function draw() {
  if (state.project === null || state.preset === null) return;

  const ctx = ui.canvas.getContext('2d');
  ctx.clearRect(0, 0, state.preset.width, state.preset.height);

  if (state.previewRenderer !== null) {
    // 核心只画到自己的复用画布；编辑器把它整张贴到预览画布上，再画辅助线。
    const hud = state.previewRenderer.renderMetrics(state.metrics ?? {});
    ctx.drawImage(hud.canvas, 0, 0);
  } else {
    drawPreviewFallback(ctx);
  }

  if (state.pixelProbePending && state.previewRenderer !== null) {
    probeRenderedPixels(ctx);
    state.pixelProbePending = false;
  }

  if (state.gridVisible || state.drag !== null) drawGrid(ctx);
  drawComponentOutlines(ctx);
  drawSelectionHandles(ctx);
  renderReadout();
}

/** 预览不可用时不留白屏：画出原因，编辑与保存仍可继续。 */
function drawPreviewFallback(ctx) {
  const { width, height } = state.preset;
  ctx.save();
  ctx.fillStyle = 'rgba(255, 92, 92, 0.12)';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#ffc9c9';
  ctx.font = '600 32px Inter';
  ctx.textAlign = 'center';
  ctx.fillText('预览暂不可用', width / 2, height / 2 - 24);
  ctx.font = '400 22px Inter';
  ctx.fillText(state.previewError ?? '未知原因', width / 2, height / 2 + 24);
  ctx.restore();
}

/** 统计非透明像素；只在首帧调用一次，用来确认预览确实画出了内容。 */
function probeRenderedPixels(ctx) {
  const { width, height } = state.preset;
  const { data } = ctx.getImageData(0, 0, width, height);
  let count = 0;
  for (let index = 3; index < data.length; index += 4) {
    if (data[index] > 0) count += 1;
  }
  document.body.dataset.renderedPixels = String(count);
}

/**
 * 网格线：铺满整张画布；可放置格位范围用更亮的线单独标出；安全区用虚线框。
 * 所有数值都来自 shared/presets.js 的解析结果，这里不做第二套换算。
 */
function drawGrid(ctx) {
  const { cellSize, grid, placeable, safeArea } = state.preset;
  ctx.save();

  ctx.strokeStyle = GRID_COLOR;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let col = 0; col <= grid.cols; col += 1) {
    const x = col * cellSize;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, grid.rows * cellSize);
  }
  for (let row = 0; row <= grid.rows; row += 1) {
    const y = row * cellSize;
    ctx.moveTo(0, y);
    ctx.lineTo(grid.cols * cellSize, y);
  }
  ctx.stroke();

  // 可放置格位：只画安全区内完整整格的边界，比全画布网格更亮。
  ctx.strokeStyle = PLACEABLE_COLOR;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  for (let col = placeable.colStart; col <= placeable.colEnd + 1; col += 1) {
    const x = col * cellSize;
    const top = placeable.rowStart * cellSize;
    const bottom = (placeable.rowEnd + 1) * cellSize;
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
  }
  for (let row = placeable.rowStart; row <= placeable.rowEnd + 1; row += 1) {
    const y = row * cellSize;
    const left = placeable.colStart * cellSize;
    const right = (placeable.colEnd + 1) * cellSize;
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
  }
  ctx.stroke();

  ctx.setLineDash([14, 10]);
  ctx.strokeStyle = SAFE_AREA_COLOR;
  ctx.lineWidth = 4;
  ctx.strokeRect(safeArea.x, safeArea.y, safeArea.width, safeArea.height);
  ctx.restore();
}

/** 当前要显示的矩形：拖动中的组件用吸附后的候选矩形，其余用布局矩形。 */
function visibleRectOf(component, rect) {
  if (state.drag !== null && state.drag.id === component.id) {
    return resolveComponentRect(state.drag.candidate, state.preset);
  }
  return rect;
}

/** 组件轮廓、名称与格位标签；隐藏组件用虚线灰色表示。 */
function drawComponentOutlines(ctx) {
  for (const { component, rect } of layoutRects(components(), state.preset)) {
    const live = visibleRectOf(component, rect);
    const selected = component.id === state.selectionId;
    const dragging = state.drag !== null && state.drag.id === component.id;

    ctx.save();
    if (dragging) {
      ctx.fillStyle = 'rgba(255, 209, 102, 0.10)';
      ctx.fillRect(live.x, live.y, live.width, live.height);
    }

    ctx.lineWidth = selected ? 5 : 2.5;
    ctx.strokeStyle = selected
      ? SELECTED_COLOR
      : (component.visible ? 'rgba(110, 200, 255, 0.62)' : 'rgba(150, 160, 175, 0.55)');
    ctx.setLineDash(component.visible ? [] : [12, 8]);
    ctx.strokeRect(live.x + 1, live.y + 1, live.width - 2, live.height - 2);
    ctx.setLineDash([]);

    const label = `${COMPONENT_LABELS[component.id] ?? component.id} · ${component.anchor}`
      + ` · col ${component.col} row ${component.row} · ${component.colSpan}×${component.rowSpan}`;
    ctx.font = '600 24px Inter';
    const labelWidth = ctx.measureText(label).width;
    const inside = live.y < 44;
    const labelTop = inside ? live.y + 8 : live.y - 38;
    // 贴右 / 贴底的组件标签不能画出画布外。
    const labelLeft = Math.max(4, Math.min(live.x + 4, state.preset.width - labelWidth - 18));

    ctx.fillStyle = 'rgba(6, 10, 16, 0.78)';
    ctx.fillRect(labelLeft, labelTop, labelWidth + 14, 32);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = selected ? '#ffe6a3' : 'rgba(205, 228, 248, 0.92)';
    ctx.fillText(label, labelLeft + 7, labelTop + 17);

    if (dragging && state.drag.overflow.length > 0) drawOverflowEdges(ctx, live, state.drag.overflow);
    ctx.restore();
  }
}

/** 拖动越界时把越界的那条边画成粗红线，越界量在下方读数里给出。 */
function drawOverflowEdges(ctx, rect, overflow) {
  ctx.save();
  ctx.strokeStyle = OVERFLOW_COLOR;
  ctx.lineWidth = 10;
  ctx.beginPath();
  for (const { edge } of overflow) {
    if (edge === 'left') { ctx.moveTo(rect.x, rect.y); ctx.lineTo(rect.x, rect.y + rect.height); }
    if (edge === 'right') { ctx.moveTo(rect.x + rect.width, rect.y); ctx.lineTo(rect.x + rect.width, rect.y + rect.height); }
    if (edge === 'top') { ctx.moveTo(rect.x, rect.y); ctx.lineTo(rect.x + rect.width, rect.y); }
    if (edge === 'bottom') { ctx.moveTo(rect.x, rect.y + rect.height); ctx.lineTo(rect.x + rect.width, rect.y + rect.height); }
  }
  ctx.stroke();
  ctx.restore();
}

/** 选中组件四角的整数格 Resize 把手。 */
function drawSelectionHandles(ctx) {
  const selected = selectedComponent();
  if (selected === null || state.drag !== null) return;

  const rect = componentRect(selected);
  const corners = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x, y: rect.y + rect.height },
    { x: rect.x + rect.width, y: rect.y + rect.height },
  ];

  ctx.save();
  ctx.fillStyle = SELECTED_COLOR;
  ctx.strokeStyle = 'rgba(8, 12, 18, 0.9)';
  ctx.lineWidth = 2;
  for (const corner of corners) {
    ctx.beginPath();
    ctx.rect(corner.x - HANDLE_SIZE / 2, corner.y - HANDLE_SIZE / 2, HANDLE_SIZE, HANDLE_SIZE);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

/** 底部读数：当前预设、可放置范围、拖动候选与越界量。 */
function renderReadout() {
  const { preset } = state;
  const placeableColumns = preset.placeable.colEnd - preset.placeable.colStart + 1;
  const placeableRows = preset.placeable.rowEnd - preset.placeable.rowStart + 1;
  const lines = [
    `编辑画布：${presetName(preset.id)} ${preset.width} × ${preset.height}`
      + ` · 格位 ${preset.cellSize} px · ${preset.grid.cols} 列 × ${preset.grid.rows} 行`
      + ` · 可放置 ${placeableColumns} × ${placeableRows} 格`,
  ];

  if (state.drag !== null) {
    const candidate = state.drag.candidate;
    const overflow = state.drag.overflow;
    lines.push(
      `候选：${candidate.anchor} · col ${candidate.col} / row ${candidate.row}`
        + ` · ${candidate.colSpan} × ${candidate.rowSpan} 格`
        + (overflow.length > 0 ? ` · 越界 ${describeOverflow(overflow)}` : ' · 松开即提交'),
    );
  } else if (state.actionError !== null) {
    lines.push(state.actionError);
  } else {
    const selected = selectedComponent();
    lines.push(selected === null
      ? '拖动组件移动；选中后拖四角按整数格 Resize。'
      : `已选 ${COMPONENT_LABELS[selected.id] ?? selected.id}：${selected.anchor} · col ${selected.col} / row ${selected.row}`
        + ` · ${selected.colSpan} × ${selected.rowSpan} 格 · zIndex ${selected.zIndex}`);
  }

  ui.readout.textContent = lines.join('\n');
}

// ---------------------------------------------------------------------------
// 侧栏与校验提示
// ---------------------------------------------------------------------------

function refresh() {
  if (state.project === null || state.preset === null) return;
  rebuildPreview();
  renderCanvasPreset();
  renderProjectMeta();
  renderComponentList();
  renderValidation();
  renderAssets();
  renderTimezonePanel();
  renderRenderPanel();
  renderRail();
  applyScale();
  draw();
  renderStatusbar();
}

/**
 * 画布预设只读展示。
 *
 * ADR 0019：一个工程一个画布预设，画幅由工程文件决定。这里给不出任何切换入口——
 * 想换画幅就换工程（project.json / project.landscape.json），没有第三条路径可以让
 * 界面上的画幅与出片的画幅走散。
 */
function renderCanvasPreset() {
  const id = projectPreset(state.project);
  const text = `${presetName(id)}（${id}）`;
  ui.canvasPreset.textContent = text;
  ui.renderPresetName.textContent = text;
}

function renderProjectMeta() {
  const { preset } = state;
  const suffix = state.dirty ? ' · 未保存的修改' : '';
  const saved = state.lastSavedAt === null ? '' : ` · 已保存 ${state.lastSavedAt}`;
  ui.projectMeta.textContent = `已载入 ${state.projectPath}：${components().length} 个组件`
    + ` · 画布 ${preset.width} × ${preset.height} · 格位 ${preset.cellSize} px`
    + ` · ${preset.grid.cols} 列 × ${preset.grid.rows} 行${suffix}${saved}`;
}

function renderComponentList() {
  ui.componentList.replaceChildren(...components().map((component) => {
    const item = document.createElement('li');
    item.className = 'component-item';
    item.dataset.id = component.id;
    if (component.id === state.selectionId) item.classList.add('selected');
    if (component.visible !== true) item.classList.add('hidden-component');

    const head = document.createElement('div');
    head.className = 'component-head';
    const name = document.createElement('strong');
    name.textContent = COMPONENT_LABELS[component.id] ?? component.id;
    const code = document.createElement('code');
    code.textContent = component.id;
    head.append(name, code);

    const meta = document.createElement('div');
    meta.className = 'component-meta';
    meta.textContent = `${component.anchor} · col ${component.col} / row ${component.row}`
      + ` · ${component.colSpan} × ${component.rowSpan} 格 · zIndex ${component.zIndex}`;

    const actions = document.createElement('div');
    actions.className = 'component-actions';
    actions.append(
      actionButton('raise', '上移'),
      actionButton('lower', '下移'),
    );

    const toggle = document.createElement('label');
    toggle.className = 'toggle';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.action = 'visible';
    checkbox.checked = component.visible === true;
    toggle.append(checkbox, document.createTextNode('显示'));
    actions.append(toggle);

    item.append(head, meta, actions);

    const children = subcomponentsOf(component.id);
    if (children.length > 0) item.append(subcomponentBlock(component, children));

    return item;
  }));
}

/**
 * 子组件开关区：清单来自 shared/subcomponents.js，界面不另写一张表。
 *
 * 默认关闭的子组件在这里勾选；勾上改变高度的子组件会顺带撑高父组件（见 setSubcomponent）。
 */
function subcomponentBlock(component, children) {
  const block = document.createElement('div');
  block.className = 'subcomponents';

  for (const child of children) {
    const row = document.createElement('label');
    row.className = 'sub-row';

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.action = 'subcomponent';
    box.dataset.sub = child.id;
    box.checked = component.subcomponents?.[child.id] === true;

    const main = document.createElement('div');
    main.className = 'sub-main';

    const title = document.createElement('div');
    title.className = 'sub-title';
    const name = document.createElement('span');
    name.textContent = child.label;
    const code = document.createElement('code');
    code.textContent = child.id;
    title.append(name, code);

    const note = document.createElement('div');
    note.className = 'sub-note';
    note.textContent = child.summary;

    main.append(title, note);
    row.append(box, main);
    block.append(row);
  }

  return block;
}

function actionButton(action, text) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.action = action;
  button.textContent = text;
  return button;
}

/** 校验摘要、冲突提示（只提示）与错误（阻止保存）。 */
function renderValidation() {
  if (state.project === null) return;

  const presets = BUILTIN_PRESET_IDS.map(resolvePreset);
  const result = validateCandidate(state.project, presets);

  const errorItems = [
    ...state.runtimeErrors.map((message) => messageItem('运行错误', message, true)),
    ...(state.actionError === null ? [] : [messageItem('操作被拦下', state.actionError, true)]),
    ...state.serverErrors.map((message) => messageItem('服务端校验', message, true)),
    // 渲染期几何错误（卡片容不下内容）与越界同级：布局能不能出片，以渲染器为准。
    ...(state.previewError === null
      ? []
      : [messageItem('渲染期', `按当前布局无法渲染：${state.previewError}`, true)]),
    ...result.errors.map((error) => messageItem(
      `预设 ${error.presetId ?? '—'} · 组件 ${error.componentId ?? '—'}`,
      error.message,
      true,
    )),
  ];
  ui.errors.replaceChildren(...errorItems);

  const warningItems = [
    ...result.warnings.map((warning) => messageItem(
      `预设 ${warning.presetId ?? '—'} · 组件 ${warning.componentId ?? '—'} ↔ ${warning.otherComponentId ?? '—'}`,
      warning.message,
      false,
    )),
  ];
  ui.warnings.replaceChildren(...warningItems);

  const joined = result.ok && state.previewError === null;
  ui.summary.classList.remove('good', 'bad');
  if (state.actionError !== null) {
    ui.summary.classList.add('bad');
    ui.summary.textContent = state.actionError;
    return;
  }

  if (joined) {
    ui.summary.classList.add('good');
    ui.summary.textContent = `画布预设通过联合校验：${presetName(projectPreset(state.project))}`
      + `（${components().length} 个组件）`;
    return;
  }

  ui.summary.classList.add('bad');
  ui.summary.textContent = state.previewError !== null
    ? '布局越界或渲染期几何不成立，保存会被拒绝'
    : `存在 ${result.errors.length} 处越界，保存会被拒绝`;
}

function messageItem(meta, message, isError) {
  const item = document.createElement('li');
  const metaLine = document.createElement('span');
  metaLine.className = 'meta';
  metaLine.textContent = meta;
  item.append(metaLine, document.createTextNode(message));
  if (!isError) item.classList.add('warning');
  return item;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 渲染面板：启动任务 → 轮询三态 → 展示退出码与 CLI 报告
// ---------------------------------------------------------------------------

/** 切换项目或重新启动前停掉旧轮询，防止旧任务结果覆盖新页面。 */
function stopRenderPolling() {
  if (state.renderPollingTimer !== null) {
    clearInterval(state.renderPollingTimer);
    state.renderPollingTimer = null;
  }
  state.renderPollingInFlight = false;
}

/**
 * 淡入淡出面板：两端开关与毫秒直接写 `state.project.fade`，复用 saveProject() 落盘。
 *
 * 默认值、截断规则与文案都来自 shared/fade.js（与 CLI 报告、stderr 提示同一来源），
 * 面板不自己判断阈值。编辑器没有播放时间轴，`previewRenderer.interval` 恒为 null，
 * 因此这里展示的是配置值本身；区间一半的截断在出片时发生，报告会写实际生效时长。
 */
function renderFadePanel() {
  if (state.project === null) return;

  const fade = normalizeFade(state.project.fade);
  ui.fadeInEnabled.checked = fade.in.enabled;
  ui.fadeInMs.value = String(fade.in.ms);
  ui.fadeInMs.disabled = !fade.in.enabled;
  ui.fadeOutEnabled.checked = fade.out.enabled;
  ui.fadeOutMs.value = String(fade.out.ms);
  ui.fadeOutMs.disabled = !fade.out.enabled;

  const resolved = resolveFade({ fade: state.project.fade, interval: state.previewRenderer?.interval ?? null });
  ui.fadeSummary.textContent = `当前配置：${formatFadeSummary(resolved)}`;
  ui.fadeErrors.replaceChildren(
    ...state.fadeErrors.map((message) => messageItem('淡入淡出', message, true)),
  );
  ui.fadeWarnings.replaceChildren(
    ...resolved.warnings.map((message) => messageItem('淡入淡出', message, false)),
  );
}

/**
 * 写入一端淡入淡出配置：先改内存 → 复用 saveProject()（Schema 仍由服务端复核）→ 被拒时回滚。
 * 与对齐偏移、素材写回同一套模式，面板与磁盘始终一致。
 */
async function commitFadeSide(side, patch) {
  if (state.project === null) return;

  const current = normalizeFade(state.project.fade);
  const nextSide = { ...current[side], ...patch };
  const label = side === 'in' ? '淡入' : '淡出';
  // 只挡「不是正整数」：单端绝对上限已按规格取消，超半区间由 resolveFade 截断并提示。
  if (!Number.isInteger(nextSide.ms) || nextSide.ms < 1) {
    state.fadeErrors = [`${label}时长必须是大于 0 的整数（毫秒）`];
    renderFadePanel();
    return;
  }

  state.fadeErrors = [];
  const snapshot = state.project.fade;
  state.project = { ...state.project, fade: { ...current, [side]: nextSide } };
  const saved = await saveProject();
  if (!saved) {
    // 联合校验或服务端 Schema 拒绝：回到写回前，界面不留下「看起来已保存」的假象。
    state.project = { ...state.project, fade: snapshot };
  }
  renderFadePanel();
}

/**
 * 时区面板：工程时区只从配置读（ADR 0017 第 6 条）。
 *
 * 输入框的唯一职责是把合法的 IANA 名写进 `project.timezone`；卡上的日期、时钟与天气快照
 * 挑的整点都从它出发。快照里记着取数时用的时区，与当前值不一致时提示重取——编辑器不联网，
 * 重取是 CLI（`npm run weather`）的活儿，这里只负责说清楚。
 */
function renderTimezonePanel() {
  if (state.project === null) return;

  const timezone = state.project.timezone ?? '';
  // 正在输入时不回写，避免把光标位置冲掉。
  if (document.activeElement !== ui.timezone) ui.timezone.value = timezone;

  const snapshotTimezone = state.project.weatherSnapshot?.timezone;
  let note = `卡上的日期与时钟按 ${timezone || '（未配置）'} 解释。`;
  if (typeof snapshotTimezone === 'string' && snapshotTimezone !== timezone) {
    note += `天气快照按 ${snapshotTimezone} 取数，与当前时区不一致：重新取数后小时值才对齐。`;
  }
  ui.timezoneNote.textContent = note;
  ui.timezoneErrors.replaceChildren(
    ...state.timezoneErrors.map((message) => messageItem('时区', message, true)),
  );
}

/** IANA 时区名是否被当前引擎接受——与 shared/time.js 同一手段，只是不抛错。 */
function isKnownTimezone(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * 写入工程时区：先校验 → 改内存 → 复用 saveProject()（服务端 Schema 仍复核）→ 被拒时回滚。
 * 与淡入淡出、对齐偏移同一套模式，面板与磁盘始终一致；非法值当场报错并还原输入框，
 * 不把「写错的时区」留到渲染期才炸。
 */
async function commitTimezone(raw) {
  if (state.project === null) return;

  const value = raw.trim();
  if (!isKnownTimezone(value)) {
    state.timezoneErrors = [`「${value}」不是合法时区，请写 IANA 名（例如 Asia/Shanghai、UTC）`];
    ui.timezone.value = state.project.timezone ?? '';
    renderTimezonePanel();
    return;
  }

  state.timezoneErrors = [];
  const snapshot = state.project.timezone;
  state.project = { ...state.project, timezone: value };
  const saved = await saveProject();
  if (!saved) state.project = { ...state.project, timezone: snapshot };
  ui.timezone.value = state.project.timezone ?? '';
  renderTimezonePanel();
}

/**
 * 已用时长（秒级）。开始时刻不可解析时返回 null，宁可不显示也不编造。
 * 终态用 finishedAt 定长；运行中用当前时刻，随轮询自然增长。
 */
function formatElapsed(startedAt, finishedAt) {
  const start = Date.parse(typeof startedAt === 'string' ? startedAt : '');
  if (!Number.isFinite(start)) return null;
  const end = typeof finishedAt === 'string' ? Date.parse(finishedAt) : NaN;
  const elapsedMs = Math.max(0, (Number.isFinite(end) ? end : Date.now()) - start);
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} s`;
}

/**
 * 时刻只显示到秒（同一时区）；不可解析时返回空串——宁可不显示，也不编造暂停时刻。
 */
function formatClock(iso) {
  const ms = Date.parse(typeof iso === 'string' ? iso : '');
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 状态区文案：阶段 +（仅渲染阶段）服务端算出的真实百分比 + 已用时间。
 *
 * 准备 / 收尾即便带着最后已知 progress，也不显示百分比——阶段本身没有真实帧进度，
 * 前端不得凭阶段编造；成功终态的 100% 由服务端在成片检查与落定后才置位。
 * 暂停态同样只认服务端的 `paused`：显示暂停时刻与「可恢复」，不自行推断。
 */
function renderTaskStatusText(task) {
  if (task === null) return '尚未启动';

  if (task.status === 'running') {
    const label = RENDER_STAGE_LABELS[task.stage] ?? '渲染中';
    const percent = task.progress?.percent;
    const stage = task.stage === 'rendering' && Number.isInteger(percent)
      ? `${label} ${percent}%`
      : label;
    const clock = task.paused === true ? formatClock(task.pausedAt) : '';
    const pausedHead = `已暂停（可恢复）${clock === '' ? '' : `，暂停于 ${clock}`}`
      + `${task.stage === 'rendering' && Number.isInteger(percent) ? `，停在 ${percent}%` : ''}`;
    const head = task.paused === true ? pausedHead : stage;
    // 已发出取消请求但还没确认退出时，状态仍是 running：如实显示「取消中」，不提前说已取消。
    const prefix = task.cancelRequestedAt === undefined ? head : `取消中（${head}）`;
    const elapsed = formatElapsed(task.startedAt, null);
    const detail = `${task.preset ?? ''} → ${task.out ?? ''}`;
    return `${elapsed === null ? prefix : `${prefix}，已用 ${elapsed}`}：${detail}`;
  }

  const elapsed = formatElapsed(task.startedAt, task.finishedAt);
  const meta = [`退出码 ${task.exitCode}`];
  if (elapsed !== null) meta.push(`已用 ${elapsed}`);
  if (task.status === 'success') {
    return `成功 100%（${meta.join('，')}）：${task.out ?? ''}`;
  }
  if (task.status === 'canceled') {
    return `已取消（${meta.join('，')}）：${task.out ?? ''}（已有成片未改动）`;
  }
  const reason = String(task.error ?? '').split('\n')[0];
  return `失败（${meta.join('，')}）：${reason}`;
}

/** 三态展示只认服务端的 task.status / stage / progress，不自己推算百分比或阶段。 */
function renderRenderPanel() {
  if (state.project === null) return;

  if (!state.renderOutTouched) {
    ui.renderOut.value = state.project.output?.path ?? '';
  }

  const task = state.renderTask;
  ui.renderStatus.classList.remove('good', 'bad');
  ui.renderStatus.textContent = renderTaskStatusText(task);
  if (task?.status === 'success') ui.renderStatus.classList.add('good');
  else if (task?.status === 'failure') ui.renderStatus.classList.add('bad');

  // 取消入口只在真的有任务在跑时出现；已经发过取消请求就禁用，避免重复点击造成「按了没反应」。
  const running = task?.status === 'running';
  ui.renderCancel.hidden = !running;
  ui.renderCancel.disabled = !running || task?.cancelRequestedAt !== undefined;

  // 暂停 / 恢复共用一个按钮：文案由服务端 `paused` 决定（不乐观更新），取消中禁用。
  ui.renderPause.hidden = !running;
  ui.renderPause.disabled = !running || task?.cancelRequestedAt !== undefined;
  ui.renderPause.textContent = task?.paused === true ? '恢复渲染' : '暂停渲染';
  ui.renderPause.dataset.paused = task?.paused === true ? 'true' : 'false';

  const cliError = task?.status === 'failure' && task.error
    ? [messageItem('渲染 CLI', task.error, true)]
    : [];
  ui.renderErrors.replaceChildren(
    ...state.renderActionErrors.map((message) => messageItem('渲染请求', message, true)),
    ...cliError,
  );

  const report = task?.report ?? '';
  ui.renderReport.textContent = report;
  ui.renderReport.hidden = report.length === 0;

  renderFadePanel();
  renderPreviewPanel();
  renderFtpPanel();
}

// ---------------------------------------------------------------------------
// 成片交付（#61）：渲染之外的独立动作，只发最近一次成功渲染的成片
// ---------------------------------------------------------------------------

/** 成片只认成功渲染任务快照里的 out，绝不扫目录猜文件。 */
function finalVideoOfRender() {
  const task = state.renderTask;
  return task?.status === 'success' && typeof task.out === 'string' ? task.out : null;
}

function ftpTaskStatusText(task) {
  if (task === null) {
    return finalVideoOfRender() === null ? '没有成功成片，请先渲染' : '尚未发送';
  }
  if (task.status === 'running') {
    const phase = task.phase === 'uploading' ? '传送中'
      : task.phase === 'deleting' ? '删除本地成片中' : '处理中';
    const percent = task.total > 0 ? Math.min(100, Math.floor(task.bytes * 100 / task.total)) : 0;
    return `FTP 传送中 · ${phase} ${percent}%`;
  }
  if (task.status === 'canceled') return '已取消 · FTP 传送已取消，本地成片已保留';
  if (task.status === 'success') {
    // 交付结果与自动删除结果分开说：删除失败不能把已成功的交付说成失败。
    if (task.deletedLocal === true) return '交付成功 · FTP 传送完成；本地成片已删除';
    if (task.deletedLocal === false) {
      return `交付成功 · FTP 传送完成；自动删除失败：${task.error ?? '本地成片未删除'}`;
    }
    return '交付成功 · FTP 传送完成';
  }
  return `交付失败 · ${task.error ?? '未知原因'}`;
}

/** 只读目录树：目录是按钮（可进入），文件只是文字（不可选为交付目标）。 */
function renderFtpPanel() {
  const finalVideo = finalVideoOfRender();
  const running = state.ftpTask?.status === 'running';

  ui.ftpStatus.classList.remove('good', 'bad');
  if (state.ftpTask?.status === 'success') ui.ftpStatus.classList.add('good');
  if (state.ftpTask?.status === 'failure') ui.ftpStatus.classList.add('bad');
  ui.ftpStatus.textContent = ftpTaskStatusText(state.ftpTask);
  const canceling = running && state.ftpTask?.cancelRequestedAt !== undefined;
  ui.ftpSend.disabled = finalVideo === null || running;
  ui.ftpSend.textContent = canceling ? '取消中…' : running ? '交付中…' : '发送到 FTP';
  ui.ftpCancel.disabled = !running || canceling;
  ui.ftpCancel.textContent = canceling ? '取消中…' : '取消交付';

  const nodes = [];
  const heading = document.createElement('div');
  heading.className = 'hint';
  heading.textContent = `当前目录 ${state.ftpDir}（只读）`;
  nodes.push(heading);
  // 只读浏览也能回到上级：根目录之外给一个「.. 返回上级」，与子目录按钮走同一套 browse 调用。
  if (state.ftpDir !== '/') {
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'ftp-dir ftp-dir-up';
    up.dataset.ftpUp = parentFtpDir(state.ftpDir);
    up.textContent = '.. 返回上级';
    nodes.push(up);
  }
  for (const dir of state.ftpDirs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ftp-dir';
    button.dataset.ftpDir = dir;
    button.dataset.selected = String(dir === state.ftpDir);
    button.textContent = `▸ ${dir}/`;
    nodes.push(button);
  }
  for (const file of state.ftpFiles) {
    const label = document.createElement('span');
    label.className = 'ftp-file';
    label.textContent = `· ${file}`;
    nodes.push(label);
  }
  ui.ftpDirs.replaceChildren(...nodes);
  ui.ftpDirStatus.textContent = state.ftpDirStatus;

  const fileName = finalVideo === null ? null : finalVideo.split(/[\\/]/).pop();
  const overwrite = fileName !== null && state.ftpFiles.includes(fileName);
  ui.ftpOverwriteWarning.hidden = !overwrite;
  ui.ftpOverwriteWarning.textContent = overwrite
    ? `目标目录已有同名文件「${fileName}」，发送时将直接覆盖。`
    : '';

  ui.ftpAutoDelete.checked = state.ftpAutoDelete;
  ui.ftpAutoDeleteWarning.hidden = !state.ftpAutoDelete;
  ui.ftpAutoDeleteWarning.textContent = state.ftpAutoDelete
    ? '已勾选「传送完自动删除」：FTP 传送成功后将永久删除刚交付的本地成片，操作不可逆；取消传送不会删除本地成片。'
    : '';

  ui.ftpErrors.replaceChildren(
    ...state.ftpActionErrors.map((message) => messageItem('交付请求', message, true)),
    ...state.ftpDirErrors.map((message) => messageItem('目录浏览', message, true)),
    ...(state.ftpTask?.deletedLocal === false
      ? [messageItem('自动删除', state.ftpTask.error ?? '本地成片删除失败', true)] : []),
  );
}

function stopFtpPolling() {
  if (state.ftpPollingTimer !== null) {
    clearInterval(state.ftpPollingTimer);
    state.ftpPollingTimer = null;
  }
  state.ftpPollingInFlight = false;
}

function startFtpPolling() {
  stopFtpPolling();
  state.ftpPollingTimer = setInterval(async () => {
    if (state.quitting || state.ftpPollingInFlight) return;
    state.ftpPollingInFlight = true;
    try {
      const response = await fetch('/api/transfer');
      const body = await response.json().catch(() => null);
      if (body?.ok === true && body.task !== null) {
        state.ftpTask = body.task;
        renderFtpPanel();
        if (body.task.status !== 'running') stopFtpPolling();
      }
    } catch (error) {
      state.ftpActionErrors = [`查询交付任务失败：${error.message}`];
      renderFtpPanel();
    } finally {
      state.ftpPollingInFlight = false;
    }
  }, 1000);
}

async function syncFtpTaskFromServer() {
  try {
    const response = await fetch('/api/transfer');
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) return;
    state.ftpTask = body.task;
    renderFtpPanel();
    if (body.task?.status === 'running') startFtpPolling();
  } catch (error) {
    state.ftpActionErrors = [`查询交付任务失败：${error.message}`];
    renderFtpPanel();
  }
}

/** 默认匿名（请求不带认证字段）；关闭开关才收集用户名与密码，密码框永不回显。 */
function ftpTargetFromInputs() {
  const host = ui.ftpHost.value.trim();
  const port = Number(ui.ftpPort.value.trim() || '21');
  if (host === '') {
    state.ftpActionErrors = ['请填写 FTP 服务器 IP'];
    renderFtpPanel();
    return null;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    state.ftpActionErrors = ['FTP 端口必须是 1–65535 的整数'];
    renderFtpPanel();
    return null;
  }
  const target = { host, port };
  if (ui.ftpAnonymous.checked) return target;
  return { ...target, user: ui.ftpUser.value.trim(), password: ui.ftpPassword.value };
}

/** POSIX 语义的父目录：吃掉尾部斜杠，根目录的父目录仍是根，供只读的「返回上级」使用。 */
function parentFtpDir(dir) {
  const trimmed = String(dir ?? '/').replace(/\/+$/, '');
  if (trimmed === '' || !trimmed.includes('/')) return '/';
  const parent = trimmed.slice(0, trimmed.lastIndexOf('/'));
  return parent === '' ? '/' : parent;
}

async function browseFtpDir(dir) {
  const target = ftpTargetFromInputs();
  if (target === null) return;
  state.ftpDirErrors = [];
  ui.ftpBrowse.disabled = true;
  try {
    const response = await fetch('/api/transfer/browse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...target, remoteDir: dir }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      throw new Error((body?.errors ?? [`HTTP ${response.status}`])[0]);
    }
    state.ftpDir = body.dir;
    state.ftpDirs = body.dirs ?? [];
    state.ftpFiles = body.files ?? [];
    state.ftpDirStatus = state.ftpDirs.length === 0
      ? `远程目录 ${body.dir}（只读，无子目录）`
      : `远程目录 ${body.dir}（只读，已有子目录：${state.ftpDirs.join('、')}）`;
  } catch (error) {
    state.ftpDirErrors = [`浏览 FTP 目录失败：${error.message}`];
    state.ftpDirStatus = '远程目录浏览失败';
  } finally {
    ui.ftpBrowse.disabled = false;
    renderFtpPanel();
  }
}

async function startFtpTransfer() {
  const finalVideo = finalVideoOfRender();
  if (finalVideo === null) return;
  const target = ftpTargetFromInputs();
  if (target === null) return;

  state.ftpActionErrors = [];
  ui.ftpSend.disabled = true;
  try {
    const response = await fetch('/api/transfer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...target, remoteDir: state.ftpDir, autoDelete: state.ftpAutoDelete }),
    });
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));
    if (response.status === 202 && body.ok === true) {
      state.ftpTask = body.task;
      startFtpPolling();
      return;
    }
    state.ftpActionErrors = body.errors ?? [`HTTP ${response.status}`];
  } catch (error) {
    state.ftpActionErrors = [`交付请求失败：${error.message}`];
  } finally {
    renderFtpPanel();
  }
}

/** 取消交付：服务端幂等，界面只发一次；终态文案由轮询或响应快照带回。 */
async function cancelFtpTransfer() {
  state.ftpActionErrors = [];
  ui.ftpCancel.disabled = true;
  try {
    const response = await fetch('/api/transfer/cancel', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));
    if (response.status === 200 && body.ok === true) {
      state.ftpTask = body.task;
      if (body.task?.status === 'running') startFtpPolling();
      return;
    }
    state.ftpActionErrors = body.errors ?? [`HTTP ${response.status}`];
  } catch (error) {
    state.ftpActionErrors = [`取消交付失败：${error.message}`];
  } finally {
    renderFtpPanel();
  }
}

/** 清理结果只认服务端响应：按类别汇总删除项，失败逐条带路径展示。 */
function showCleanupResult(body) {
  const result = body?.result ?? {};
  const preview = result.preview?.deleted ?? [];
  const derived = result.derived?.deleted ?? [];
  const failures = body?.failures ?? [];
  const parts = [];
  if (preview.length > 0) parts.push(`抽帧预览 ${preview.length} 项（${preview.join('、')}）`);
  if (derived.length > 0) parts.push(`派生素材 ${derived.length} 项（${derived.join('、')}）`);
  const head = failures.length > 0 ? '清理完成，但有失败' : '已清理';
  ui.cleanupStatus.textContent = `${head}：${parts.length > 0 ? parts.join('；') : '没有可清理的中间产物'}；成片与监管记录未改动`;
  ui.cleanupStatus.classList.toggle('good', failures.length === 0);
  ui.cleanupStatus.classList.toggle('bad', failures.length > 0);
  ui.cleanupFailures.replaceChildren(
    ...failures.map(({ path, reason }) => messageItem('清理失败', `${path}：${reason}`, true)),
  );
}

/** 清理中间产物：不依赖成功渲染，也不进任何任务槽；失败逐条上报，不谎报全部成功。 */
async function cleanupIntermediateArtifacts() {
  ui.cleanupStart.disabled = true;
  ui.cleanupStatus.textContent = '清理中…';
  ui.cleanupStatus.classList.remove('good', 'bad');
  ui.cleanupFailures.replaceChildren();
  try {
    const response = await fetch('/api/cleanup', { method: 'POST' });
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));
    if (response.status === 202 && body?.result !== undefined) {
      showCleanupResult(body);
      return;
    }
    const errors = body?.errors ?? [`清理请求失败（HTTP ${response.status}）`];
    ui.cleanupStatus.textContent = '清理失败';
    ui.cleanupStatus.classList.add('bad');
    ui.cleanupFailures.replaceChildren(
      ...errors.map((error) => messageItem('清理请求', error, true)),
    );
  } catch (error) {
    ui.cleanupStatus.textContent = '清理失败';
    ui.cleanupStatus.classList.add('bad');
    ui.cleanupFailures.replaceChildren(
      messageItem('清理请求', `清理请求失败：${error.message}`, true),
    );
  } finally {
    ui.cleanupStart.disabled = false;
  }
}

/**
 * 从服务端恢复任务：页面初始化与项目重载都会走这里，服务端内存是唯一事实来源。
 * 运行中的任务恢复轮询；终态任务直接展示保留的报告与退出码。
 */
async function syncRenderTaskFromServer() {
  try {
    const response = await fetch('/api/render');
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) return;
    state.renderTask = body.task;
    renderRenderPanel();
    if (body.task?.status === 'running') startRenderPolling();
  } catch (error) {
    state.renderActionErrors = [`查询渲染任务失败：${error.message}`];
    renderRenderPanel();
  }
}

/** 每 1 s 查一次任务；终态后立即停表，保留最后一次报告直到下次启动。 */
function startRenderPolling() {
  stopRenderPolling();
  state.renderPollingTimer = setInterval(async () => {
    if (state.quitting) return;
    if (state.renderPollingInFlight) return;
    state.renderPollingInFlight = true;
    try {
      const response = await fetch('/api/render');
      const body = await response.json().catch(() => null);
      if (body?.ok === true && body.task !== null) {
        state.renderTask = body.task;
        renderRenderPanel();
        if (body.task.status !== 'running') stopRenderPolling();
      }
    } catch (error) {
      state.renderActionErrors = [`查询渲染任务失败：${error.message}`];
      renderRenderPanel();
    } finally {
      state.renderPollingInFlight = false;
    }
  }, 1000);
}

/** 启动：POST 成功后立刻显示渲染中，再交给轮询推进到终态。 */
async function startRender() {
  if (state.project === null) return;
  // ADR 0019：出片预设只能来自工程，界面上没有第二个可选值。
  const preset = projectPreset(state.project);
  const out = ui.renderOut.value.trim();

  const payload = { project: state.projectPath, preset };
  if (out !== '') payload.out = out;

  state.renderActionErrors = [];
  ui.renderStart.disabled = true;
  try {
    const response = await fetch('/api/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));

    if (response.status === 202 && body.ok === true) {
      state.renderTask = body.task;
      renderRenderPanel();
      startRenderPolling();
      return;
    }
    // 409 可能带回「正在跑的预览任务」：只有带 out 的才是正式渲染任务，
    // 不能把预览快照写进渲染面板（两套报告严格隔离）。
    if (body.task && body.task.out !== undefined) state.renderTask = body.task;
    state.renderActionErrors = body.errors ?? [`HTTP ${response.status}`];
    renderRenderPanel();
  } catch (error) {
    state.renderActionErrors = [`渲染请求失败：${error.message}`];
    renderRenderPanel();
  } finally {
    ui.renderStart.disabled = false;
  }
}

/**
 * 取消：POST /api/render/cancel 只返回当前快照，真正的终止在服务端按顺序执行
 * （SIGTERM → 等待 → SIGKILL → 确认退出 → 清理临时产物 → 才进 canceled）。
 * 这里不乐观地改状态：等服务端说「已取消」才显示已取消，随后继续轮询到终态。
 */
async function cancelRender() {
  if (state.project === null) return;
  ui.renderCancel.disabled = true;
  state.renderActionErrors = [];
  try {
    const response = await fetch('/api/render/cancel', { method: 'POST' });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok === true) {
      state.renderTask = body.task;
      renderRenderPanel();
      if (body.task?.status === 'running') startRenderPolling();
      return;
    }
    state.renderActionErrors = body?.errors ?? [`取消请求失败（HTTP ${response.status}）`];
    renderRenderPanel();
  } catch (error) {
    state.renderActionErrors = [`取消请求失败：${error.message}`];
    renderRenderPanel();
  }
}

/**
 * 暂停 / 恢复：只发请求，不发信号、不猜状态。
 *
 * 服务端确认整组进程真的停下 / 真的回到运行态之后才改任务状态；这里拿到的是那份快照，
 * 按钮文案与状态区全部由它决定（Q30 / Q38：界面不自行推断暂停成功）。
 */
async function toggleRenderPause() {
  if (state.project === null) return;
  const paused = state.renderTask?.paused === true;
  const action = paused ? '恢复' : '暂停';
  ui.renderPause.disabled = true;
  state.renderActionErrors = [];
  try {
    const response = await fetch(paused ? '/api/render/resume' : '/api/render/pause', { method: 'POST' });
    const body = await response.json().catch(() => null);
    if (body?.task !== undefined) state.renderTask = body.task;
    if (!response.ok || body?.ok !== true) {
      state.renderActionErrors = body?.errors ?? [`${action}请求失败（HTTP ${response.status}）`];
    }
    renderRenderPanel();
    if (body?.task?.status === 'running') startRenderPolling();
  } catch (error) {
    state.renderActionErrors = [`${action}请求失败：${error.message}`];
    renderRenderPanel();
  }
}

// ---------------------------------------------------------------------------
// 抽帧预览（#42）：轻量任务、无暂停、失败不碰正式渲染报告
// ---------------------------------------------------------------------------

function stopPreviewPolling() {
  if (state.previewPollingTimer !== null) {
    clearInterval(state.previewPollingTimer);
    state.previewPollingTimer = null;
  }
  state.previewPollingInFlight = false;
}

/** 状态文案：阶段 / 结果都只认服务端任务快照，不在前端推算。 */
function previewStatusText(task) {
  if (state.dirty) return '请先保存工程再预览';
  if (task === null) return '尚未预览';
  if (task.status === 'running') {
    const label = RENDER_STAGE_LABELS[task.stage] ?? '预览中';
    return `${label}（共 ${task.frames ?? '?'} 张）`;
  }
  if (task.status === 'success') {
    const count = Array.isArray(task.images) ? task.images.length : 0;
    return `成功：${count} 张预览图，产物 ${task.dir ?? ''}`;
  }
  const reason = String(task.error ?? '').split('\n')[0];
  return `失败：${reason}`;
}

/** 预览页可用的图片：运行中的任务也会逐张累计 images，不再等 manifest 落定才显示。 */
function previewImagesOf(task) {
  return Array.isArray(task?.images) ? task.images : [];
}

/** 缩略图网格：点开在页内大图查看器显示，不再跳新标签。 */
function renderPreviewGrid(task) {
  const images = previewImagesOf(task);
  ui.previewGrid.replaceChildren(...images.map((image, index) => {
    const link = document.createElement('a');
    link.href = image.url;
    link.rel = 'noopener';
    link.dataset.frame = String(image.frameIndex);
    link.addEventListener('click', (event) => {
      event.preventDefault();
      openPreviewViewer(index);
    });

    const img = document.createElement('img');
    img.src = image.url;
    img.alt = `第 ${image.frameIndex} 帧预览`;
    img.loading = 'lazy';

    const label = document.createElement('span');
    label.textContent = `帧 ${image.frameIndex} · ${Number(image.timeSec).toFixed(3)} s`;

    link.append(img, label);
    return link;
  }));
}

/** 分段进度条与「正在干什么」：阶段只认服务端快照，抽帧段按已出图张数真实填充。 */
function renderPreviewProgress(task) {
  const images = previewImagesOf(task);
  const total = Number.isInteger(task?.frames) && task.frames > 0
    ? task.frames
    : (images[0]?.total ?? 0);
  const done = images.length;
  const rank = { preparing: 0, rendering: 1, finalizing: 2 };
  const running = task?.status === 'running';
  const success = task?.status === 'success';
  const stageRank = rank[task?.stage] ?? 0;
  const current = success ? 3 : stageRank;

  ui.previewSegbar.querySelectorAll('[data-preview-stage]').forEach((seg) => {
    const segRank = rank[seg.dataset.previewStage];
    seg.classList.toggle('done', segRank < current || (success && segRank <= current));
    seg.classList.toggle('active', running && segRank === current);
    if (seg.dataset.previewStage === 'rendering') {
      seg.querySelector('.fill').style.width = total > 0 ? `${Math.min(100, done / total * 100)}%` : '0%';
      seg.querySelector('span').textContent = `抽帧 ${done}/${total || '?'}`;
    }
  });

  const nowMap = {
    preparing: '准备：校验工程与预设、探测源视频帧率',
    rendering: `抽帧：已完成 ${done}/${total || '?'} 张，逐张落盘`,
    finalizing: '收尾：写入 manifest.json 与产物目录',
  };
  ui.previewNow.textContent = running
    ? (nowMap[task.stage] ?? '预览中')
    : (success ? `完成：${done} 张预览图` : '');
}

/** 活动流（预览活动流）：时间线只渲染服务端保存的事件，刷新后照常恢复。 */
function renderPreviewActivity(task) {
  const events = Array.isArray(task?.events) ? task.events : [];
  ui.previewFeed.replaceChildren(...events.map((event) => {
    const li = document.createElement('li');
    li.className = `k-${event.kind ?? ''}`;

    const dot = document.createElement('i');
    dot.className = 'dot';

    const at = document.createElement('span');
    at.className = 'at';
    const date = new Date(event.at);
    at.textContent = Number.isNaN(date.getTime()) ? '' : date.toTimeString().slice(0, 8);

    const text = document.createElement('span');
    text.className = 'text';
    text.textContent = String(event.text ?? '');

    li.append(dot, at, text);
    return li;
  }));
  ui.previewFeed.parentElement.scrollTop = ui.previewFeed.parentElement.scrollHeight;
}

/** 页内大图查看器：属于当前任务的临时视图，不写回服务端。 */
function openPreviewViewer(index) {
  const images = previewImagesOf(state.previewTask);
  if (index < 0 || index >= images.length) return;
  state.previewViewerIndex = index;
  renderPreviewViewer();
}

function closePreviewViewer() {
  state.previewViewerIndex = null;
  ui.previewViewer.hidden = true;
}

function stepPreviewViewer(delta) {
  const images = previewImagesOf(state.previewTask);
  if (images.length === 0 || state.previewViewerIndex === null) return;
  const next = (state.previewViewerIndex + delta + images.length) % images.length;
  openPreviewViewer(next);
}

function renderPreviewViewer() {
  const images = previewImagesOf(state.previewTask);
  const index = state.previewViewerIndex;
  if (index === null || index >= images.length) {
    ui.previewViewer.hidden = true;
    return;
  }
  const image = images[index];
  ui.previewViewer.hidden = false;
  ui.viewerImage.src = image.url;
  ui.viewerFrame.textContent = `帧 ${image.frameIndex}`;
  ui.viewerTime.textContent = `${Number(image.timeSec).toFixed(3)} s`;
  ui.viewerIndex.textContent = `${index + 1} / ${images.length}`;
}

function renderPreviewPanel() {
  if (state.project === null) return;

  const task = state.previewTask;
  const renderRunning = state.renderTask?.status === 'running';
  const previewRunning = task?.status === 'running';

  // 未保存改动时预览读到的仍是磁盘上的旧工程：先禁用并明确提示，避免核对错版本。
  ui.previewStart.disabled = state.dirty || renderRunning || previewRunning;
  ui.previewFrames.disabled = previewRunning;
  ui.previewHint.textContent = state.dirty
    ? '请先保存工程再预览'
    : (renderRunning ? '正式渲染运行中，预览暂不可用' : '');

  ui.previewStatus.classList.remove('good', 'bad');
  ui.previewStatus.textContent = previewStatusText(task);
  if (task?.status === 'success') ui.previewStatus.classList.add('good');
  else if (task?.status === 'failure') ui.previewStatus.classList.add('bad');

  const taskError = task?.status === 'failure' && task.error
    ? [messageItem('抽帧预览', task.error, true)]
    : [];
  ui.previewErrors.replaceChildren(
    ...state.previewActionErrors.map((message) => messageItem('抽帧预览', message, true)),
    ...taskError,
  );

  renderPreviewProgress(task);
  renderPreviewActivity(task);
  renderPreviewGrid(task);
  renderPreviewViewer();
  // renderRenderPanel 末尾也会走到这里，任务态变化时状态栏随之更新。
  renderStatusbar();
}

/** 从服务端恢复预览任务：刷新页面或重载项目后仍能看到最近一次产物。 */
async function syncPreviewTaskFromServer() {
  try {
    const response = await fetch('/api/preview');
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) return;
    state.previewTask = body.task;
    renderPreviewPanel();
    if (body.task?.status === 'running') startPreviewPolling();
  } catch (error) {
    state.previewActionErrors = [`查询预览任务失败：${error.message}`];
    renderPreviewPanel();
  }
}

function startPreviewPolling() {
  stopPreviewPolling();
  state.previewPollingTimer = setInterval(async () => {
    if (state.quitting) return;
    if (state.previewPollingInFlight) return;
    state.previewPollingInFlight = true;
    try {
      const response = await fetch('/api/preview');
      const body = await response.json().catch(() => null);
      if (body?.ok === true && body.task !== null) {
        state.previewTask = body.task;
        renderPreviewPanel();
        if (body.task.status !== 'running') stopPreviewPolling();
      }
    } catch (error) {
      state.previewActionErrors = [`查询预览任务失败：${error.message}`];
      renderPreviewPanel();
    } finally {
      state.previewPollingInFlight = false;
    }
  }, 1000);
}

// ---------------------------------------------------------------------------
// 素材准入（#52）：GET 拿同源估时 / 新鲜度，确认后才 POST，轮询独立任务槽
// ---------------------------------------------------------------------------

function stopPreparePolling() {
  if (state.preparePollingTimer !== null) {
    clearInterval(state.preparePollingTimer);
    state.preparePollingTimer = null;
  }
  state.preparePollingInFlight = false;
}

async function syncPrepareTaskFromServer() {
  try {
    const response = await fetch(
      `/api/prepare?project=${encodeURIComponent(state.projectPath)}`,
    );
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      state.prepareActionErrors = body?.errors ?? [`查询准备任务失败（HTTP ${response.status}）`];
      renderAssets();
      return;
    }
    state.prepareActionErrors = [];
    applyPrepareSnapshot(body);
  } catch (error) {
    state.prepareActionErrors = [`查询准备任务失败：${error.message}`];
    renderAssets();
  }
}

function startPreparePolling() {
  stopPreparePolling();
  state.preparePollingTimer = setInterval(async () => {
    if (state.quitting || state.preparePollingInFlight) return;
    state.preparePollingInFlight = true;
    try {
      const response = await fetch(
        `/api/prepare?project=${encodeURIComponent(state.projectPath)}`,
      );
      const body = await response.json().catch(() => null);
      if (body?.ok === true) applyPrepareSnapshot(body);
    } catch (error) {
      state.prepareActionErrors = [`查询准备任务失败：${error.message}`];
      renderAssets();
    } finally {
      state.preparePollingInFlight = false;
    }
  }, 1000);
}

/** 点击入口：先取服务端估时，弹窗确认后才启动；未确认绝不 POST。 */
async function startPrepare() {
  if (state.project === null || state.prepareTask?.status === 'running') return;
  state.prepareActionErrors = [];
  ui.slotVideoPrepare.disabled = true;
  try {
    const response = await fetch(
      `/api/prepare?project=${encodeURIComponent(state.projectPath)}`,
    );
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      state.prepareActionErrors = body?.errors ?? [`无法制定转码计划（HTTP ${response.status}）`];
      renderAssets();
      return;
    }
    applyPrepareSnapshot(body);
    const snapshot = body.snapshot;
    if (snapshot?.prepared?.ready === true) return;
    if (snapshot?.action !== 'transcode' || snapshot.estimate === null) {
      state.prepareActionErrors = [snapshot?.reason ?? '当前素材不需要或不适合转码'];
      renderAssets();
      return;
    }
    const { timeMinutes, diskGb } = snapshot.estimate;
    const message = [
      '准备 8 bit 副本？',
      `源视频：${snapshot.source}`,
      `预计用时：${timeMinutes[0]}–${timeMinutes[1]} 分钟（ADR 0022 实测基线）`,
      `预计磁盘占用：${diskGb[0]}–${diskGb[1]} GB`,
      '转码在后台进行，期间仍可抽帧预览；源视频与素材槽位不会被修改。',
    ].join('\n');
    if (!window.confirm(message)) return;

    const started = await fetch('/api/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: state.projectPath }),
    });
    const startedBody = await started.json().catch(() => null);
    if (started.status === 202 && startedBody?.ok === true) {
      state.prepareTask = startedBody.task;
      renderAssets();
      startPreparePolling();
      return;
    }
    if (startedBody?.task !== undefined) state.prepareTask = startedBody.task;
    state.prepareActionErrors = startedBody?.errors ?? [`启动失败（HTTP ${started.status}）`];
    renderAssets();
  } catch (error) {
    state.prepareActionErrors = [`准备请求失败：${error.message}`];
    renderAssets();
  } finally {
    ui.slotVideoPrepare.disabled = false;
  }
}

/** 取消只发请求、不乐观改状态：终态以服务端快照为准。 */
async function cancelPrepareTask() {
  if (state.project === null) return;
  ui.slotVideoPrepareCancel.disabled = true;
  state.prepareActionErrors = [];
  try {
    const response = await fetch('/api/prepare/cancel', { method: 'POST' });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok === true) {
      state.prepareTask = body.task;
      renderAssets();
      if (body.task?.status === 'running') startPreparePolling();
      return;
    }
    state.prepareActionErrors = body?.errors ?? [`取消失败（HTTP ${response.status}）`];
    renderAssets();
  } catch (error) {
    state.prepareActionErrors = [`取消失败：${error.message}`];
    renderAssets();
  } finally {
    ui.slotVideoPrepareCancel.disabled = false;
  }
}

/** 触发预览：数量只随本次请求发送，不写进 project.json。 */
async function startPreview() {
  if (state.project === null) return;
  if (state.dirty) {
    state.previewActionErrors = ['请先保存工程再预览'];
    renderPreviewPanel();
    return;
  }

  // ADR 0019：预览与出片用同一个画布预设，两者不可能不一致。
  const preset = projectPreset(state.project);
  const frames = Number(ui.previewFrames.value);
  if (!Number.isInteger(frames) || frames < 1) {
    state.previewActionErrors = ['抽帧数量必须是正整数'];
    renderPreviewPanel();
    return;
  }

  state.previewActionErrors = [];
  ui.previewStart.disabled = true;
  try {
    const response = await fetch('/api/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project: state.projectPath, preset, frames }),
    });
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));

    if (response.status === 202 && body.ok === true) {
      state.previewTask = body.task;
      renderPreviewPanel();
      startPreviewPolling();
      return;
    }
    // 409 等拒绝不再往正式渲染状态里写：两套任务快照严格分开。
    state.previewActionErrors = body.errors ?? [`HTTP ${response.status}`];
    renderPreviewPanel();
  } catch (error) {
    state.previewActionErrors = [`预览请求失败：${error.message}`];
    renderPreviewPanel();
  } finally {
    renderPreviewPanel();
  }
}

// ---------------------------------------------------------------------------
// 素材面板：只读浏览授权根目录（#15 / #16 的选择控件插入到本段之后）
// ---------------------------------------------------------------------------
/** 建议偏移量面板：只读展示探测依据；微调与采用都是显式动作，不自动写入。 */
function renderOffsetSuggestion() {
  const suggestion = state.offsetSuggestion;
  const confirmed = state.project?.alignmentOffsetMs ?? 0;
  const deltaMs = suggestion?.deltaMs ?? null;
  const suggested = suggestion?.suggestedOffsetMs ?? null;

  ui.offsetCreationTime.textContent = `容器创建时刻：${suggestion?.creationTime ?? '—'}`;
  ui.offsetFirstSample.textContent = `运动记录首点时刻：${suggestion?.firstSampleTime ?? '—'}`;
  ui.offsetDelta.textContent = deltaMs === null
    ? '时间差：—'
    : `时间差：${deltaMs > 0 ? '+' : ''}${deltaMs} ms（视频 0 秒对应的运动时刻）`;
  ui.offsetSource.textContent = `数据来源：${suggestion?.source ?? '—'}`;

  if (suggestion === null) {
    ui.offsetSuggestion.textContent = '建议偏移量：—（探测视频后显示）';
  } else if (suggested === null) {
    ui.offsetSuggestion.textContent = '建议偏移量：无（不可信，见下方原因）';
  } else {
    ui.offsetSuggestion.textContent = `建议偏移量：${suggested} ms（未写入，需显式「采用建议值」）`;
  }

  const reason = suggestion?.reason ?? null;
  ui.offsetReason.hidden = reason === null;
  ui.offsetReason.textContent = reason ?? '';

  ui.offsetCurrent.textContent = `当前已确认对齐偏移：${confirmed} ms`;
  ui.offsetInput.value = state.offsetDraft ?? String(confirmed);
  ui.offsetApply.disabled = suggested === null;
}

/** 槽位当前持有的文件路径（相对授权根）；空槽位返回 null。 */
function slotPath(slot) {
  return (slot === 'video' ? state.project?.sourceVideo?.path : state.project?.tcx?.path) ?? null;
}

/** 槽位当前文件所在目录；文件在授权根就返回空串，空槽位返回 null。 */
function slotDir(slot) {
  const path = slotPath(slot);
  if (typeof path !== 'string') return null;
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

/** 这条目录项是否就是某个槽位当前持有的那个文件。 */
function currentSlotOf(entryPath) {
  if (entryPath === slotPath('video')) return 'video';
  if (entryPath === slotPath('tcx')) return 'tcx';
  return null;
}

/** 槽位摘要的第二行：已选文件的关键规格，未选就是一句话说明。 */
function slotSubText(slot) {
  if (slot === 'video') {
    const video = state.project?.sourceVideo;
    if (!video?.path) return '尚未选择';
    const probed = video.probed;
    if (!probed) return '已选，规格待探测';
    const bits = [`${probed.width}×${probed.height}`];
    if (Number(probed.rotation)) bits.push(`旋转 ${probed.rotation}°`);
    bits.push(formatShortDuration(probed.durationSec));
    return bits.join(' · ');
  }
  const tcx = state.project?.tcx;
  if (!tcx?.path) return '尚未选择';
  const bits = [];
  if (Number.isFinite(tcx.distanceMeters)) bits.push(`${(tcx.distanceMeters / 1000).toFixed(2)} km`);
  if (Number.isFinite(tcx.trackpoints)) bits.push(`${tcx.trackpoints} 个采样点`);
  if (Number.isFinite(tcx.laps)) bits.push(`${tcx.laps} 圈`);
  return bits.length > 0 ? bits.join(' · ') : '已选，统计待解析';
}

function formatShortDuration(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function shortRootName(root) {
  const parts = String(root).split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : String(root);
}

/** 文件条目按后缀分类；目录没有类别。 */
function assetKindOf(entry) {
  return entry.type === 'file' ? classifyAsset(assetExtension(entry.name)) : null;
}

/** 一个槽位卡片：路径、规格、状态徽标与「选择 / 更换」按钮。 */
function renderSlot(slot) {
  const isVideo = slot === 'video';
  const card = isVideo ? ui.slotVideo : ui.slotTcx;
  const path = isVideo ? state.project?.sourceVideo?.path : state.project?.tcx?.path;
  const sub = isVideo ? ui.slotVideoSub : ui.slotTcxSub;
  const badge = isVideo ? ui.slotVideoState : ui.slotTcxState;
  const pathLine = isVideo ? ui.slotVideoPath : ui.slotTcxPath;
  const choose = isVideo ? ui.slotVideoChoose : ui.slotTcxChoose;

  card.classList.toggle('filled', Boolean(path));
  card.classList.toggle('active', state.assetSlot === slot);
  sub.textContent = slotSubText(slot);
  badge.textContent = path ? '已就绪' : '待选择';
  badge.classList.toggle('ok', Boolean(path));
  pathLine.textContent = path ?? '—';
  pathLine.title = path ?? '';
  choose.textContent = path ? '更换…' : '选择…';
}

/** 面包屑取代纯文本路径框：每一段都能点回该层。 */
function renderCrumbs() {
  const parts = state.assetDir === '' ? [] : state.assetDir.split('/');
  const nodes = [];

  const root = document.createElement('button');
  root.type = 'button';
  root.className = 'crumb';
  root.dataset.crumb = '';
  root.textContent = state.assetRoots[0] ? shortRootName(state.assetRoots[0]) : '素材';
  nodes.push(root);

  let acc = '';
  for (const part of parts) {
    acc = acc === '' ? part : `${acc}/${part}`;
    const sep = document.createElement('span');
    sep.className = 'crumb-sep';
    sep.textContent = '/';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'crumb';
    button.dataset.crumb = acc;
    button.textContent = part;
    nodes.push(sep, button);
  }

  const last = nodes[nodes.length - 1];
  if (last.classList.contains('crumb')) last.classList.add('current');
  ui.assetCrumbs.replaceChildren(...nodes);
}

function groupHead(text) {
  const item = document.createElement('li');
  item.className = 'asset-group-head';
  item.textContent = text;
  return item;
}

/** 可折叠的分组标题：目录与其他文件默认收起，视频与 TCX 常驻可见。 */
function collapsibleGroup({ label, count, expanded, key }) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'asset-group-head as-button';
  button.dataset.groupToggle = key;
  button.textContent = `${label} · ${count} ${expanded ? '▾' : '▸'}`;
  button.setAttribute('aria-expanded', String(expanded));
  item.append(button);
  return item;
}

/**
 * 单条素材的 DOM。dataset 的四个字段是既有浏览器测试的取样契约，
 * 分组标题不参与取样（它们不带 dataset），因此这里只给真实条目赋值。
 */
function assetRow(entry) {
  const kind = assetKindOf(entry);
  const item = document.createElement('li');
  item.className = `asset-entry ${entry.type}${kind === null ? '' : ` kind-${kind}`}`;
  // 「当前已选」标记：换素材时得先看见哪个是现在用的那个。
  const isCurrent = entry.type === 'file' && currentSlotOf(entry.path) !== null;
  if (isCurrent) {
    item.classList.add('current');
    item.setAttribute('aria-current', 'true');
  }
  item.dataset.name = entry.name;
  item.dataset.path = entry.path;
  item.dataset.type = entry.type;
  item.dataset.selectable = String(entry.selectable);

  const glyph = document.createElement('span');
  glyph.className = 'asset-kind';
  glyph.textContent = entry.type === 'dir' ? '▸' : kind === 'video' ? '▶' : kind === 'tcx' ? '⤴' : '·';
  item.append(glyph);

  const name = document.createElement('span');
  name.className = 'asset-name';
  name.textContent = entry.name;
  item.append(name);

  const tag = document.createElement('span');
  if (entry.type === 'dir') {
    tag.className = 'asset-tag';
    tag.textContent = '目录';
  } else if (entry.selectable) {
    tag.className = 'asset-tag selectable';
    tag.textContent = kind === 'video' ? '视频' : kind === 'tcx' ? 'TCX' : '可选';
  } else {
    tag.className = 'asset-tag muted';
    tag.textContent = '不可选';
  }
  item.append(tag);

  if (isCurrent) {
    const current = document.createElement('span');
    current.className = 'asset-tag current';
    current.textContent = '当前';
    current.title = '该槽位现在用的就是这个文件';
    item.append(current);
  }

  if (entry.type === 'file' && entry.selectable && (kind === 'video' || kind === 'tcx')) {
    const probe = actionButton(`probe-${kind}`, '选择/探测');
    probe.className = 'asset-action';
    item.append(probe);
  }
  return item;
}

/**
 * 过滤视图里同类文件一个都没有时的空态行。
 *
 * 空列表不能再只说「已隐藏 N 个其他文件」——那是在解释「为什么没有它」，
 * 而使用者此刻要的是「我的文件在哪」。按钮直接跳到槽位文件所在的目录，
 * 空槽位（还没选过）则退到授权根。
 */
function emptySlotRow(kind) {
  const item = document.createElement('li');
  item.className = 'asset-empty';

  const note = document.createElement('p');
  note.className = 'asset-empty-note';
  note.textContent = kind === 'video'
    ? '这个目录里选不出源视频；它可能在别的目录。'
    : '这个目录里选不出运动记录；它可能在别的目录。';
  item.append(note);

  const dir = slotDir(kind);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mini ghost';
  button.dataset.emptyGoto = kind;
  button.textContent = dir === null || dir === ''
    ? '去授权根目录'
    : `去 ${dir}（当前文件所在目录）`;
  item.append(button);

  return item;
}

/** 目录行；分组收起时把它们留在 DOM 里但不可见（面包屑与测试仍能取到）。 */
function dirRows(dirs) {
  const rows = dirs.map(assetRow);
  if (!state.dirExpanded) rows.forEach((row) => { row.hidden = true; });
  return rows;
}

/** 「其他文件」同理：默认收起，避免一堆 README / .gitignore 把素材挤走。 */
function otherRows(files) {
  const rows = files.map(assetRow);
  if (!state.othersExpanded) rows.forEach((row) => { row.hidden = true; });
  return rows;
}

/** 全部视图按类别分组：目录优先，其余按视频 / TCX / 其他分开。 */
function groupedRows(entries) {
  const dirs = entries.filter((entry) => entry.type === 'dir');
  const videos = entries.filter((entry) => assetKindOf(entry) === 'video');
  const tcx = entries.filter((entry) => assetKindOf(entry) === 'tcx');
  const others = entries.filter((entry) => entry.type === 'file' && assetKindOf(entry) === null);

  const rows = [];
  if (dirs.length > 0) {
    rows.push(
      collapsibleGroup({ label: '目录', count: dirs.length, expanded: state.dirExpanded, key: 'dirs' }),
      ...dirRows(dirs),
    );
  }
  if (videos.length > 0) {
    rows.push(groupHead(`源视频 · ${videos.length}`), ...videos.map(assetRow));
  }
  if (tcx.length > 0) {
    rows.push(groupHead(`运动记录（TCX） · ${tcx.length}`), ...tcx.map(assetRow));
  }
  if (others.length > 0) {
    rows.push(
      collapsibleGroup({ label: '其他文件', count: others.length, expanded: state.othersExpanded, key: 'others' }),
      ...otherRows(others),
    );
  }
  return rows;
}

/** 规格行文本：有探测事实时按派生物新鲜度重算，否则保留探测时缓存的那一行。 */
function videoSpecText() {
  if (state.videoProbe === null) return state.assetProbeSpec;
  return describeVideoSpec(
    state.videoProbe.probed,
    state.videoProbe.spec,
    { prepared: state.prepareSnapshot?.prepared ?? null },
  );
}

/** 就绪 / 过期 / 进行中的人类可读状态；错误只取第一行，不把整段 stderr 塞进槽位。 */
function prepareStatusText() {
  const task = state.prepareTask;
  const prepared = state.prepareSnapshot?.prepared ?? null;
  if (task !== null) {
    if (task.status === 'running') {
      return `准备 8 bit 副本：进行中（${RENDER_STAGE_LABELS[task.stage] ?? '处理中'}）`;
    }
    if (task.status === 'success') return '准备 8 bit 副本：已完成';
    if (task.status === 'canceled') return '准备 8 bit 副本：已取消，未留下半成品';
    return `准备失败：${String(task.error ?? '').split('\n')[0] || '未知原因'}`;
  }
  if (prepared?.status === 'ready') {
    return `已准备 8 bit 副本 · 生成于 ${formatPreparedAt(prepared.record?.createdAt)}`;
  }
  if (prepared?.status === 'stale') {
    return `旧副本已过期：${String(prepared.reason ?? '源视频已变化').split('\n')[0]}；请重新准备`;
  }
  if (Number.isInteger(state.videoProbe?.spec?.bitDepth)
      && state.videoProbe.spec.bitDepth > 8) {
    return '10 bit 素材：出片前需准备 8 bit 副本（不会自动转码）';
  }
  return '';
}

/** 槽位旁的准入入口与状态：按钮只在「确实需要转码且没有任务在跑」时出现。 */
function renderPrepareSlot() {
  if (ui.slotVideoPrepare === undefined || ui.slotVideoPrepare === null) return;
  const task = state.prepareTask;
  const prepared = state.prepareSnapshot?.prepared ?? null;
  const bitDepth = state.videoProbe?.spec?.bitDepth ?? state.prepareSnapshot?.spec?.bitDepth;
  const needsPrepare = Number.isInteger(bitDepth) && bitDepth > 8 && prepared?.ready !== true;

  ui.slotVideoPrepare.hidden = !needsPrepare || task?.status === 'running';
  ui.slotVideoPrepareCancel.hidden = task?.status !== 'running';
  const parts = [prepareStatusText(), ...state.prepareActionErrors];
  ui.slotVideoPrepareStatus.textContent = parts.filter(Boolean).join('；');
  ui.slotVideoPrepareStatus.hidden = parts.every((part) => !part);
  ui.slotVideoPrepareStatus.classList.toggle('ready', prepared?.ready === true);
  ui.slotVideoPrepareStatus.classList.toggle('bad', state.prepareActionErrors.length > 0
    || task?.status === 'failure');

  // 准备失败时在槽位下方展示完整 CLI 错误（含 FFmpeg stderr 摘录），与渲染 / 预览一致；
  // 槽位状态行仍只保留单行摘要，不撑破布局。
  const cliError = task?.status === 'failure' && task.error
    ? [messageItem('转码 CLI', task.error, true)]
    : [];
  ui.prepareErrors.replaceChildren(...cliError);
  ui.prepareErrors.hidden = cliError.length === 0;
}

/**
 * 转码成功后从服务端重载工程（#52 评审）。
 *
 * CLI 直接写 project.json（含 `prepared`），编辑器的内存副本仍是启动转码前的那份；
 * 若此时直接保存，PUT 会把新记录抹掉。因此成功后必须先 GET 一次，以服务端副本为准。
 * 有未保存的本地编辑时不整体替换（那会丢使用者的改动），只并入 `sourceVideo.prepared`。
 *
 * @returns {Promise<boolean>} 重载是否成功；失败时保持 pending，保存会再试一次并拒绝落盘。
 */
async function reloadProjectAfterPrepare() {
  if (!state.prepareReloadPending || state.project === null) return true;
  try {
    const response = await fetch(projectApiUrl(state.projectPath));
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      throw new Error((body?.errors ?? [`HTTP ${response.status}`]).join('；'));
    }
    const served = body.project;
    const servedPrepared = served?.sourceVideo?.prepared;
    if (state.dirty) {
      state.project = {
        ...state.project,
        sourceVideo: servedPrepared === undefined
          ? state.project.sourceVideo
          : { ...state.project.sourceVideo, prepared: servedPrepared },
      };
    } else {
      state.project = served;
      state.preset = resolvePreset(projectPreset(served));
    }
    state.prepareReloadPending = false;
    refresh();
    renderAssets();
    return true;
  } catch (error) {
    state.prepareActionErrors = [
      ...state.prepareActionErrors,
      `准备完成后重新载入工程失败：${error.message}（保存前会重试）`,
    ];
    renderAssets();
    return false;
  }
}

/** GET /api/prepare 的响应是界面唯一事实来源：不自己推算估时或派生物状态。 */
function applyPrepareSnapshot(body) {
  const wasSuccess = state.prepareTask?.status === 'success';
  state.prepareTask = body.task ?? null;
  state.prepareSnapshot = body.snapshot ?? null;
  if (body.snapshot?.probed && body.snapshot?.spec) {
    state.videoProbe = { probed: body.snapshot.probed, spec: body.snapshot.spec };
  }
  if (body.snapshot?.prepared?.ready === true && body.snapshot.prepared.record !== null
      && state.project !== null) {
    // 先同步一份记录让界面立刻自洽；权威副本仍以转码成功后的 GET /api/project 为准。
    state.project = {
      ...state.project,
      sourceVideo: { ...state.project.sourceVideo, prepared: body.snapshot.prepared.record },
    };
  }
  if (body.task?.status === 'success' && !wasSuccess) {
    state.prepareReloadPending = true;
    void reloadProjectAfterPrepare();
  }
  if (body.task?.status === 'running') startPreparePolling();
  else stopPreparePolling();
  renderAssets();
}

/** 素材面板的失败只在面板内展示：不弹 toast，也不冒泡成未捕获异常。 */
function renderAssets() {
  renderSlot('video');
  renderSlot('tcx');
  renderCrumbs();
  renderOffsetSuggestion();

  ui.assetRoots.textContent = state.assetRoots.length > 0
    ? `授权根目录：${state.assetRoots.join('、')}`
    : '授权根目录：—';
  // 这两行视觉上隐藏，供屏幕阅读器播报；槽位卡片负责给人看。
  ui.assetSourceVideo.textContent = `当前源视频：${state.project?.sourceVideo?.path ?? '—'}`;
  ui.assetSourceTcx.textContent = `当前运动记录文件（TCX）：${state.project?.tcx?.path ?? '—'}`;
  ui.assetProbeSpec.textContent = videoSpecText();
  ui.assetProbeTcxSpec.textContent = state.assetProbeTcxSpec;
  ui.assetBrowseAll.hidden = state.assetSlot === null;
  renderPrepareSlot();

  // 越权 / 请求失败：列表必须彻底清空，否则残留旧条目会让人以为浏览成功了。
  if (state.assetErrors.length > 0) {
    ui.assetEntries.replaceChildren();
    ui.assetFilterNote.textContent = '';
    ui.assetStatus.classList.add('bad');
    ui.assetStatus.textContent = state.assetErrors.join('；');
    return;
  }

  const kind = state.assetSlot;
  const entries = state.assetEntries;
  if (kind === null) {
    ui.assetFilterNote.textContent = '全部文件；点上方的槽位可以只看某一类。';
    ui.assetEntries.replaceChildren(...groupedRows(entries));
  } else {
    // 前导空格是刻意的：`label` 只用来拼进句子，拼出来是「只显示 TCX 文件与目录」。
    const label = kind === 'video' ? '视频' : ' TCX 文件';
    const dirs = entries.filter((entry) => entry.type === 'dir');
    const files = entries.filter((entry) => entry.type === 'file' && assetKindOf(entry) === kind);
    const hidden = entries.filter((entry) => entry.type === 'file' && assetKindOf(entry) !== kind).length;

    if (files.length === 0) {
      // 空结果时不再播报「已隐藏 N 个其他文件」：那句话在解释「为什么没有它」，
      // 而使用者此刻要的是「我的文件在哪」。
      ui.assetFilterNote.textContent = `这个目录没有${label}。`;
    } else {
      ui.assetFilterNote.textContent = `只显示${label}与目录`
        + `${hidden > 0 ? `（已隐藏 ${hidden} 个其他文件）` : ''}。`;
    }

    ui.assetEntries.replaceChildren(
      ...(dirs.length > 0
        ? [collapsibleGroup({ label: '目录', count: dirs.length, expanded: state.dirExpanded, key: 'dirs' }), ...dirRows(dirs)]
        : []),
      ...files.map(assetRow),
      ...(files.length === 0 ? [emptySlotRow(kind)] : []),
    );
  }

  ui.assetStatus.classList.remove('bad');
  ui.assetStatus.textContent = state.assetStatus;
  syncCalibrateGate();
}

/**
 * 校准的门槛只有一个：两个槽位是否都选好了。
 *
 * 没选齐就不能进校准（不然拿着半份素材去对时间没有意义）；
 * 选齐之后进不进是用户自己的事 —— 布局与出片从不被这件事拦住。
 */
function syncCalibrateGate() {
  const ready = assetsReady();

  const button = ui.stageNav.querySelector('button[data-stage="calibrate"]');
  if (button !== null) {
    button.disabled = !ready;
    button.title = ready ? '' : '先选齐源视频与运动记录文件';
    const sub = button.querySelector('.rail-sub');
    if (sub !== null) sub.textContent = ready ? '对齐偏移（可选）' : '待选齐素材';
  }

  ui.calibrateGate.hidden = ready;
  ui.calibrateOpen.setAttribute('aria-disabled', String(!ready));
  ui.calibrateOpen.tabIndex = ready ? 0 : -1;

  ui.renderCalibrationHint.hidden = state.project === null;
  ui.renderCalibrationHint.textContent = state.project === null
    ? ''
    : `出片将使用当前对齐偏移 ${state.project.alignmentOffsetMs ?? 0} ms；可在「校准」里确认。`;

  // 素材被换掉或工程重载后槽位落空时，别把人留在已经不可用的校准阶段。
  if (!ready && state.stage === 'calibrate') setStage('assets', { force: true });
}

/** 异步浏览；所有失败都收进面板状态，保证 consoleErrors 保持为 0。 */
async function browseAsset(dir) {
  state.assetErrors = [];
  state.assetStatus = '浏览中…';
  renderAssets();
  try {
    const response = await fetch(`/api/asset/browse?dir=${encodeURIComponent(dir)}`);
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));
    if (!response.ok || body.ok !== true) {
      state.assetErrors = body.errors ?? [`HTTP ${response.status}`];
      state.assetEntries = [];
      state.assetStatus = '';
    } else {
      state.assetRoots = body.roots ?? [];
      state.assetDir = body.dir ?? '';
      state.assetEntries = body.entries ?? [];
      state.assetStatus = `${state.assetEntries.length} 项`;
      // 越权时保留用户输入的路径，方便看清是哪个路径被拒；成功时才同步回真实目录。
      ui.assetDirInput.value = state.assetDir;
    }
  } catch (error) {
    state.assetErrors = [`浏览请求失败：${error.message}`];
    state.assetEntries = [];
    state.assetStatus = '';
  }
  renderAssets();
}

/**
 * 素材探测的共用控制流：fetch → 解析 → 展示 → 写回 state.project → 复用 saveProject() →
 * 失败时精确回滚。视频与 TCX 只在字段名、展示文本与写回形状上不同。
 *
 * saveProject() 返回 false 表示客户端联合校验或服务端校验拒绝；此时把字段回滚到
 * 写回前的值并重绘，让面板与磁盘保持一致。端点只读，探测失败时磁盘天然不变。
 */
async function probeAsset(entryPath, {
  field, specKey, displaySpec, writeBack, savedLabel, onProbed,
}) {
  if (state.project === null) return;

  state.assetErrors = [];
  state.assetStatus = '探测中…';
  renderAssets();

  try {
    const url = `/api/asset/probe?path=${encodeURIComponent(entryPath)}`
      + `&project=${encodeURIComponent(state.projectPath)}`;
    const response = await fetch(url);
    const body = await response.json().catch(() => ({
      ok: false,
      errors: [`服务返回的不是 JSON（HTTP ${response.status}）`],
    }));
    if (!response.ok || body.ok !== true) {
      state.assetErrors = body.errors ?? [`HTTP ${response.status}`];
      state.assetStatus = '';
      renderAssets();
      return;
    }

    const { probed } = body;
    state[specKey] = displaySpec(probed, body);
    if (onProbed !== undefined) onProbed(body);

    const snapshot = state.project[field];
    state.project = {
      ...state.project,
      [field]: writeBack(probed, body.relativePath, snapshot),
    };
    const saved = await saveProject();
    if (!saved) {
      // saveProject() 的校验摘要与错误列表已在界面上；这里只重绘素材面板，
      // 不能再调用 renderValidation()，否则会把「保存已拒绝」摘要覆盖掉。
      state.project = { ...state.project, [field]: snapshot };
      renderAssets();
      return;
    }
    state.assetStatus = `已写入${savedLabel}：${body.relativePath}`;
    renderAssets();
  } catch (error) {
    state.assetErrors = [`探测请求失败：${error.message}`];
    state.assetStatus = '';
    renderAssets();
  }
}

/**
 * 探测到的帧率文本（`30000/1001`）→ 供人读的数值；不可解析时原样返回。
 *
 * @param {string} text
 * @returns {string}
 */
function frameRateLabel(text) {
  const [numerator, denominator = '1'] = String(text).split('/');
  const value = Number(numerator) / Number(denominator);
  if (!Number.isFinite(value) || value <= 0) return text;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/** 派生物生成时刻：只做展示格式化，解析不了就原样输出，不谎报一个时间。 */
function formatPreparedAt(value) {
  if (typeof value !== 'string' || value === '') return '时间未知';
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : value;
}

/**
 * 源视频规格的一行摘要：画幅 / 像素比 / 时长 + 编码 / 色深 / 帧率，并把两类会影响出片的
 * 事实直接标出来（ADR 0020 / ADR 0022）：
 * - 色深 > 8 bit 未准备副本时提示转码入口；派生物新鲜时改说「已准备」+ 生成时刻；
 *   派生物过期时提示重转，绝不冒充「已准备」；
 * - 帧率与工程 `output.fps` 不同会被重采样，这里提前说「出片按 N fps 重采样」。
 *
 * @param {{ width: number, height: number, sar: string, dar: string,
 *           rotation: number, durationSec: number }} probed
 * @param {{ codecName?: string|null, pixFmt?: string|null, bitDepth?: number|null,
 *           frameRateText?: string|null }} spec
 * @param {{ prepared?: object|null }} [options]
 * @returns {string}
 */
function describeVideoSpec(probed, spec, { prepared = null } = {}) {
  const parts = [
    `规格：${probed.width}×${probed.height}`,
    `SAR ${probed.sar}`,
    `DAR ${probed.dar}`,
    `旋转 ${probed.rotation}°`,
    `时长 ${probed.durationSec} s`,
  ];

  const codec = [spec.codecName, spec.pixFmt].filter((part) => typeof part === 'string' && part !== '');
  if (codec.length > 0) parts.push(codec.join(' '));
  if (Number.isInteger(spec.bitDepth)) parts.push(`${spec.bitDepth} bit`);
  if (typeof spec.frameRateText === 'string' && spec.frameRateText !== '') {
    parts.push(`${frameRateLabel(spec.frameRateText)} fps`);
  }

  let text = parts.join(' · ');

  if (Number.isInteger(spec.bitDepth) && spec.bitDepth > 8) {
    if (prepared?.ready === true) {
      text += ` · 已准备 8 bit 副本（生成于 ${formatPreparedAt(prepared.record?.createdAt)}）`;
    } else if (prepared?.status === 'stale') {
      text += ` · 注意：${spec.bitDepth} bit 素材，旧的 8 bit 副本已过期，请重新准备`;
    } else {
      text += ` · 注意：${spec.bitDepth} bit 素材，成片编码为 8 bit，`
        + '出片前必须先用 ffmpeg 转成 8 bit，否则导出会被拒绝；'
        + '可点下方「准备 8 bit 副本」';
    }
  }

  if (typeof spec.frameRateText === 'string' && spec.frameRateText !== '') {
    const [numerator, denominator = '1'] = spec.frameRateText.split('/');
    const rate = Number(numerator) / Number(denominator);
    const targetFps = Number.isFinite(state.project?.output?.fps) ? state.project.output.fps : 30;
    if (Number.isFinite(rate) && rate > 0 && Math.abs(rate - targetFps) > 0.01) {
      text += ` · 注意：帧率与成片 ${targetFps} fps 不同，出片会按帧率比重采样（时长不变）`;
    }
  }

  return text;
}

/** 选中源视频：探测规格 → 展示 → 写回（保留原路径上的其他探测字段）→ 落盘。 */
async function probeAssetVideo(entryPath) {
  await probeAsset(entryPath, {
    field: 'sourceVideo',
    specKey: 'assetProbeSpec',
    savedLabel: '源视频',
    // 编码 / 色深 / 帧率随探测结果返回（`body.spec`），不写进 project.json：
    // 它们是真会影响出片的素材事实，所以在选素材这一步就说清楚，而不是等到出片才报错。
    displaySpec: (probed, body) => describeVideoSpec(probed, body.spec ?? {}),
    writeBack: (probed, relativePath, snapshot) => ({
      ...(snapshot ?? {}),
      path: relativePath,
      probed,
    }),
    // 建议值只进面板状态，不写进 project.json；重新探测只替换建议，不动已确认的偏移。
    onProbed: (body) => {
      state.offsetSuggestion = body.offsetSuggestion ?? null;
      state.videoProbe = {
        probed: body.probed,
        spec: body.spec ?? {},
      };
    },
  });
  // 换素材后 prepared 记录可能已经过期：以服务端 GET 的判定为准，不沿用上一次的「已准备」。
  await syncPrepareTaskFromServer();
}

/** 选中运动记录文件（TCX）：探测统计 → 展示（含首点时刻）→ 写回三个统计值 → 落盘。 */
async function probeAssetTcx(entryPath) {
  await probeAsset(entryPath, {
    field: 'tcx',
    specKey: 'assetProbeTcxSpec',
    savedLabel: '运动记录文件（TCX）',
    displaySpec: (probed, body) => `距离：${probed.distanceMeters} m`
      + ` · 采样点：${probed.trackpoints} · Lap：${probed.laps}`
      + ` · 首点时刻：${body.firstSampleTime ?? '—'}`,
    writeBack: (probed, relativePath) => ({
      path: relativePath,
      distanceMeters: probed.distanceMeters,
      trackpoints: probed.trackpoints,
      laps: probed.laps,
    }),
  });
}

/**
 * 写入对齐偏移：先改内存 → 复用 saveProject() → 被拒时回滚到写回前的值。
 * 与素材写回同一套模式，面板与磁盘始终保持一致。
 */
async function commitAlignmentOffset(value, { label }) {
  if (state.project === null) return;

  if (!Number.isInteger(value)) {
    state.assetErrors = ['对齐偏移必须是整数毫秒'];
    state.assetStatus = '';
    renderAssets();
    return;
  }

  const snapshot = state.project.alignmentOffsetMs ?? 0;
  state.assetErrors = [];
  state.project = { ...state.project, alignmentOffsetMs: value };
  const saved = await saveProject();
  if (!saved) {
    state.project = { ...state.project, alignmentOffsetMs: snapshot };
    renderAssets();
    return;
  }
  state.offsetDraft = null;
  state.assetStatus = `已写入${label}：${value} ms`;
  renderAssets();
}

/**
 * 进校准阶段时补一次建议值。
 *
 * offsetSuggestion 只存在内存里（重新探测才更新），刷新页面后必然为空；
 * 这里从只读的 /api/asset/probe 重新取一次，不改工程、不写盘。
 */
async function refreshOffsetSuggestion() {
  if (state.offsetSuggestion !== null) return;
  const path = state.project?.sourceVideo?.path;
  if (typeof path !== 'string' || path === '') return;
  try {
    const url = `/api/asset/probe?path=${encodeURIComponent(path)}`
      + `&project=${encodeURIComponent(state.projectPath)}`;
    const response = await fetch(url);
    const body = await response.json().catch(() => null);
    if (body?.ok === true) {
      state.offsetSuggestion = body.offsetSuggestion ?? null;
      renderAssets();
    }
  } catch {
    // 校准是可选步骤：取不到建议值也不该打断任何操作。
  }
}

// ---------------------------------------------------------------------------
// 指针交互：事件坐标 → 预设像素 → 纯函数
// ---------------------------------------------------------------------------

/** 事件坐标换算成画布预设像素（按 canvas 实际显示尺寸等比反算）。 */
function canvasPoint(event) {
  const rect = ui.canvas.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * (state.preset.width / rect.width),
    y: (event.clientY - rect.top) * (state.preset.height / rect.height),
  };
}

function contains(rect, point) {
  return point.x >= rect.x && point.x <= rect.x + rect.width
    && point.y >= rect.y && point.y <= rect.y + rect.height;
}

function hitComponent(point) {
  const rects = layoutRects(components(), state.preset);
  for (let index = rects.length - 1; index >= 0; index -= 1) {
    if (contains(rects[index].rect, point)) return rects[index];
  }
  return null;
}

function hitHandle(point) {
  const selected = selectedComponent();
  if (selected === null) return null;

  const rect = componentRect(selected);
  const corners = {
    nw: { x: rect.x, y: rect.y },
    ne: { x: rect.x + rect.width, y: rect.y },
    sw: { x: rect.x, y: rect.y + rect.height },
    se: { x: rect.x + rect.width, y: rect.y + rect.height },
  };

  for (const [name, corner] of Object.entries(corners)) {
    if (Math.abs(point.x - corner.x) <= HANDLE_HIT && Math.abs(point.y - corner.y) <= HANDLE_HIT) {
      return name;
    }
  }
  return null;
}

function beginDrag(event, point, mode, handle) {
  const component = selectedComponent();
  if (component === null) return;

  const startRect = componentRect(component);
  state.drag = {
    id: component.id,
    component,
    mode,
    handle,
    startPoint: point,
    startRect,
    rect: startRect,
    candidate: component,
    overflow: [],
  };
  state.actionError = null;
  ui.canvas.setPointerCapture?.(event.pointerId);
}

function updateCursor(event) {
  if (state.drag !== null) return;
  const point = canvasPoint(event);
  const handle = hitHandle(point);
  if (handle !== null) {
    ui.canvas.style.cursor = handle === 'nw' || handle === 'se' ? 'nwse-resize' : 'nesw-resize';
    return;
  }
  ui.canvas.style.cursor = hitComponent(point) === null ? 'default' : 'move';
}

ui.canvas.addEventListener('pointerdown', (event) => {
  if (state.project === null || event.button !== 0) return;

  const point = canvasPoint(event);
  const handle = hitHandle(point);
  if (handle !== null) {
    beginDrag(event, point, 'resize', handle);
    draw();
    return;
  }

  const hit = hitComponent(point);
  if (hit === null) {
    state.selectionId = null;
    refresh();
    return;
  }

  state.selectionId = hit.component.id;
  beginDrag(event, point, 'move', null);
  refresh();
});

ui.canvas.addEventListener('pointermove', (event) => {
  if (state.drag === null) {
    if (state.project !== null) updateCursor(event);
    return;
  }

  event.preventDefault();
  const point = canvasPoint(event);
  const delta = {
    dx: point.x - state.drag.startPoint.x,
    dy: point.y - state.drag.startPoint.y,
  };
  const rect = state.drag.mode === 'move'
    ? translateRect(state.drag.startRect, delta)
    : resizeRect(state.drag.startRect, state.drag.handle, delta);

  state.drag.rect = rect;
  state.drag.candidate = toCandidateComponent(state.drag.component, rect, state.preset);
  state.drag.overflow = safeAreaOverflow(state.drag.candidate, state.preset);
  draw();
});

ui.canvas.addEventListener('pointerup', (event) => {
  if (state.drag === null) return;

  const drag = state.drag;
  state.drag = null;
  try {
    ui.canvas.releasePointerCapture(event.pointerId);
  } catch {
    // 指针已释放时忽略。
  }

  const result = commitComponent(drag.component, drag.rect, state.preset);
  if (result.accepted) {
    setComponents(replaceComponent(components(), result.component));
    state.actionError = null;
  } else {
    state.actionError = `拖动被拦下，已回退到上一个合法位置：组件 ${drag.id} ${describeOverflow(result.overflow)}`;
  }
  refresh();
});

ui.canvas.addEventListener('pointercancel', () => {
  if (state.drag === null) return;
  state.drag = null;
  refresh();
});

// ---------------------------------------------------------------------------
// 侧栏事件
// ---------------------------------------------------------------------------

function setComponents(next) {
  state.project = { ...state.project, layout: { ...state.project.layout, components: next } };
  state.dirty = true;
  state.serverErrors = [];
}

ui.componentList.addEventListener('click', (event) => {
  const item = event.target.closest('li[data-id]');
  if (item === null) return;
  // 勾选框的点击交给 change 事件处理：这里先重绘会把正在勾的那个节点换掉。
  if (event.target.closest('input') !== null) return;

  const id = item.dataset.id;
  const action = event.target.closest('button')?.dataset.action;
  if (action === 'raise') setComponents(changeLayer(components(), id, 1));
  if (action === 'lower') setComponents(changeLayer(components(), id, -1));

  state.selectionId = id;
  state.actionError = null;
  refresh();
});

ui.componentList.addEventListener('change', (event) => {
  const subcomponent = event.target.closest('input[data-action="subcomponent"]');
  if (subcomponent !== null) {
    const id = subcomponent.closest('li[data-id]').dataset.id;
    const enabled = subcomponent.checked;
    setComponents(setSubcomponent(components(), id, subcomponent.dataset.sub, enabled, state.preset));
    state.selectionId = id;
    refresh();
    return;
  }

  const checkbox = event.target.closest('input[data-action="visible"]');
  if (checkbox === null) return;

  const id = checkbox.closest('li[data-id]').dataset.id;
  setComponents(setVisible(components(), id, checkbox.checked));
  refresh();
});

ui.gridToggle.addEventListener('change', () => {
  state.gridVisible = ui.gridToggle.checked;
  draw();
});

ui.load.addEventListener('click', () => {
  loadProject(ui.projectPath.value.trim() || 'project.json').catch((error) => {
    reportError(error);
    renderValidation();
  });
});

ui.projectPath.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  ui.load.click();
});

/**
 * 退出：确认后请服务端收尾，再摆出「已退出」遮罩。
 *
 * 页面不负责杀进程：`POST /api/shutdown` 会由服务端释放暂停、按组终止 CLI、关监听；
 * 宿主（启动器或 CLI 入口）收到 `shutdown-requested` 后退出。两条启动路径共用同一套收尾。
 */
async function requestQuit() {
  if (state.quitting) return;

  const running = [];
  if (state.renderTask?.status === 'running') running.push('渲染');
  if (state.previewTask?.status === 'running') running.push('抽帧预览');
  if (state.prepareTask?.status === 'running') running.push('准备 8 bit 副本');
  const message = running.length > 0
    ? `「${running.join('」「')}」还在跑，退出会取消它们。确定退出？`
    : '退出编辑器并停止本地服务？';
  if (!window.confirm(message)) return;

  state.quitting = true;
  stopRenderPolling();
  stopPreviewPolling();
  stopPreparePolling();
  stopFtpPolling();
  ui.quit.disabled = true;

  try {
    const response = await fetch('/api/shutdown', {
      method: 'POST',
      headers: { 'x-editor-command': 'shutdown' },
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      throw new Error(body?.errors?.[0] ?? `HTTP ${response.status}`);
    }
    ui.shutdownOverlay.hidden = false;
    if (running.length > 0) {
      ui.shutdownText.textContent = `已取消「${running.join('」「')}」，本地服务已停止。可以关掉这个标签页了。`;
    }
  } catch (error) {
    // 退出失败要把界面还原，否则用户既退不出去也点不动别的。
    state.quitting = false;
    ui.quit.disabled = false;
    window.alert(`退出失败：${error.message}\n\n服务可能还在运行，可以关掉启动它的终端窗口。`);
  }
}

ui.quit.addEventListener('click', () => {
  requestQuit();
});

ui.save.addEventListener('click', () => {
  saveProject();
});

ui.renderStart.addEventListener('click', () => {
  startRender();
});

ui.cleanupStart.addEventListener('click', () => {
  cleanupIntermediateArtifacts();
});

ui.renderCancel.addEventListener('click', () => {
  cancelRender();
});

ui.renderPause.addEventListener('click', () => {
  toggleRenderPause();
});

// 成片交付面板：折叠 / 只读目录浏览 / 发送，都不写工程配置。
ui.ftpToggle.addEventListener('click', () => {
  const opened = ui.ftpBody.hidden;
  ui.ftpBody.hidden = !opened;
  ui.ftpToggle.textContent = opened ? '收起面板' : '展开面板';
  ui.ftpToggle.setAttribute('aria-expanded', String(opened));
});

ui.ftpAutoDelete.addEventListener('change', () => {
  // 只在 JS 会话内存里切换；不落盘、不写 localStorage / sessionStorage。
  state.ftpAutoDelete = ui.ftpAutoDelete.checked;
  renderFtpPanel();
});

ui.ftpAnonymous.addEventListener('change', () => {
  const anonymous = ui.ftpAnonymous.checked;
  ui.ftpCredentials.hidden = anonymous;
  // 切回匿名立即丢弃已输入的凭据：既不回显，也不会随后续请求发出。
  if (anonymous) {
    ui.ftpUser.value = '';
    ui.ftpPassword.value = '';
  }
});

ui.ftpBrowse.addEventListener('click', () => {
  browseFtpDir(state.ftpDir);
});

ui.ftpDirs.addEventListener('click', (event) => {
  const up = event.target.closest('[data-ftp-up]');
  if (up !== null) {
    browseFtpDir(up.dataset.ftpUp);
    return;
  }
  const button = event.target.closest('[data-ftp-dir]');
  if (button !== null) browseFtpDir(button.dataset.ftpDir);
});

ui.ftpSend.addEventListener('click', () => {
  startFtpTransfer();
});

ui.ftpCancel.addEventListener('click', () => {
  cancelFtpTransfer();
});

ui.previewStart.addEventListener('click', () => {
  startPreview();
});

// 页内大图查看器：按钮与键盘都与当前预览任务的 images 对齐。
document.getElementById('viewer-close').addEventListener('click', closePreviewViewer);
document.getElementById('viewer-prev').addEventListener('click', () => stepPreviewViewer(-1));
document.getElementById('viewer-next').addEventListener('click', () => stepPreviewViewer(1));
ui.previewViewer.addEventListener('click', (event) => {
  if (event.target === ui.previewViewer) closePreviewViewer();
});
document.addEventListener('keydown', (event) => {
  if (state.previewViewerIndex === null) return;
  if (event.key === 'Escape') closePreviewViewer();
  else if (event.key === 'ArrowLeft') stepPreviewViewer(-1);
  else if (event.key === 'ArrowRight') stepPreviewViewer(1);
  else return;
  event.preventDefault();
});

// 淡入淡出：开关立即生效，毫秒在 change（失焦 / 回车）时写入，避免边打字边落盘。
ui.fadeInEnabled.addEventListener('change', () => {
  commitFadeSide('in', { enabled: ui.fadeInEnabled.checked });
});
ui.fadeInMs.addEventListener('change', () => {
  commitFadeSide('in', { ms: Number(ui.fadeInMs.value) });
});
ui.fadeOutEnabled.addEventListener('change', () => {
  commitFadeSide('out', { enabled: ui.fadeOutEnabled.checked });
});
ui.fadeOutMs.addEventListener('change', () => {
  commitFadeSide('out', { ms: Number(ui.fadeOutMs.value) });
});

ui.timezone.addEventListener('change', () => {
  commitTimezone(ui.timezone.value);
});

ui.renderOut.addEventListener('input', () => {
  state.renderOutTouched = true;
});

ui.assetGo.addEventListener('click', () => {
  browseAsset(ui.assetDirInput.value.trim());
});

ui.assetDirInput.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  ui.assetGo.click();
});

ui.assetUp.addEventListener('click', () => {
  const { assetDir } = state;
  const parent = assetDir.includes('/') ? assetDir.slice(0, assetDir.lastIndexOf('/')) : '';
  browseAsset(parent);
});

// 建议偏移量：只有这两个显式动作会写入 alignmentOffsetMs。
ui.offsetApply.addEventListener('click', () => {
  const suggested = state.offsetSuggestion?.suggestedOffsetMs;
  if (!Number.isInteger(suggested)) return;
  commitAlignmentOffset(suggested, { label: '建议偏移量' });
});

ui.offsetSave.addEventListener('click', () => {
  const raw = ui.offsetInput.value.trim();
  const value = Number(raw);
  if (raw === '' || !Number.isInteger(value)) {
    state.assetErrors = ['对齐偏移必须是整数毫秒'];
    state.assetStatus = '';
    renderAssets();
    return;
  }
  commitAlignmentOffset(value, { label: '对齐偏移' });
});

ui.offsetInput.addEventListener('input', () => {
  state.offsetDraft = ui.offsetInput.value;
});

ui.assetEntries.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-group-toggle]');
  if (toggle !== null) {
    if (toggle.dataset.groupToggle === 'dirs') state.dirExpanded = !state.dirExpanded;
    if (toggle.dataset.groupToggle === 'others') state.othersExpanded = !state.othersExpanded;
    renderAssets();
    return;
  }
  const goto = event.target.closest('[data-empty-goto]');
  if (goto !== null) {
    // 空槽位退到授权根；已选过的直奔它的目录。空态按钮不能点成死路。
    browseAsset(slotDir(goto.dataset.emptyGoto) ?? '').then(revealSlotBrowse);
    return;
  }
  const action = event.target.closest('button')?.dataset.action;
  if (action === 'probe-video') {
    const item = event.target.closest('li[data-path]');
    if (item !== null) probeAssetVideo(item.dataset.path);
    return;
  }
  if (action === 'probe-tcx') {
    const item = event.target.closest('li[data-path]');
    if (item !== null) probeAssetTcx(item.dataset.path);
    return;
  }
  if (action !== undefined) return;
  const item = event.target.closest('li[data-type="dir"]');
  if (item === null) return;
  browseAsset(item.dataset.path);
});

// 左导航：切换工作阶段。锁定项由 disabled 拦在按钮层，这里再兜一次。
ui.stageNav.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-stage]');
  if (button === null || button.disabled) return;
  setStage(button.dataset.stage);
});

/**
 * 把素材浏览器搬到使用者眼前：滚进视野、拿到焦点、并给一次脉冲。
 *
 * 「更换」的操作对象在按钮下方三百多像素处，任何只改状态不搬视野的实现
 * 在矮窗口里都等于没反应 —— 见 ADR-0015 修订 1。
 */
function revealSlotBrowse() {
  const list = ui.assetEntries;
  if (list === null) return;
  list.scrollIntoView({ block: 'nearest' });
  list.focus({ preventScroll: true });

  const current = list.querySelector('li.current');
  if (current !== null) current.scrollIntoView({ block: 'nearest' });

  // 重排一次再挂类，否则连点两次时动画不会重播。
  list.classList.remove('pulse');
  void list.offsetWidth;
  list.classList.add('pulse');
}

/**
 * 进入某个槽位的浏览视图。
 *
 * 两个入口共用它，但职责不同（ADR-0015 修订 1）：
 * - `navigate: false`（点槽位卡片）→ 只看这一类有什么，留在当前目录；
 * - `navigate: true`（点「更换…」）→ 直达该槽位当前文件所在目录，并标出当前行。
 *
 * 文件在授权根时目录是空串，**空串也是有效目录**：早先的 `dir !== ''` 守卫
 * 让根目录的 TCX 永远跳不回去，列表还会在 `assets/` 里空着 —— 这就是
 * 「点更换没反应」的正身。
 */
async function openSlotBrowse(slot, { navigate = true } = {}) {
  state.assetSlot = slot;
  const dir = slotDir(slot);

  // 空槽位没有「当前文件目录」可跳：留在使用者正在浏览的目录，只切过滤视图。
  if (navigate && dir !== null && dir !== state.assetDir) {
    await browseAsset(dir);
  } else {
    renderAssets();
  }
  revealSlotBrowse();
}

// 槽位按钮进入该类型的过滤视图；退出过滤统一走「全部文件」。
ui.slotVideoChoose.addEventListener('click', () => {
  openSlotBrowse('video');
});

ui.slotVideoPrepare.addEventListener('click', () => {
  startPrepare();
});

ui.slotVideoPrepareCancel.addEventListener('click', () => {
  cancelPrepareTask();
});

ui.slotTcxChoose.addEventListener('click', () => {
  openSlotBrowse('tcx');
});

// 卡片本体只切过滤视图，不搬家：想看这一类有什么，和「我要换掉当前这个」是两件事。
for (const [card, slot] of [[ui.slotVideo, 'video'], [ui.slotTcx, 'tcx']]) {
  card?.addEventListener('click', (event) => {
    if (event.target.closest('button') !== null) return; // 按钮自己有监听器
    openSlotBrowse(slot, { navigate: false });
  });
}

ui.assetBrowseAll.addEventListener('click', () => {
  state.assetSlot = null;
  renderAssets();
});

ui.assetCrumbs.addEventListener('click', (event) => {
  const crumb = event.target.closest('[data-crumb]');
  if (crumb === null) return;
  browseAsset(crumb.dataset.crumb ?? '');
});

// 校准是可选的：跳过只是把阶段推到布局，不改任何偏移量。
ui.calibrateSkip.addEventListener('click', () => {
  setStage('layout');
});

window.addEventListener('resize', () => {
  if (state.project === null) return;
  applyScale();
  draw();
});

// ---------------------------------------------------------------------------
// 启动与错误上报
// ---------------------------------------------------------------------------

/** 运行期错误既写进页面（供 headless 冒烟检查），也进侧栏错误列表。 */
function reportError(error) {
  const message = error instanceof Error ? error.message : String(error);
  state.runtimeErrors = [...state.runtimeErrors, message];
  const item = document.createElement('div');
  item.textContent = message;
  ui.consoleErrors.append(item);
  const count = Number(document.body.dataset.consoleErrors ?? '0') + 1;
  document.body.dataset.consoleErrors = String(count);
}

function installErrorReporting() {
  window.addEventListener('error', (event) => {
    reportError(event.error ?? new Error(event.message));
  });
  window.addEventListener('unhandledrejection', (event) => {
    reportError(event.reason ?? new Error('未处理的 Promise 拒绝'));
  });
}

async function main() {
  installErrorReporting();
  await registerFonts();
  await loadSample();
  await loadProject(state.projectPath);
  await browseAsset('');
  // ?stage=calibrate 之类的深链只用于评审便利，仍然受门槛约束。
  const params = new URLSearchParams(window.location.search);
  const presetStage = params.get('stage');
  setStage(presetStage ?? 'assets', { force: presetStage === null });
  // ?slot=video 直接展开该槽位的过滤视图（同样只为评审便利）。
  const presetSlot = params.get('slot');
  if (presetSlot === 'video' || presetSlot === 'tcx') await openSlotBrowse(presetSlot);

  document.body.dataset.editorReady = 'true';
  document.title = 'hud-editor-ready';
}

main().catch((error) => {
  reportError(error);
  renderValidation();
  ui.summary.classList.remove('good');
  ui.summary.classList.add('bad');
  ui.summary.textContent = `编辑器启动失败：${error.message}`;
  ui.readout.textContent = `编辑器启动失败：${error.message}`;
});
