/**
 * 3D 帧流的 FFmpeg 编码输入（ADR-0026 决策 3：FFmpeg 是唯一最终编码入口）。
 *
 * Phase 0 的 3D 底层片段是单路视频：没有 HUD overlay、没有源视频，
 * 因此不需要 buildFfmpegArgs 的 filter_complex。参数是它的单输入子集：
 * pipe:0 的 rawvideo rgba → H.264 / yuv420p / faststart。
 *
 * 进程管理、背压、提前退出、stderr 尾部裁剪都直接复用 cli/ffmpeg.mjs 的
 * startFfmpeg —— 不在 3D 子系统里复制第二套 FFmpeg 生命周期逻辑。
 */

/**
 * @param {{
 *   outputPath: string, width: number, height: number, fps: number, totalFrames: number,
 *   codec?: string, pixFmt?: string, crf?: number, preset?: string, outputFormat?: string,
 * }} options
 * @returns {string[]}
 */
export function buildEncodeArgs({
  outputPath,
  width,
  height,
  fps,
  totalFrames,
  codec = 'libx264',
  pixFmt = 'yuv420p',
  crf = 19,
  preset = 'medium',
  outputFormat = null,
}) {
  if (!Number.isInteger(totalFrames) || totalFrames <= 0) {
    throw new RangeError(`总帧数必须是正整数，实际为 ${totalFrames}`);
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`帧率必须是正数，实际为 ${fps}`);
  }
  for (const value of [width, height]) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new RangeError(`尺寸必须是正整数，实际为 ${width}×${height}`);
    }
  }

  const formatArgs = outputFormat === null ? [] : ['-f', outputFormat];

  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostats',
    '-progress', 'pipe:1',
    '-y',
    '-f', 'rawvideo',
    '-pixel_format', 'rgba',
    '-video_size', `${width}x${height}`,
    '-framerate', String(fps),
    '-i', 'pipe:0',
    '-t', String(Number((totalFrames / fps).toFixed(6))),
    '-map', '0:v:0',
    '-an',
    '-c:v', codec,
    '-preset', preset,
    '-crf', String(crf),
    '-pix_fmt', pixFmt,
    '-movflags', '+faststart',
    ...formatArgs,
    outputPath,
  ];
}
