/**
 * 8 bit 派生物的「计划」：路径命名、固定编码参数、可照抄命令（ADR 0022）。
 *
 * 纯函数模块：不读文件、不启动进程。转码 CLI（ticket #51）与出片错误文案
 * （ticket #50）共用同一份定义，避免两处各写一遍参数后悄悄漂移。
 */
import path from 'node:path';

/** 派生产物目录，相对 project.json 所在目录。 */
export const DERIVED_DIR = 'out/derived';

/** 派生物文件名：沿用源文件名主干，插入 `.8bit` 标记。 */
export function derivedFileName(sourcePath) {
  const ext = path.extname(sourcePath);
  const stem = path.basename(sourcePath, ext);
  return `${stem}.8bit${ext}`;
}

/** 派生物相对 project.json 的路径：`out/derived/<stem>.8bit.<ext>`。 */
export function derivedPath(sourcePath) {
  return path.posix.join(DERIVED_DIR, derivedFileName(sourcePath));
}

/**
 * 8 bit 副本（派生素材）的参数：出片还会按 output.codec/crf 再压一次，这一遍必须足够干净；
 * 音频直接 copy（HUD 不改音频）。只映射主视频与全部音轨——不能用 `-map 0` 保留全部流：
 * DJI 等源片带 data 流（djmd/dbgi/tmcd）与 mjpeg 缩略图副视频流，MP4 容器没有它们的 tag，
 * `-map 0` 会在写头时以 `Could not find tag for codec none` 失败（ADR 0022 修订 1）。
 */
export const PREPARE_ENCODE_ARGS = Object.freeze([
  '-c:v', 'libx264',
  '-crf', '14',
  '-preset', 'medium',
  '-pix_fmt', 'yuv420p',
  '-c:a', 'copy',
  '-map', '0:v:0',
  '-map', '0:a?',
]);

function quote(value) {
  return `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
}

/**
 * 可直接粘贴执行的 ffmpeg 命令（含像素格式与音频保留）。
 *
 * 命令必须**独立可执行**：`-y` 免去交互确认，前缀 `mkdir -p` 保证派生物目录存在
 * （CLI 自己会建目录，但照着错误提示手跑的人不该再撞一次「No such file or directory」）。
 */
export function formatPrepareCommand(sourcePath, outputPath) {
  const directory = path.dirname(outputPath);
  const ensureDir = directory === '' || directory === '.' ? '' : `mkdir -p ${quote(directory)} && `;
  return `${ensureDir}${['ffmpeg', '-y', '-i', quote(sourcePath), ...PREPARE_ENCODE_ARGS, quote(outputPath)].join(' ')}`;
}
