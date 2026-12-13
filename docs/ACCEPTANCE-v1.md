# 首版验收 v1

对应 `docs/adr/0006-v1-scope-freeze.md` 的 8 条首版验收标准，以及 `docs/SPEC-v1.md` 第 7 节的检查方式。
第 9 节为 #12 编辑器轻量工作流，第 10 节为 spec #19 的能力补记。
每一条都给出**怎么验证**（可直接复制的命令）与**实测结果**。第 1–8 节为 2026-11-17 在本机
（macOS Intel / Node 22.22.2 / FFmpeg 4.4.1 / `@napi-rs/canvas` 0.1.100 / Chrome 150）的真实输出；
第 9 节为 #12 的编辑器轻量工作流；第 10 节为 2026-11-19 在同一环境复跑的 spec #19 能力补记。

判据与阈值没有为通过而放宽：基准图口径仍是 ADR 0001 修订 1 的原始阈值。

**证据类型**：第 1、2 条的证据是 headless 自动断言（`node:test` 进程边界 + Chrome headless），
不是「人工点开编辑器确认可用」；第 3–8 条是命令行工具与 ffprobe / 像素比对的实测输出。
每条都注明了这一点，避免把自动断言读成人工验收。

## 结论

| # | 验收项 | 结果 |
| --- | --- | --- |
| 1 | 编辑器可以加载并修改 `project.json` | 通过（headless 自动断言） |
| 2 | 网格布局、组件拖动、缩放（整数 Resize）与联合预设校验 | 通过（headless 自动断言） |
| 3 | 浏览器与 Node 使用共享绘制模块 | 通过 |
| 4 | CLI 逐帧生成完整 RGBA 流 | 通过 |
| 5 | FFmpeg 能将 HUD 与原视频合成 | 通过 |
| 6 | 输出 1080p 竖屏与 1080p 横屏 MP4 | 通过 |
| 7 | Golden Image 两个预设均通过 | 通过 |
| 8 | 至少一段真实视频的端到端渲染验证 | 通过（两段） |

---

## 1. 编辑器可以加载并修改 project.json

**怎么验证**

```bash
npm run editor        # http://127.0.0.1:8000/ → 项目填 project.json → 载入 → 拖动 → 保存
node --test tests/editor-server.test.mjs tests/editor-browser.test.mjs
```

**实测结果（headless 自动断言）**

- 编辑器的 `GET /api/project?path=project.json` 读取仓库根配置；`PUT` 落盘前先用与 CLI 相同的
  Schema 契约校验，再对 `targetPresets[]` 全部预设跑联合校验；`PUT 合法配置落盘，并且能被 CLI 的
  Schema 校验通过`（通过）。
- 浏览器侧（Chrome headless）：`编辑器页面载入示例配置：无 console 报错、预览有像素、预设与组件正确渲染`（通过）、
  `载入示例配置、切换组件显隐后保存，落盘 JSON 通过 Schema 校验`（通过）。
- 非法配置返回 422、错误文本回传、磁盘文件不被覆盖；横屏越界的候选布局同样 422 且点名预设 / 组件 / 越界量。
- `tests/editor-server.test.mjs` 9 个用例、`tests/editor-browser.test.mjs` 的浏览器冒烟用例，全部通过。

## 2. 网格布局、拖动、整数 Resize 与联合预设校验

**怎么验证**

```bash
node --test tests/editor-layout.test.mjs tests/joint-validation.test.mjs tests/layout.test.mjs
node cli/render.mjs --project project.json --validate-only
```

**实测结果（headless 自动断言）**

- `拖动 37 × −18 px 后吸附到整数格位，并推导出最近的左下锚点`：通过。
- `东侧 Resize 87 px 吸附为跨 8 格，且仍贴在安全区底边`：通过（Resize 只按整数格）。
- `向下拖出安全区时拒绝提交，组件保持原位并报出下边越界 200 px（5 格）`：通过。
- `竖屏合法、横屏越界时拒绝保存，错误点名预设、组件与越界量`：通过。
- `全部目标预设通过时允许保存，层叠只作为提示返回`：通过（重叠只提示、不阻断）。
- `--validate-only` 实测：`project.json` 的两个目标预设都通过联合校验 ——
  抖音竖屏 27 列 × 48 行、可放置列 2–24 / 行 4–41；B 站横屏 48 列 × 27 行、可放置列 2–45 / 行 2–23；
  `联合校验通过：douyin-portrait、bilibili-landscape（5 个组件）`（`time` 组件默认不可见，仍计入组件清单）。
  即使命令行带了 `--preset douyin-portrait`，本命令仍会打印两个预设段（它总是校验全部目标预设）。

## 3. 浏览器与 Node 使用共享绘制模块

**怎么验证**

```bash
node --test tests/shared-boundary.test.mjs tests/fonts.test.mjs
```

**实测结果**

- `shared/ 源码不引用 window、document、process、require() 或 node: 专有模块`：通过。
- `shared/ 源码只使用随项目打包的 Inter，不出现系统字体名`：通过。
- `绘制代码的字体族只来自 FONT_FAMILY（= FONTS.json 的 Inter）`：通过。
- `FONTS.json` 登记 Inter 4.1 / OFL 1.1，四个字重文件 SHA-256 与清单一致：通过。
- 两端各自只有薄适配层：`cli/adapter.mjs`（`@napi-rs/canvas` + 字体注册）与
  `editor/preview.js`（`FontFace` + 字体就绪等待），绘制全部在 `shared/`。

## 4. CLI 逐帧输出完整 RGBA 流

**怎么验证**

```bash
node cli/render.mjs --project project.json --preset douyin-portrait --dry-run
node cli/render.mjs --project project.landscape.json --preset bilibili-landscape --dry-run
```

**实测结果（两条命令各自独立运行、退出码 0）**

竖屏：

```
画布预设  douyin-portrait（抖音竖屏）
  画布尺寸      1080 × 1920
  视频规格      1080×1920，SAR 1:1，DAR 9:16，旋转 0°，时长 12.000 s
  帧率          30 fps（固定），对齐偏移 0 ms

帧循环完成：360 帧
  每帧字节     1080 × 1920 × 4 = 8294400 字节
  写入 RGBA 管道 2985984000 字节（= 8294400 × 360）
未启动 FFmpeg（--dry-run 只做导出前校验与出帧，不合成）
```

横屏：

```
画布预设  bilibili-landscape（B 站横屏）
  画布尺寸      1920 × 1080
  视频规格      1920×1080，SAR 1:1，DAR 16:9，旋转 0°，时长 12.000 s
  帧率          30 fps（固定），对齐偏移 0 ms

帧循环完成：360 帧
  每帧字节     1920 × 1080 × 4 = 8294400 字节
  写入 RGBA 管道 2985984000 字节（= 8294400 × 360）
未启动 FFmpeg（--dry-run 只做导出前校验与出帧，不合成）
```

两条输出都是本机真实运行的结果，横屏这一段不是由竖屏「像素总数相同」推断出来的：
宽高与视频规格来自各自的 ffprobe 实测。两边的字节数恰好相同，是因为
1080×1920 与 1920×1080 的像素总数相等（都是 2073600），每帧像素负载都是 8294400 字节。
端到端用例里 FFmpeg 收到 360 帧后正常结束，成片 `nb_frames` 也是 360，没有丢帧。

## 5. FFmpeg 将 HUD 与原视频合成

**怎么验证**

```bash
npm run accept:video          # 缺成片会先出片，再验收
node --test tests/e2e-render.test.mjs
```

**实测结果**

```
竖屏（douyin-portrait）out/portrait.mp4
  1080×1920 @ 30/1 fps，360 帧，时长 12.000 s，可完整解码
  抽帧 1 s：HUD 墨迹 166340 像素（route 306 / progress 58802 / metrics 68098 / weather 39134）
  组件矩形外（外扩 24 px 之外）：越界 HUD 像素 0，PSNR 41.20 dB ≥ 35，结构差异 0.002% ≤ 0.1%
横屏（bilibili-landscape）out/landscape.mp4
  1920×1080 @ 30/1 fps，360 帧，时长 12.000 s，可完整解码
  抽帧 1 s：HUD 墨迹 174851 像素（route 2802 / progress 62956 / metrics 69435 / weather 39657）
  组件矩形外（外扩 24 px 之外）：越界 HUD 像素 0，PSNR 39.24 dB ≥ 35，结构差异 0.011% ≤ 0.1%
```

- `ffmpeg -v error -i <成片> -f null -` 无任何输出，退出码 0（可完整解码）。
- 四类组件都在自己的组件矩形内留下墨迹；矩形外没有 HUD 像素，只有 H.264 二次编码噪声。
- `tests/e2e-render.test.mjs` 7 个用例全部通过，含音频轨保留、`--out` 覆盖、
  FFmpeg 失败退出码 3（`output.path` 与 `--out` 两条路径各一个进程级用例）。
- 「源视频构图未被改动」分两层论证，避免只凭参数或只凭观感：
  1. **参数级**：滤镜链只有 `fps` / `setpts` / `format` / `overlay=0:0`，没有 scale / crop / pad
     （`tests/ffmpeg-args.test.mjs`）；
  2. **抽帧像素级**：同一时刻的源视频帧 vs 成片帧逐像素比对，组件矩形外（外扩 24 px，
     扣掉路线箭头）的越界 HUD 像素为 0，PSNR 41.20 dB（竖屏）/ 39.24 dB（横屏），
     结构差异 0.002% / 0.011%——只剩 H.264 二次编码噪声，不是平移或缩放造成的结构性差异。

> 复跑提示：上面的墨迹数与 PSNR 是 T11 那批素材的实测值。用第 8 条的 `assets:prepare`
> 重新准备素材会多一次有损转码，抽帧数字会小幅移动（本次复跑：越界 HUD 像素仍为 0，
> PSNR 39.55 / 39.20 dB，结构差异 0.021% / 0.012%），结论与判据不变。

## 6. 输出 1080p 竖屏与 1080p 横屏 MP4

**怎么验证**

```bash
ffprobe -v error -count_frames -select_streams v:0 \
  -show_entries stream=width,height,r_frame_rate,nb_read_frames -show_entries format=duration \
  -of json out/portrait.mp4 out/landscape.mp4
```

**实测结果**

| 成片 | 宽高 | r_frame_rate | nb_frames | duration |
| --- | --- | --- | --- | --- |
| `out/portrait.mp4` | 1080 × 1920 | 30/1 | 360 | 12.000 s |
| `out/landscape.mp4` | 1920 × 1080 | 30/1 | 360 | 12.000 s |

像素格式 `yuv420p`，编码 `libx264`，帧数 = `round(12 × 30) = 360`。两段源视频都没有音轨，
`-map 0:a?` 因此不产生音轨；带音轨的素材由 `成片保留音频轨` 用例覆盖。

## 7. Golden Image 两个预设均通过

**怎么验证**

```bash
npm run accept:golden
```

**实测结果**

**基准图的版本**：T11 把天气短语从系统 CJK 字体改为随项目打包的英文短语（ADR 0001「字体」），
两张基准图随之重新生成：与上一版相比各差 **586 个像素**（单通道 >8/255 口径），差异包围盒只在
天气组件的短语区域（竖屏 x 858–918 / y 1608–1621；横屏 x 1698–1758 / y 768–781），其余区域逐字节相同。
因此下面的「Node 侧 0 差异」是**同源回归检查**（同一实现重跑必须逐字节复现），
真正的**跨实现检查**是浏览器侧那两行。

Node 侧（`@napi-rs/canvas`）两个预设都是 0 差异：

- `douyin-portrait` / `bilibili-landscape`：全图非文字 0.0000%、关键区域 0.0000%、文字区全部 0。
- `基准图可重复生成：重跑得到逐字节相同的 PNG`：通过。

浏览器侧（Chrome headless，跨光栅器）：

| 预设 | 非文字全图 | 非文字关键区域 | 文字质心 | 包围盒 | 轮廓 | 墨量差 | 剖面相关 | 剖面 L1 | 12× 粗降采样 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| douyin-portrait | 0.0008% | 0.0052% | 0.572 px | 1 px | 0 px | 11.4524% | 0.9899 | 0.0422 | 1.6026% |
| bilibili-landscape | 0.0008% | 0.0053% | 0.572 px | 1 px | 0 px | 11.4524% | 0.9899 | 0.0422 | 1.6026% |

对照 ADR 0001 修订 1 的阈值：全图 ≤1%、关键区域 ≤0.2%、几何 ≤1 px、相关 ≥0.98、L1 ≤0.05、
墨量 ≤20%、粗降采样 ≤6% —— 全部通过。`tests/golden.test.mjs` 的 4 条失败用例
（组件平移 1 px、文字平移 2 px、墨量减半、换数字）仍然会被判失败，判据没有退化。

两行文字类指标完全相同（质心 0.572 px、包围盒 1 px、轮廓 0 px、墨量 11.4524%、相关 0.9899、
L1 0.0422、12× 降采样 1.6026%），**不是复制粘贴**：两个画布预设的短边都是 1080 px，
`resolveTheme(preset)` 给出的字号与间距完全一致；同一批字形在 Chrome 与 Skia 之间的光栅器差异
随字号一致，所以这些分项逐位相同。非文字百分比在最后一位有差别（0.0052% vs 0.0053%），
原因是两个画布的总像素构成不同，分母不同——这也说明两行是各自算出来的。

## 8. 至少一段真实视频的端到端渲染验证

**素材准备（可复现步骤）**

真实素材不入库（`*.mp4` 被 `.gitignore` 忽略）。本机两段素材各取 12 s，按画布预设缩放并裁齐：

```bash
npm run assets:prepare
# 等价命令（本机素材路径可换）：
ffmpeg -y -t 12 -i ~/Movies/ba8b092acd78ac0a2bbc19583a39af55.mp4 \
  -vf "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1" \
  -r 30 -an -c:v libx264 -crf 18 -preset medium -pix_fmt yuv420p assets/run-portrait.mp4
ffmpeg -y -t 12 -i ~/Movies/bgm.mp4 \
  -vf "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1" \
  -r 30 -an -c:v libx264 -crf 18 -preset medium -pix_fmt yuv420p assets/run-landscape.mp4
```

素材缺失时 `tests/acceptance-video.mjs` 会打印同一段指引（而不是只报「找不到文件」），
退出码 1。缩放 / 裁剪只发生在素材准备阶段，渲染工具本身不做 scale / crop / pad。

**怎么验证**

```bash
node --test tests/tcx-sample.test.mjs         # 真实 TCX 的事实基线
npm run accept:video                          # 两段真实素材的完整链路
```

**实测结果**

- 数据源是真实样本 `activity_662602587.tcx`：4828 个采样点（去重后 4810，18 个重复时间戳）、
  19 个 Lap（18 个完整公里刻度）、18.278 km、1:20:15、首点 `2026-11-15T11:44:02Z`、
  最前 36 点无 GPS、步频 ×2 记 SPM、无 GCT。
- 素材是两段真实拍摄的 12 s 视频（竖屏 1080×1920 / 横屏 1920×1080，30 fps），
  经「编辑器布局 → project.json → CLI 逐帧 RGBA → FFmpeg overlay → 成片」完整跑通，
  ffprobe 规格与 HUD 位置见第 5、6 条。
- 天气是真实取数结果（2026-11-17 实跑 `npm run weather -- --project project.json`）：
  22 °C / 89% / 0.1 mm / WMO 51（DRIZZLE），ERA5 网格 22.952547 / 115.36534。

---

## 9. 编辑器轻量工作流验收（素材面板与渲染面板）

对应 #12 的浏览器轻量工作流，作为 ADR 0006 修订 1 的逐项核对。证据全部来自进程内启动的本地 HTTP 服务与
Chrome headless 自动断言；只记录已实现的行为——本版不提供实时预览，素材准入（10 bit → 8 bit 副本）
按 ADR 0022 提供显式转码入口（画幅不符仍由现有 ffprobe 校验链拒绝导出）。渲染面板的阶段与真实进度见 #35 / ADR-0009，
本节的「三态」描述指任务终态，不排除进行中的阶段与百分比进度。

**怎么验证**

```bash
npm run editor        # http://127.0.0.1:8000/ → 素材面板浏览/探测 → 写回 → 渲染面板选预设/定输出 → 出片
node --test tests/asset-browse.test.mjs tests/asset-probe.test.mjs tests/asset-probe-tcx.test.mjs \
  tests/render-task.test.mjs tests/render-cancel.test.mjs tests/render-supervision.test.mjs \
  tests/service-reconcile.test.mjs tests/render-watchdog.test.mjs tests/editor-browser.test.mjs \
  tests/prepare-cli.test.mjs tests/prepare-task.test.mjs tests/prepare-slot-browser.test.mjs
npm test              # 全量回归（本文件其余条目在合并后统一复跑）
```

**实测结论（headless 自动断言，均通过）**

- [x] **授权根浏览 + 越权 403（含符号链接逃逸）**：`GET /api/asset/browse` 从授权根列目录，表项带 `type`
  与 `selectable` 标记；默认只授权仓库根，`--allow-root` 可重复声明并在启动时 realpath 解析。
  `..` 归一化、绝对路径、指向授权外的符号链接都返回 403、不泄漏外部内容，配置只读。
  覆盖：`tests/asset-browse.test.mjs`、`tests/editor-browser.test.mjs`。
- [x] **源视频与运动记录文件（TCX）写回**：探测返回源视频宽 / 高 / SAR / DAR / 旋转 / 时长、TCX
  距离 / 采样点 / Lap；`relativePath` 以项目配置所在目录为基准（授权根在仓库外时可含 `..`）；写回经现有
  `PUT /api/project` 落盘、通过 CLI Schema 校验，探测失败保留原配置。
  覆盖：`tests/asset-probe.test.mjs`、`tests/asset-probe-tcx.test.mjs`、`tests/editor-browser.test.mjs`。
- [x] **渲染任务状态区（阶段 + 真实进度 + 终态报告）**：`POST /api/render` 立即 202 → `running`，
  返回 `stage`（准备 / 渲染 / 收尾）与 `progress`（帧号、总帧数、服务端算的百分比）；渲染阶段百分比
  单调不减且封顶 99，成功落定后才到 100，准备与收尾不显示伪造百分比。进程结束后转 `success` /
  `failure`，带回退出码、报告与失败时的错误文本；CLI 以参数数组、`shell: false` 启动，
  stdout 按行消费 NDJSON 进度事件，两个输出流持续 drain。覆盖：`tests/render-progress.test.mjs`、
  `tests/render-task.test.mjs`、`tests/editor-browser.test.mjs`。
- [x] **刷新页面仍可查任务**：`GET /api/render` 从服务进程内存返回当前或最近任务；重复 GET 不清空报告。
  覆盖：`tests/render-task.test.mjs`（成功用例里重复 GET 比对报告）、`tests/editor-browser.test.mjs`（轮询
  持续查询任务状态）。
- [x] **取消渲染（幂等，确认退出与清理后才落终态）**：渲染面板运行中出现「取消渲染」
  （`POST /api/render/cancel`，无请求体）；服务按 `SIGTERM` 整组 → 等 ≤ 3 s → `SIGKILL` 整组 →
  确认整组消失 → 删本次临时成片 → 才把任务置 `canceled`，并保留 `canceledAt`、最后进度与 stderr 尾部；
  重复取消只返回当前快照，状态不倒退。清理失败或进程杀不掉进 `failure` 并写明原因与路径，不谎报取消完成；
  已有成片在取消前后逐字节不变。覆盖：`tests/render-cancel.test.mjs`。
- [x] **暂停与恢复渲染（幂等，确认后才改状态）**：渲染面板运行中出现「暂停渲染 / 恢复渲染」按钮
  （`POST /api/render/pause`、`/resume`，无请求体）。暂停对渲染进程组整组 `SIGSTOP`，
  **确认组内全部存活成员进入停止态**后才置 `paused = true` 并记 `pausedAt`；恢复发 `SIGCONT`、
  确认回到运行态后才清 `paused`、记 `resumedAt`，从原帧继续、不重做已完成工作。暂停期间帧号零前进、
  `status` 仍 `running`、`stage` 仍 `rendering`，不会被判失败；重复点击幂等（不重复发信号、
  `pausedAt` / `resumedAt` 不变），确认失败返回 500 且不改状态，绝不谎报。暂停状态只在服务端内存，
  重启即清空；暂停中取消先 `SIGCONT` 再 `SIGTERM`，取消仍能优雅清理临时产物。三次暂停恢复后的成片
  与不暂停对照规格一致、整文件同 SHA-256。覆盖：`tests/render-pause-control.test.mjs`、
  `tests/render-pause.test.mjs`、`tests/editor-pause-browser.test.mjs`。
- [x] **渲染进程组与启动对账**：CLI 以 `detached: true` 自建进程组（`pid === pgid`），
  服务在接受新任务前把 `runId / pgid / 启动时刻 / 命令行标识 / 目标与临时文件` 写进
  `out/.render-state/runs/<runId>.json`（202 之前已落盘）；服务被强杀后 CLI 看门狗整组自杀，
  下次启动对账按三重身份核对（组长 pid、启动时刻 ±3 s、命令行）收拾残留组并删临时文件，
  核对不过则 `cleanup-failed` 保留现场。覆盖：`tests/render-supervision.test.mjs`、
  `tests/render-watchdog.test.mjs`、`tests/service-reconcile.test.mjs`。
- [x] **服务重启清空任务**：任务只存在进程内存，重启后 `GET /api/render` 返回 `task: null`。
  覆盖：`tests/render-task.test.mjs`（`任务只在服务进程内存：服务重启后查不到旧任务`）。
- [x] **409 忙冲突**：已有 `running` 任务时新请求 409 并带回当前任务，不排队。
  覆盖：`tests/render-task.test.mjs`（`已有任务运行时新请求 409 并带回当前运行中任务`）。
- [x] **输出越界拒绝（`..` 但仍落在仓库内则接受）**：解析后落在仓库外的输出路径返回 403 且不占用单例任务；
  含 `..` 但最终仍在仓库内的写法接受并成功出片。覆盖：`tests/render-task.test.mjs`
  （`POST /api/render 输出落在仓库根外时 403，且不占用单例任务`、`输出路径含 .. 但最终落在仓库内时接受并成功出片`）。
- [x] **素材准入（10 bit → 8 bit 副本，ADR 0022）**：源视频色深 > 8 bit 时规格行给「准备 8 bit 副本」入口，
  确认弹窗的估时与 `cli/prepare.mjs --plan` 同一份计划（时长 + 磁盘占用）。`POST /api/prepare` 立即 202，
  并发第二次 409；`POST /api/prepare/cancel` 幂等取消，`out/derived/` 不留半成品；转码**不占**渲染 / 预览单例槽，
  转码期间仍可抽帧预览。成功后 `project.json` 写入 `sourceVideo.prepared`，源视频槽位不变，
  规格行显示「已准备 8 bit 副本」与生成时间；源视频换掉致记录过期时改报「需重新准备」。
  覆盖：`tests/prepare-task.test.mjs`、`tests/prepare-cli.test.mjs`、`tests/prepare-slot-browser.test.mjs`。
- [x] **抽帧预览只挡几何，规格提示进活动流**：几何不符（宽高 / SAR / DAR / 旋转）在预览与出片都拒绝；
  色深在预览降级为提示、在出片仍拒绝（错误附可照抄命令，`-i` 是源视频）；帧率只提示。
  10 bit 素材预览退出码 0 并产出 PNG + manifest，`warning` 事件进入活动流、刷新后仍可回放，不改帧号与百分比。
  覆盖：`tests/preview-spec-gate.test.mjs`、`tests/preview-10bit-cli.test.mjs`、`tests/preview-activity.test.mjs`、
  `tests/compositing-source.test.mjs`。

---

## 10. spec #19 能力补记（进度 / 组件 / 编码）

对应 ADR-0006 修订 2（范围解禁）、ADR-0010（编码基线与实验方法）、ADR-0011（统一运动快照）；
`--progress-file` 的文件快照通道见 ADR-0012，任务控制与真实进度见 ADR-0009。
本节只记录**已经落地并有自动断言**的行为；不改变 ADR 0003 的画幅约束，也不改变 CLI 中文报告 /
退出码语义与零新增依赖的约束。

**怎么验证**

```bash
# 进度协议：NDJSON 快照、0–99 钳制、done 判定、文件生命周期、进度事件流
node --test tests/progress-channel.test.mjs tests/progress-cli.test.mjs \
  tests/render-task-progress.test.mjs tests/ffmpeg-progress.test.mjs \
  tests/ffmpeg-progress-stream.test.mjs tests/output-check.test.mjs
# 组件：海拔剖面、卡上时间、路线配色、统一快照
node --test tests/elevation-profile.test.mjs tests/time.test.mjs tests/weather.test.mjs \
  tests/route-colors.test.mjs tests/hud.test.mjs
# 编码配置与基线实验矩阵
node --test tests/encode-baseline.test.mjs tests/ffmpeg-args.test.mjs
# 全量回归与基准图
npm test
npm run accept:golden
```

**实测结论（自动断言，均通过）**

- [x] **进度三态与 409 不变**：`POST /api/render` 仍是 202 / 409；`GET /api/render` 的 `status` 仍是
  `running` / `success` / `failure`。运行中额外返回可选的 `progress` 快照，旧客户端忽略即可；
  终态任务保留最后一份快照（成功任务为 `done` / 100）。覆盖：`tests/render-task.test.mjs`、
  `tests/render-task-progress.test.mjs`。
- [x] **CLI 可选 `--progress-file`**：每条 NDJSON 事件含 `hud` / `ffmpeg` / `overallPct` 三段完整快照，
  未启动阶段计数为 0；运行中 `overallPct` 钳制 0–99 且只前进不倒退；只有 FFmpeg 成功退出且成片通过
  文件存在、大小 > 0、ffprobe 可读、视频流存在、分辨率 / 帧率符合预设、时长偏差 ≤ 1000 ms 六项检查后
  才写 `done` / `100`（时长同时接受源视频 `format.duration` 与按帧数换算的输出时长任一在容差内）。
  失败退出不产生 `done`。覆盖：`tests/progress-channel.test.mjs`、`tests/progress-cli.test.mjs`、
  `tests/output-check.test.mjs`。
- [x] **进度文件生命周期**：显式传入的路径打开即截断、父目录递归创建、不可写在渲染启动前以退出码 2 失败、
  渲染后保留；服务临时文件每任务独占并在成功 / 失败 / 异常路径清理，不混入上一次任务的 NDJSON；
  服务关闭 / 进程收到 SIGINT / SIGTERM 时中止未完成任务并删除临时目录。
  覆盖：`tests/progress-cli.test.mjs`、`tests/render-task-progress.test.mjs`、`tests/render-task.test.mjs`。
- [x] **不传进度参数时行为不变**：stdout 中文报告、stderr 错误提示与退出码 0 / 2 / 3 / 4 逐字节 / 逐语义不变；
  FFmpeg 的 `-progress` 输出由忽略改为管道 drain，不改变滤镜链与画幅。覆盖：`tests/cli-contract.test.mjs`、
  `tests/progress-cli.test.mjs`、`tests/ffmpeg-progress-stream.test.mjs`。
- [x] **面板显示阶段 + 真实百分比**（合并后按 ADR-0009 口径）：状态区显示中文阶段名
  （准备 / 渲染 / 收尾）、渲染阶段的真实百分比与已用时间；准备与收尾不显示伪造百分比，
  只有成功落定后才 100%；分项百分比不进入 UI。三态文案仍由服务端 `task.status` 决定，
  另有暂停 / 恢复与取消入口。
  覆盖：`tests/editor-browser.test.mjs`、`tests/render-task.test.mjs`、`tests/editor-pause-browser.test.mjs`。
- [x] **距离进度条与数字同步**：动态层每帧按当前快照 `distanceM / totalDistanceM` 现算填充宽度，
  不再复用规划期比例；同一快照驱动距离数字、进度条、海拔标记、路线完成段与双时间（ADR 0011）。
  覆盖：`tests/hud.test.mjs`、`tests/elevation-profile.test.mjs`。
- [x] **海拔剖面**：`progress.subcomponents.elevationProfile` 默认关闭；按累计距离定位，过滤无效海拔 /
  距离，相同累计距离精确相等才用中位数合并（偶数取中间两数平均），再按距离升序、仅对绘制 y 做
  3 点移动平均（首尾保留原值），每个点保留原始累计距离；已完成段亮绿、未完成段低对比，
  与距离条 / 标记取同一份 `metrics.distanceM` 同步。开启后面板放不下时报错提示增大 `rowSpan`。
  覆盖：`tests/elevation-profile.test.mjs`、`tests/hud.test.mjs`。
- [x] **天气卡上的时间**（ADR 0017）：卡面第一行是日期 + 时钟（`HH:MM:SS`），第三行是 `ELAPSED` 与
  已用时间；日期与时钟按「活动起始 UTC + `tMs` → 工程时区」计算，跨午夜 / 时区 / 夏令时边界有纯函数断言，
  不使用渲染机器时间；三行都进动态层，逐帧现算。缺起始时刻只丢日期与时钟，缺 `tMs` 只丢已用时间，
  天气段照旧（逐行门控）。覆盖：`tests/time.test.mjs`、`tests/weather.test.mjs`。
- [x] **路线配色**：已完成段 `#2ECC71`、未完成段 `rgba(255,255,255,0.42)`、方向箭头 `#FF4D4F`，
  横竖屏共用同一组主题常量；只改绘制常量，不动地图投影与路线几何。覆盖：`tests/route-colors.test.mjs`。
  未完成段由 #28 初定的 0.28 回调至 0.42：合并复核时 `npm run accept:video` 在亮背景素材上
  判定「组件 route 没有留下任何墨迹」（实测最大色差 27，判据是 `max|ΔRGB| > 32`）；
  0.42 与 #28 之前的对比度一致，仍明显暗于完成段，回调后成片验收恢复通过。
- [x] **编码配置**：`output.crf`（0–51，默认 19）与 `output.preset`（FFmpeg 词表，默认 `medium`）
  从配置读取并进入 FFmpeg 参数；默认仍是 `libx264` / `yuv420p` / 19 / medium，不开放码率、
  不引入 `quality` 字段。覆盖：`tests/encode-baseline.test.mjs`、`tests/ffmpeg-args.test.mjs`、
  `tests/validate-only.test.mjs`。
- [x] **编码基线与实验方法**：13 组（H.264 20/22/23 × medium/slow、H.265 26/28/30 × medium/slow、
  外加 H.264 CRF19/medium 控制组）都以同一份 60 秒 FFV1 无损参考逐帧比较；统计口径为 FFmpeg
  `All` 汇总行的全视频平均；SSIM 下降 ≤ 0.01、PSNR 下降 ≤ 1.0 dB；无可比画质组合时按规则补测且
  单独标注；人工视觉抽查覆盖小字 / 细线 / 面板边缘 / 快速运动画面。报告见
  `docs/encoding-baseline-report.md`。**报告不构成默认配置变更**，采纳 H.265 仍需用户审查。
  覆盖：`tests/encode-baseline.test.mjs`。
- [x] **基准图策略**：修 bug 与新增组件阶段基准图零像素变化；仅在轨迹改色（#28）一次性重生成
  `tests/golden/*.png` 并审查 diff。合并复核时未完成段回调 0.42 同属轨迹改色，基准图随之
  第二次重生成（diff 仅路线描边像素，2812 px，其余组件零变化）。当前基线见第 7 节，
  阈值与反例用例保持不变。

**约束核对**：仍是 Node CLI + Canvas HUD + FFmpeg 一条链路；没有新增服务、框架或依赖；
分辨率 / 帧率 / 画幅不变，不引入 scale / crop / pad；CLI 中文 stdout 与退出码语义不变。

---

## 首版收口时修掉的四处遗留

| 问题 | 处理 | 验证 |
| --- | --- | --- |
| 天气短语用系统 CJK 字体，违反「字体随项目打包」 | 短语改英文（CLEAR / DRIZZLE / RAIN …），未知码显示 `WX <code>`，删除第二套字体分支 | `tests/fonts.test.mjs` 扫描 shared/ 源码；`tests/weather.test.mjs` 断言不出现汉字、字体串一律以 `Inter` 结尾 |
| `--dry-run` 把未标注的 SAR / DAR 印成 `0:1` | 改为 `未标注（按 1:1 处理）` / `未标注（按画面宽高处理）`，行为不变 | `--dry-run 把未标注的 SAR / DAR 写成「未标注（按…处理）」，不印 0:1` |
| 缺进程级 FFmpeg 失败断言 | 补 `--out` 指向不存在目录的用例 | `--out 指向不存在的目录时退出码 3，stderr 带 FFmpeg 片段` |
| `sourceVideo.probed.durationSec` 没有消费点 | 与 ffprobe 实测差 >1 s 时在导出前校验里给一条不阻断的提示，并给出重探测命令 | `probed.durationSec 与实测差 ≤1 s 不提示，>1 s 报一条不阻断的过期提示` + 进程级用例 |
