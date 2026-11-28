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
import { BUILTIN_PRESETS, BUILTIN_PRESET_IDS, resolvePreset } from '../shared/presets.js';
import { createHudRenderer } from '../core/hud-core.mjs';
import {
  FADE_MAX_MS,
  formatFadeSummary,
  normalizeFade,
  resolveFade,
} from '../shared/fade.js';
import { describeOverflow, resolveComponentRect, safeAreaOverflow } from '../shared/layout.js';
import { formatNumber } from '../shared/format.js';
import { assetExtension, classifyAsset } from '../shared/asset-types.js';
import { createCanvas, registerFonts } from './preview.js';
import {
  changeLayer,
  commitComponent,
  layoutRects,
  replaceComponent,
  resizeRect,
  serializeProject,
  setVisible,
  switchSourcePreset,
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
  sourcePreset: document.getElementById('source-preset'),
  targetPresets: document.getElementById('target-presets'),
  projectPath: document.getElementById('project-path'),
  projectMeta: document.getElementById('project-meta'),
  load: document.getElementById('load'),
  save: document.getElementById('save'),
  gridToggle: document.getElementById('grid-toggle'),
  componentList: document.getElementById('component-list'),
  summary: document.getElementById('validation-summary'),
  warnings: document.getElementById('warnings'),
  errors: document.getElementById('errors'),
  consoleErrors: document.getElementById('console-errors'),
  renderPreset: document.getElementById('render-preset'),
  renderOut: document.getElementById('render-out'),
  renderStart: document.getElementById('render-start'),
  renderPause: document.getElementById('render-pause'),
  renderCancel: document.getElementById('render-cancel'),
  fadeInEnabled: document.getElementById('fade-in-enabled'),
  fadeInMs: document.getElementById('fade-in-ms'),
  fadeOutEnabled: document.getElementById('fade-out-enabled'),
  fadeOutMs: document.getElementById('fade-out-ms'),
  fadeSummary: document.getElementById('fade-summary'),
  fadeErrors: document.getElementById('fade-errors'),
  fadeWarnings: document.getElementById('fade-warnings'),
  renderStatus: document.getElementById('render-status'),
  renderErrors: document.getElementById('render-errors'),
  renderReport: document.getElementById('render-report'),
  previewFrames: document.getElementById('preview-frames'),
  previewStart: document.getElementById('preview-start'),
  previewHint: document.getElementById('preview-hint'),
  previewStatus: document.getElementById('preview-status'),
  previewErrors: document.getElementById('preview-errors'),
  previewGrid: document.getElementById('preview-grid'),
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
  /** 抽帧预览任务（#42）：与正式渲染分开保存，预览失败不覆盖渲染报告。 */
  previewTask: null,
  previewPollingTimer: null,
  previewPollingInFlight: false,
  previewActionErrors: [],
  /** 淡入淡出输入被拒的原因（与 Schema 同口径的 UI 兜底）；保存成功后清空。 */
  fadeErrors: [],
  /** 素材面板：授权根（真实路径）、当前相对目录、表项与只读浏览的结果/错误。 */
  assetRoots: [],
  assetDir: '',
  assetEntries: [],
  assetStatus: '',
  assetErrors: [],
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
  state.preset = resolvePreset(body.project.layout.sourcePresetId);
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
}

/**
 * 保存：先对全部目标预设联合校验，通过后才 PUT；服务端再用同一份 Schema 复核。
 * 任何一步失败都把错误文本留在界面上，不静默吞掉。
 */
async function saveProject() {
  if (state.project === null) return false;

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
    ui.summary.textContent = `已保存 ${body.path}：全部目标预设联合校验通过（${components().length} 个组件）`;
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
  renderPresetBar();
  renderProjectMeta();
  renderComponentList();
  renderValidation();
  renderAssets();
  renderRenderPanel();
  applyScale();
  draw();
}

function renderPresetBar() {
  ui.sourcePreset.value = state.project.layout.sourcePresetId;

  ui.targetPresets.replaceChildren(...state.project.targetPresets.map((id) => {
    const item = document.createElement('li');
    item.textContent = `${presetName(id)}（${id}）`;
    return item;
  }));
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
    return item;
  }));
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
    ...result.errors.map((error) => messageItem(
      `预设 ${error.presetId ?? '—'} · 组件 ${error.componentId ?? '—'}`,
      error.message,
      true,
    )),
  ];
  ui.errors.replaceChildren(...errorItems);

  const warningItems = [
    ...(state.previewError === null ? [] : [messageItem('预览', `预览暂不可用：${state.previewError}`, false)]),
    ...result.warnings.map((warning) => messageItem(
      `预设 ${warning.presetId ?? '—'} · 组件 ${warning.componentId ?? '—'} ↔ ${warning.otherComponentId ?? '—'}`,
      warning.message,
      false,
    )),
  ];
  ui.warnings.replaceChildren(...warningItems);

  ui.summary.classList.remove('good', 'bad');
  if (state.actionError !== null) {
    ui.summary.classList.add('bad');
    ui.summary.textContent = state.actionError;
    return;
  }

  if (result.ok) {
    ui.summary.classList.add('good');
    ui.summary.textContent = `全部目标预设通过联合校验：${state.project.targetPresets
      .map((id) => presetName(id)).join('、')}（${components().length} 个组件）`;
    return;
  }

  ui.summary.classList.add('bad');
  ui.summary.textContent = `存在 ${result.errors.length} 处越界，保存会被拒绝`;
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
  if (!Number.isInteger(nextSide.ms) || nextSide.ms < 1 || nextSide.ms > FADE_MAX_MS) {
    state.fadeErrors = [`${label}时长必须是 1–${FADE_MAX_MS} ms 的整数`];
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

  const targets = state.project.targetPresets ?? [];
  const previous = ui.renderPreset.value;
  ui.renderPreset.replaceChildren(...targets.map((id) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = `${presetName(id)}（${id}）`;
    return option;
  }));
  if (targets.includes(previous)) ui.renderPreset.value = previous;
  else if (targets.length > 0) ui.renderPreset.value = targets[0];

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
  const preset = ui.renderPreset.value;
  const out = ui.renderOut.value.trim();
  if (preset === '') {
    state.renderActionErrors = ['请先选择目标预设'];
    renderRenderPanel();
    return;
  }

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

/** 缩略图网格：每张都能在新标签打开原图。 */
function renderPreviewGrid(task) {
  const images = task?.status === 'success' && Array.isArray(task.images) ? task.images : [];
  ui.previewGrid.replaceChildren(...images.map((image) => {
    const link = document.createElement('a');
    link.href = image.url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.dataset.frame = String(image.frameIndex);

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

  renderPreviewGrid(task);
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

/** 触发预览：数量只随本次请求发送，不写进 project.json。 */
async function startPreview() {
  if (state.project === null) return;
  if (state.dirty) {
    state.previewActionErrors = ['请先保存工程再预览'];
    renderPreviewPanel();
    return;
  }

  const preset = ui.renderPreset.value;
  if (preset === '') {
    state.previewActionErrors = ['请先选择目标预设'];
    renderPreviewPanel();
    return;
  }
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

/** 素材面板的失败只在面板内展示：不弹 toast，也不冒泡成未捕获异常。 */
function renderAssets() {
  ui.assetRoots.textContent = state.assetRoots.length > 0
    ? `授权根目录：${state.assetRoots.join('、')}`
    : '授权根目录：—';
  // 当前素材路径始终来自项目状态，因此载入与保存后都会随 refresh() 一起刷新。
  ui.assetSourceVideo.textContent = `当前源视频：${state.project?.sourceVideo?.path ?? '—'}`;
  ui.assetSourceTcx.textContent = `当前运动记录文件（TCX）：${state.project?.tcx?.path ?? '—'}`;
  ui.assetProbeSpec.textContent = state.assetProbeSpec;
  ui.assetProbeTcxSpec.textContent = state.assetProbeTcxSpec;
  renderOffsetSuggestion();

  ui.assetEntries.replaceChildren(...state.assetEntries.map((entry) => {
    const item = document.createElement('li');
    item.className = `asset-entry ${entry.type}`;
    item.dataset.name = entry.name;
    item.dataset.path = entry.path;
    item.dataset.type = entry.type;
    item.dataset.selectable = String(entry.selectable);

    const name = document.createElement('span');
    name.className = 'asset-name';
    name.textContent = entry.name;

    const tag = document.createElement('span');
    if (entry.type === 'dir') {
      tag.className = 'asset-tag';
      tag.textContent = '目录';
    } else if (entry.selectable) {
      tag.className = 'asset-tag selectable';
      tag.textContent = '可选';
    } else {
      tag.className = 'asset-tag muted';
      tag.textContent = '不可选';
    }

    item.append(name, tag);

    if (entry.type === 'file' && entry.selectable) {
      const kind = classifyAsset(assetExtension(entry.name));
      if (kind === 'video' || kind === 'tcx') {
        const probe = actionButton(`probe-${kind}`, '选择/探测');
        probe.className = 'asset-action';
        item.append(probe);
      }
    }
    return item;
  }));

  ui.assetStatus.classList.toggle('bad', state.assetErrors.length > 0);
  ui.assetStatus.textContent = state.assetErrors.length > 0
    ? state.assetErrors.join('；')
    : state.assetStatus;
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

/** 选中源视频：探测规格 → 展示 → 写回（保留原路径上的其他探测字段）→ 落盘。 */
async function probeAssetVideo(entryPath) {
  await probeAsset(entryPath, {
    field: 'sourceVideo',
    specKey: 'assetProbeSpec',
    savedLabel: '源视频',
    displaySpec: (probed) => `规格：${probed.width}×${probed.height}`
      + ` · SAR ${probed.sar} · DAR ${probed.dar}`
      + ` · 旋转 ${probed.rotation}° · 时长 ${probed.durationSec} s`,
    writeBack: (probed, relativePath, snapshot) => ({
      ...(snapshot ?? {}),
      path: relativePath,
      probed,
    }),
    // 建议值只进面板状态，不写进 project.json；重新探测只替换建议，不动已确认的偏移。
    onProbed: (body) => { state.offsetSuggestion = body.offsetSuggestion ?? null; },
  });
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

  const id = item.dataset.id;
  const action = event.target.closest('button')?.dataset.action;
  if (action === 'raise') setComponents(changeLayer(components(), id, 1));
  if (action === 'lower') setComponents(changeLayer(components(), id, -1));

  state.selectionId = id;
  state.actionError = null;
  refresh();
});

ui.componentList.addEventListener('change', (event) => {
  const checkbox = event.target.closest('input[data-action="visible"]');
  if (checkbox === null) return;

  const id = checkbox.closest('li[data-id]').dataset.id;
  setComponents(setVisible(components(), id, checkbox.checked));
  refresh();
});

ui.sourcePreset.addEventListener('change', () => {
  if (state.project === null) return;
  state.project = switchSourcePreset(state.project, ui.sourcePreset.value);
  state.preset = resolvePreset(ui.sourcePreset.value);
  state.selectionId = null;
  state.actionError = null;
  state.dirty = true;
  state.pixelProbePending = true;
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

ui.save.addEventListener('click', () => {
  saveProject();
});

ui.renderStart.addEventListener('click', () => {
  startRender();
});

ui.renderCancel.addEventListener('click', () => {
  cancelRender();
});

ui.renderPause.addEventListener('click', () => {
  toggleRenderPause();
});

ui.previewStart.addEventListener('click', () => {
  startPreview();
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

function populatePresetSelect() {
  ui.sourcePreset.replaceChildren(...BUILTIN_PRESET_IDS.map((id) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = `${presetName(id)}（${id}）`;
    return option;
  }));
}

async function main() {
  installErrorReporting();
  populatePresetSelect();
  await registerFonts();
  await loadSample();
  await loadProject(state.projectPath);
  await browseAsset('');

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
