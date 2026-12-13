/**
 * 原型数据层（archive/prototypes/page-refactor）。
 *
 * 两条数据来源：
 * 1. 经本地编辑器服务读真实 project.json 与真实目录（推荐：`npm run editor` 后访问本页）；
 * 2. 拿不到服务时退回内置示例，页面仍可评审（file:// 直接预览也能打开）。
 *
 * 所有写操作只改内存：不落盘、不启动 CLI、不产生任何副作用。
 */

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm']);
const TCX_EXT = new Set(['.tcx']);

function fallbackClassify(ext) {
  if (VIDEO_EXT.has(ext)) return 'video';
  if (TCX_EXT.has(ext)) return 'tcx';
  return null;
}

function fallbackResolveComponentRect(component, preset) {
  const { anchor, col, row, colSpan, rowSpan } = component;
  const { cellSize, width, height } = preset;
  const x = anchor.endsWith('left') ? col * cellSize : width - (col + colSpan) * cellSize;
  const y = anchor.startsWith('top') ? row * cellSize : height - (row + rowSpan) * cellSize;
  return { x, y, width: colSpan * cellSize, height: rowSpan * cellSize };
}

const FALLBACK_BUILTINS = {
  'douyin-portrait': {
    displayName: '抖音竖屏', width: 1080, height: 1920,
    safeInset: { left: 64, right: 64, top: 160, bottom: 240 },
  },
  'bilibili-landscape': {
    displayName: 'B 站横屏', width: 1920, height: 1080,
    safeInset: { left: 64, right: 64, top: 80, bottom: 120 },
  },
};

function fallbackResolvePreset(id) {
  const raw = FALLBACK_BUILTINS[id];
  if (raw === undefined) throw new Error(`未知画布预设 ${id}`);
  const scale = Math.min(raw.width, raw.height) / 1080;
  const cellSize = 40 * scale;
  const inset = {
    left: raw.safeInset.left * scale,
    right: raw.safeInset.right * scale,
    top: raw.safeInset.top * scale,
    bottom: raw.safeInset.bottom * scale,
  };
  return {
    id,
    displayName: raw.displayName,
    width: raw.width,
    height: raw.height,
    cellSize,
    safeInset: inset,
    safeArea: {
      x: inset.left,
      y: inset.top,
      width: raw.width - inset.left - inset.right,
      height: raw.height - inset.top - inset.bottom,
    },
  };
}

export let classifyAsset = fallbackClassify;
export let resolveComponentRect = fallbackResolveComponentRect;
export let BUILTIN_PRESETS = FALLBACK_BUILTINS;
export let resolvePreset = fallbackResolvePreset;
export let servedMode = false;

try {
  const [assetTypes, layout, presets] = await Promise.all([
    import('/shared/asset-types.js'),
    import('/shared/layout.js'),
    import('/shared/presets.js'),
  ]);
  classifyAsset = assetTypes.classifyAsset;
  resolveComponentRect = layout.resolveComponentRect;
  BUILTIN_PRESETS = presets.BUILTIN_PRESETS;
  resolvePreset = presets.resolvePreset;
  servedMode = true;
} catch {
  // file:// 或服务未启动：用内置等价实现，页面仍然可用。
}

export const componentNames = {
  progress: '进度条',
  route: '路线',
  metrics: '指标',
  weather: '天气',
};

const SAMPLE_PROJECT = {
  version: 1,
  targetPresets: ['douyin-portrait', 'bilibili-landscape'],
  gridVersion: 1,
  layout: {
    sourcePresetId: 'douyin-portrait',
    components: [
      { id: 'progress', anchor: 'top-right', col: 4, row: 4, colSpan: 19, rowSpan: 2, zIndex: 2, visible: true },
      { id: 'route', anchor: 'top-left', col: 2, row: 7, colSpan: 9, rowSpan: 9, zIndex: 1, visible: true },
      { id: 'metrics', anchor: 'top-left', col: 2, row: 16, colSpan: 7, rowSpan: 8, zIndex: 3, visible: true },
      { id: 'weather', anchor: 'bottom-left', col: 2, row: 19, colSpan: 7, rowSpan: 5, zIndex: 2, visible: true },
    ],
  },
  sourceVideo: {
    path: 'assets/DJI_20261124150353_0061_D.MP4',
    probed: { width: 1920, height: 1080, rotation: -90, durationSec: 1646.38 },
  },
  tcx: { path: 'activity_yangzhou.tcx', distanceMeters: 5007.01, trackpoints: 1706, laps: 6 },
  timezone: 'Asia/Shanghai',
  alignmentOffsetMs: -11500,
  output: { path: './out/douyin-portrait.mp4', fps: 30, codec: 'libx264', pixFmt: 'yuv420p' },
  fade: { in: { enabled: true, ms: 2000 }, out: { enabled: true, ms: 2000 } },
};

const SAMPLE_DIRS = {
  '': [
    { name: 'assets', path: 'assets', type: 'dir', selectable: false },
    { name: 'out', path: 'out', type: 'dir', selectable: false },
    { name: 'activity_20250921.tcx', path: 'activity_20250921.tcx', type: 'file', selectable: true },
    { name: 'activity_662602587.tcx', path: 'activity_662602587.tcx', type: 'file', selectable: true },
    { name: 'activity_yangzhou.tcx', path: 'activity_yangzhou.tcx', type: 'file', selectable: true },
    { name: 'project.json', path: 'project.json', type: 'file', selectable: false },
    { name: 'README.md', path: 'README.md', type: 'file', selectable: false },
  ],
  assets: [
    { name: 'DJI_20261124150353_0061_D.MP4', path: 'assets/DJI_20261124150353_0061_D.MP4', type: 'file', selectable: true },
    { name: 'DJI_20261018102215_0042_D.MP4', path: 'assets/DJI_20261018102215_0042_D.MP4', type: 'file', selectable: true },
    { name: 'gopro_yangzhou_half.MP4', path: 'assets/gopro_yangzhou_half.MP4', type: 'file', selectable: true },
    { name: 'route-preview.png', path: 'assets/route-preview.png', type: 'file', selectable: false },
    { name: 'hud-fonts.json', path: 'assets/hud-fonts.json', type: 'file', selectable: false },
  ],
  out: [
    { name: 'douyin-portrait.mp4', path: 'out/douyin-portrait.mp4', type: 'file', selectable: true },
    { name: 'bilibili-landscape.mp4', path: 'out/bilibili-landscape.mp4', type: 'file', selectable: true },
  ],
};

/** 载入工程；失败时返回示例工程并标记来源。 */
export async function loadProject(projectPath = 'project.json') {
  if (servedMode) {
    try {
      const response = await fetch(`/api/project?path=${encodeURIComponent(projectPath)}`);
      const body = await response.json();
      if (response.ok && body.ok === true) {
        return { project: body.project, source: 'real', errors: [] };
      }
      return { project: null, source: 'real', errors: body.errors ?? [`HTTP ${response.status}`] };
    } catch (error) {
      return { project: null, source: 'real', errors: [`读取失败：${error.message}`] };
    }
  }
  return { project: structuredClone(SAMPLE_PROJECT), source: 'sample', errors: [] };
}

/** 浏览目录；示例模式下查内置表。 */
export async function browse(dir) {
  if (servedMode) {
    try {
      const response = await fetch(`/api/asset/browse?dir=${encodeURIComponent(dir)}`);
      const body = await response.json();
      if (response.ok && body.ok === true) {
        return { ok: true, roots: body.roots ?? [], dir: body.dir ?? '', entries: body.entries ?? [] };
      }
      return { ok: false, errors: body.errors ?? [`HTTP ${response.status}`], roots: [], dir, entries: [] };
    } catch (error) {
      return { ok: false, errors: [`浏览失败：${error.message}`], roots: [], dir, entries: [] };
    }
  }
  return {
    ok: true,
    roots: ['示例素材根目录'],
    dir,
    entries: structuredClone(SAMPLE_DIRS[dir] ?? []),
  };
}

/** 条目属于哪一类素材；目录与不可选项返回 null。 */
export function kindOf(entry) {
  if (entry.type !== 'file' || entry.selectable !== true) return null;
  const dot = entry.name.lastIndexOf('.');
  return classifyAsset(dot < 0 ? '' : entry.name.slice(dot).toLowerCase());
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const total = Math.round(seconds);
  const mm = Math.floor(total / 60);
  const ss = String(total % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export function formatKm(meters) {
  if (!Number.isFinite(meters)) return '—';
  return `${(meters / 1000).toFixed(2)} km`;
}
