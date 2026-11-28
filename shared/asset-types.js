/**
 * 素材类型的单一数据源：浏览器素材面板与本地 HTTP 服务共用同一组后缀与分类。
 *
 * 零构建原生 ESM：浏览器经服务端的 /shared/ 静态前缀加载，Node 直接 import。
 */

/** 源视频后缀。 */
export const VIDEO_ASSET_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm']);

/** 运动记录文件（TCX）后缀。 */
export const TCX_ASSET_EXTENSIONS = new Set(['.tcx']);

/** 素材面板认为可选的并集（上面两类）。 */
export const ASSET_FILE_EXTENSIONS = new Set([
  ...VIDEO_ASSET_EXTENSIONS,
  ...TCX_ASSET_EXTENSIONS,
]);

/** 取文件名的后缀并转小写，沿用面板原有的 lastIndexOf 口径。 */
export function assetExtension(name) {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

/** 把后缀归类为 'video' / 'tcx'；其他后缀返回 null。 */
export function classifyAsset(extension) {
  if (VIDEO_ASSET_EXTENSIONS.has(extension)) return 'video';
  if (TCX_ASSET_EXTENSIONS.has(extension)) return 'tcx';
  return null;
}

/** 素材面板是否可选中（只认视频与 TCX）。 */
export function isSelectableAsset(extension) {
  return ASSET_FILE_EXTENSIONS.has(extension);
}
