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
 * 近无损中间片参数：出片还会按 output.codec/crf 再压一次，这一遍必须足够干净；
 * 音频直接 copy（HUD 不改音频），`-map 0` 保留全部轨道。
 */
export const PREPARE_ENCODE_ARGS = Object.freeze([
  '-c:v', 'libx264',
  '-crf', '14',
  '-preset', 'medium',
  '-pix_fmt', 'yuv420p',
  '-c:a', 'copy',
  '-map', '0',
]);

function quote(value) {
  return `"${String(value).replace(/(["\\])/g, '\\$1')}"`;
}

/** 可直接粘贴执行的 ffmpeg 命令（含像素格式与音频保留）。 */
export function formatPrepareCommand(sourcePath, outputPath) {
  return ['ffmpeg', '-i', quote(sourcePath), ...PREPARE_ENCODE_ARGS, quote(outputPath)].join(' ');
}
