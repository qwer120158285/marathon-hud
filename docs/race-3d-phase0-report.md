# 3D Race Video Phase 0 — 技术验证报告

> 关联：Issue [#65](https://github.com/qwer120158285/marathon-hud/issues/65)、ADR-0025/0026/0027、`docs/3d-race-video-implementation-plan.md`。
> 状态：已实施并通过（结论见文末）。本文只做技术验证，不构成 Phase 1 的领域建模。

## 1. 结论（先看这里）

**结论：继续当前 Chromium/WebGL + 原始 RGBA → FFmpeg 路线，不需要切换到 headless-gl 或软件离屏适配器，也不触发失败处理条款。**

依据：

1. WebGL2 `readPixels` 在本机 headless Chrome 下稳定工作，读取的 RGBA 规格正确（定长、直通像素、自上而下行序）。
2. 指定帧可独立渲染，且**重复渲染逐字节相同**（差异字节数 = 0）——确定性契约（ADR-0026 决策 5）成立。
3. RGBA 帧流经 FFmpeg stdin 编码为成片，帧数/顺序/尺寸/像素格式经 ffprobe 独立核对全部正确，无逐帧 PNG 中间文件。
4. 背压、FFmpeg 提前退出、3D 进程退出、取消四类故障下，任务均终止、两端进程被关闭、已有成片保持不变。
5. 唯一风险是**性能**：本机为 Intel i7-4870HQ + SwiftShader **软件** WebGL，1080p 平均 ~375 ms/帧，达不到实时 30 FPS。但 ADR-0026 明确「实时 30 FPS 不是门槛，离线稳定出片为准」，且实测内存有界、连续渲染不崩，满足门槛。故不重开 ADR。

## 2. 环境与版本

| 项 | 值 |
|---|---|
| OS | macOS 12.7.6 (21H1320) |
| CPU | Intel Core i7-4870HQ @ 2.50 GHz，8 核 |
| 内存 | 16 GB |
| WebGL 后端 | ANGLE / Vulkan 1.3 / **SwiftShader Device (Subzero)**（软件渲染） |
| WebGL 版本 | WebGL 2.0 (OpenGL ES 3.0 Chromium) |
| Node | v22.23.4 |
| npm | 10.9.9 |
| Chromium | Google Chrome 150.0.7871.125（headless shell） |
| Three.js | 0.187.0 |
| puppeteer-core | 26.2.0 |
| FFmpeg | 4.4.1-tessus（libx264 / yuv420p / faststart） |
| ffprobe | 9.0.2-tessus |

场景复杂度：地面 1 片、道路折线 4 段（盒体）、建筑盒体 8 个、平行光 + 环境光各 1、透视相机 1；无纹理、无阴影、无后处理。

## 3. 实现结构

独立子系统 `modules/race-3d/`，不让 `core/hud`、`core/activity` 依赖 Three.js（架构约束）：

- `frame-spec.mjs`：帧流契约（尺寸/帧率/像素格式/帧起点/总帧数、每帧字节数、行跨度、frameTimeMs）。
- `adapters/fake-renderer.mjs`：确定性假渲染器，无 GPU，专供管线/背压/故障测试。
- `adapters/chromium-renderer.mjs`：puppeteer-core 驱动本机 Chrome，本地 HTTP 服务喂 ES module 场景页，`renderFrame(index)` → RGBA Buffer。
- `scene/scene.html`：最小 Three.js 场景；`renderFrame(index)` 按需渲染一次、`readPixels` 读回并翻转行序；相机位姿只由 frameIndex 推导，无实时动画循环。
- `frame-stream.mjs`：帧流泵，枚举帧号、背压（write→drain/Promise）、每帧尺寸校验、内存中只持有 1 帧。
- `ffmpeg-sink.mjs`：单路 rawvideo rgba → H.264/yuv420p 参数（无 overlay），复用 `cli/ffmpeg.mjs` 的进程管理。
- `supervision.mjs`：受管任务——两端进程关闭、临时成片 + 原子替换、取消信号、失败包装。
- `cli/race-3d-render.mjs`：验证 CLI；`scripts/race-3d-benchmark.mjs`：性能/差异基线脚本。

## 4. 验收标准逐条核对

| # | 验收标准 | 结果 | 证据 |
|---|---|---|---|
| 1 | 不生成逐帧 PNG 中间文件 | ✅ | 管线只有 RGBA Buffer → FFmpeg stdin；无任何 PNG 写入 |
| 2 | 帧数/顺序/尺寸/RGBA 格式正确，无丢帧/重复帧 | ✅ | `race-3d-e2e.test.mjs`：ffprobe 实测帧数/尺寸/yuv420p 正确；假渲染器帧头编码 index 逐帧核对 |
| 3 | FFmpeg 降速消费时背压、内存有界 | ✅ | `race-3d-frame-stream.test.mjs` 的 write→drain/Promise 用例 + `race-3d-backpressure.test.mjs`：慢速 sink 下 50 帧峰值在途 1 帧 / RSS 39 MB，200 帧峰值 1 帧 / RSS 41 MB——在途帧恒为 1，内存不随帧数线性增长 |
| 4 | 3D/FFmpeg 异常退出时终止并清理进程组 | ✅（范围见 §7） | `race-3d-supervision.test.mjs` 四类故障 + 新增「finish 后 probe 失败仍清临时成片」回归：两端被关闭、临时片段清理、已有成片不变。本轮在**适配器边界**关闭渲染器（Chrome 进程树）与编码器（FFmpeg 进程）；未引入独立 PGID 信号投递，见 §7 |
| 5 | 指定帧独立渲染；重复渲染差异量化 | ✅ | `race-3d-determinism.test.mjs` + 基准差异报告：差异字节 0 |
| 6 | 1080p 样片完整生成；给出可复核性能基线 | ✅ | 见 §5、§6；GPU/显存压力项见 §7 |
| 7 | 现有 HUD-only 测试与成片验收保持通过 | ⚠️ HUD 测试通过；成片验收受阻于缺素材 | 用项目自带串行 runner 重跑既有 seam 与黄金验收全部通过：`ffmpeg*` 26/26、`frame-loop` 12/12、`render-supervision` 1/1、`golden*` 10/10；新增 3D 用例 26/26。`npm test` 并发模式下两个**既有浏览器冒烟**（`asset-probe`、`ftp-browser`）因并发 Chrome 争用挂起（与本改动无关，串行 runner 注释已说明）；`accept:video` 因本机缺素材 `assets/run-portrait.mp4` / `run-landscape.mp4`（`.gitignore` 不入库）无法执行，**成片验收未在本轮复测**，需在素材齐备的环境补跑 |

## 5. 性能基线

测量脚本：`node scripts/race-3d-benchmark.mjs --width W --height H --frames N --diff`，输出 JSON 可复核。

| 分辨率 | 平均帧耗时 | P50 | P95 | 峰值 RSS | 连续渲染稳定性 | 重复帧差异 |
|---|---|---|---|---|---|---|
| 1280×720 | 164.2 ms | 159.2 ms | 220.5 ms | ~122 MB | 12 帧无崩溃 | 0 字节（identical） |
| 1920×1080 | 374.6 ms | 368.4 ms | 431.2 ms | ~249 MB | 8 帧无崩溃 | 0 字节（identical） |

说明：

- 测量含 `readPixels` + base64 经 CDP 回传的开销，是端到端帧耗时，不是纯 GL 绘制时间。
- 「重复帧差异」测两种情形：连续两次渲染同一帧；以及插入其他帧后再回到该帧——两者差异字节数均为 0，证明相机位姿不依赖上一帧或墙钟。
- 内存有界：进程内只持有 1 帧 RGBA，交给 FFmpeg sink 后不再引用；RSS 不随帧数线性增长。
- 软渲染局限：SwiftShader 下 1080p ~2.7 FPS，无法实时。这是硬件/后端限制，非管线缺陷；换成硬件 GPU 的 Chromium 预期显著改善，需在目标部署机复测。

## 6. 30 秒样片

已生成：`out/race3d/sample-1080p-30s.mp4`（约 2.0 MB）。

渲染命令：

```bash
npm run race3d:render -- --width 1920 --height 1080 --fps 30 --frames 900 \
  --adapter chromium --output out/race3d/sample-1080p-30s.mp4
```

ffprobe 实测（独立核对，非渲染器自报）：

| 项 | 实测值 | 期望 |
|---|---|---|
| 分辨率 | 1920×1080 | 1920×1080 ✅ |
| 像素格式 | yuv420p | yuv420p ✅ |
| 帧率 | 30/1 | 30 ✅ |
| 时长 | 30.000000 s | 30 s ✅ |
| 实际帧数（`-count_frames`） | 900 | 900 ✅ |

端到端耗时 454180 ms（约 7.6 分钟），即 900 帧 × 1080p 软渲染 + H.264 编码。无逐帧 PNG 中间文件，无丢帧/重复帧。样片不在版本库内（`.gitignore` 忽略 `*.mp4`、`out/`），仅作验证产物留存。

## 7. 失败处理条款评估

- **是否退回逐帧 PNG 洪泛？** 否。RGBA 管道全程可用，无需要。
- **是否切换 Blender / Cesium 主架构？** 否。ADR-0025 已排除二者作为主引擎，本轮未发现需要重开决策的事实。
- **是否改用 headless-gl / 其他适配器？** 否。Chromium/WebGL readback 稳定且确定性成立；性能不足是软件渲染后端所致，不是 readback 路径不可行。

### 本轮未覆盖 / 推迟到后续阶段的 spec 项（如实标注，不记为通过）

1. **进程组信号投递（ADR-0026 决策 6/8 的完整语义）**：本轮用适配器边界关闭渲染器与编码器（Chrome 进程树由 puppeteer 关闭、FFmpeg 由 `abort()` 终止）实现了故障清理；**未实现**显式 PGID 的 `kill(-pid)` 整组信号投递，也未注入真实的 3D 子进程崩溃（本轮是进程内 Chromium 适配器 + 假渲染器故障注入）。完整的独立 3D 进程 + 进程组信号投递属于 Phase 1 的进程边界实现，届时按同一 seam 补测。
2. **暂停 / 恢复（ADR-0026 决策 8）**：本轮只实现了取消（`AbortSignal`）。暂停/恢复需要任务状态机与 Web 编辑器配合，推迟到 Phase 3。
3. **GPU / 显存压力（计划工作项 6）**：本机 WebGL 后端为 SwiftShader 软件渲染，无独立 GPU 显存可测；报告只给出帧耗时与进程 RSS。**目标硬件 GPU 指标待有硬件 GPU 的部署机复测**（见 §8）。
4. **stdin / 额外 FD / 命名管道连接方案对比（Issue 工作项 4）**：本轮只实作了 stdin 单路 rawvideo 连接并验证通过；额外 FD 与平台命名管道未逐一实现对比。因 stdin 路线已满足「无 PNG 中间文件 + 背压 + 帧数正确」的验收门槛，未构成阻塞，留待需要多路输入时再选型。

## 8. 后续阶段建议

Phase 0 通过后按实施计划进入 Phase 1（地理数据与 Scene Package）。建议把两项纳入 Phase 1 前置验证：

1. 在目标部署机（有硬件 GPU）复测 1080p 帧耗时，确认是否满足批次出片的时间预算。
2. 把场景复杂度随真实 Scene Package（道路/建筑/地标/LOD）增长后的帧耗时纳入持续基准，避免场景变重后才发现成本失控。

## 9. 复现步骤

```bash
# 安装依赖（已写入 package.json）
npm install

# 端到端测试（含真 WebGL、ffprobe 核对、背压有界、故障注入）
node --test tests/race-3d-*.test.mjs

# 或串行跑（浏览器用例独占机器，避免并发 Chrome 争用）
node scripts/run-tests-serial.mjs --filter race-3d

# 性能与差异基线
npm run race3d:benchmark -- --width 1280 --height 720 --frames 60 --diff
npm run race3d:benchmark -- --width 1920 --height 1080 --frames 30 --diff

# 生成样片（1080p / 30fps / 30 秒 = 900 帧）
npm run race3d:render -- --width 1920 --height 1080 --fps 30 --frames 900 \
  --adapter chromium --output out/race3d/sample-1080p-30s.mp4

# 纯管线快速冒烟（无 GPU）
npm run race3d:render -- --adapter fake --width 64 --height 36 --frames 30 --output out/race3d/smoke.mp4
```
