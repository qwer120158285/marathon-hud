/**
 * 抽帧预览的命名与默认值（纯模块，不依赖画布 / FFmpeg）。
 *
 * 服务端也要算默认预览目录名与抽帧数量，但不该因此加载画布适配层；
 * CLI 与服务端共用这一份定义，避免两处各写一套时间戳格式。
 */

/** 默认抽帧数量（首 / 尾 + 中间五张）。 */
export const DEFAULT_PREVIEW_FRAMES = 7;

/** manifest 结构版本；字段不兼容变更时递增。 */
export const PREVIEW_MANIFEST_VERSION = 1;

/** 默认预览目录名：UTC 时间戳。冒号与点替换成短横线，方便直接当目录名。 */
export function previewTimestamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-');
}

/** 预览图文件名：frame-<6 位补零>.png。 */
export function previewFrameFileName(frame) {
  return `frame-${String(frame).padStart(6, '0')}.png`;
}
