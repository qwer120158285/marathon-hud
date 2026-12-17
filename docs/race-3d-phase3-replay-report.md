# Phase 3 个人回放与合成实施报告

## 1. 目标与边界

本轮完成实施计划 Phase 3 工作项 1–7 的主链路，并补齐 Phase 2 遗留的路线三层表现（工作项 1–3）：把仓库已有 TCX 活动映射到 3D 播放时间轴，生成完整路线/已完成路线/当前标记三层几何，并把 3D RGBA 与既有 Canvas HUD RGBA 按固定层级合成，经 FFmpeg 出片。关联 ADR-0025/0026/0027、ADR-0008/0009。

**本轮不做**：Web 镜头编辑器与模板（Phase 4）、Scene Package 缓存/批量生成（Phase 5）、硬件 GPU 复测与完整马拉松时长样片（环境限制，见 §6）。这些在既有报告与本报告中都标为后续，不计为通过。

## 2. TDD 接缝与交付

| 接缝 | 公共接口 | 用例 | 独立真值 |
|---|---|---|---|
| 1 路线模型 + 距离索引 | `modules/race-3d/route/model.mjs` | 6 | 手算折线 (0,0)→(100,0)→(100,100) 段长 100/100；里程 50/150 的中点；越界钳制；断笔段无位置 |
| 2 GPS 清洗 + 回放映射 | `modules/race-3d/route/replay.mjs` | 6 | 缺失/漂移/重复/不均匀采样的手算计数；帧→时间→里程比例→路线位置的代数和 |
| 3 路线三层 | `modules/race-3d/route/layers.mjs` | 7 | 完整/已完成顶点序列；断笔段止于缺口前且越过缺口不重连；冻结与确定性 |
| 4a 双流合成 + 合成计划 | `modules/race-3d/compose/composite.mjs` | 3 | 手算 50% 红叠深灰 = (105,10,15)；透明帧零改动；规格不一致拒绝；帧时钟不受对齐偏移污染 |
| 4b 受管合成编排 | `modules/race-3d/compose/orchestrator.mjs` | 3 | 双流同帧号、进度时序、取消清两端/保护旧成片、尺寸闸门 |
| 场景集成 | `tests/race-3d-replay-scene.test.mjs` | 1 | 浏览器三层元数据=3、指定帧重复逐字节一致、跨帧画面不同、零外部请求 |

合计 26 个新增用例，全部先红后绿。端到端另由 `cli/race-3d-replay.mjs` 以 fake 与 Chromium 两种适配器实跑成片，ffprobe 独立核对帧数/尺寸/像素格式。

## 3. 数据与契约

- **坐标契约**：路线点只存局部 ENU (e/n/u)，海拔参与插值但不计入里程（水平距离），避免爬升把里程与时间轴拉偏。领域对象冻结、不引用 Three.js。
- **统一表示，保留语义**：官方路线与 TCX GPS 都规范化为 `RaceRoute`；官方侧里程、TCX 侧时间各自作为点的附带字段保留，不互相覆盖。索引里程由几何累计得出，与设备里程分开记录。
- **距离索引**：`createRaceRoute` 预计算累计里程，`positionAtMileage` 二分找段 + O(1) 插值；逐帧寻址不重建路线。
- **GPS 清洗**：重复时间戳只留首条；缺纬度/经度或速度超过 `DEFAULT_MAX_SPEED_MPS=12` 的点不参与路线，缺口后的首点标 `gapBefore`。断笔段不插值、不连线、不产生当前位置——不编造未观测轨迹。真实样本 `activity_671633987.tcx` 的清洗结果：3271 点保留、0 缺失、0 漂移、17 处重复时间戳去重（TCX 解析层）。
- **回放包**：`data/replay-packages/guangzhou-start/replay.json`（765 帧 / 25.5 s）。TCX 提供时间/里程/配速/心率语义，场景路线提供米制位置几何，两者以里程比例对齐；不把 WGS84 GPS 直接铺到自建示意场景（坐标相距数百公里）。回放包 `source.tcxPath` 以仓库根为基准；构建器与工程共用 `tcx.path`/`output.fps`/`alignmentOffsetMs`，CLI 出片前逐项核对这三者一致，否则拒绝。实测 frame300 的 HUD 与回放包里程都是 15.59 m（差 0），满足指定帧一致性验收。
- **三层状态**：`buildRouteLayers(route, meters)` 每次独立返回 `{ full, completed, marker, gap }` 冻结对象；浏览器用固定顶点几何 + `setDrawRange` 逐帧更新已完成段，不重建几何。

## 4. 双流合成与任务控制

- **层级顺序**：scene（3D RGBA，底层）→ hud（Canvas 核心 RGBA，上层），固定不可换；`createCompositionPlan` 在渲染前锁定宽高/帧率/像素格式/对齐偏移，任一流规格不符即拒绝。
- **单一帧时钟**：帧号是唯一事实（ADR-0026 决策 4）；3D 帧与 HUD 帧用同一 frameIndex 取，HUD 时间由既有共享核心 `motionAt`/`fadeAlphaAt` 推导，3D 镜头由 ADR-0027 求值器推导，两条链不在本层重新实现时间规则。
- **合成方式**：在 Node 侧把 HUD 直通 RGBA 按 alpha 叠加到 3D RGBA，形成单路 rawvideo 交给 FFmpeg。这样保留一条 stdin、既有背压与进程监管语义不变，也不改动 HUD-only 默认路径（ADR-0026 不选逐帧 PNG、FFmpeg 仍是唯一编码入口）。
- **进度/取消/原子输出**：`--progress` 复用 `cli/progress.mjs` 的 stage/progress/report 事件；`AbortSignal` 在每帧前检查，取消立即停两端并清本次临时成片；成片经 ffprobe 校验后才原子替换，旧成片在失败/取消时一个字节不动。
- **HUD-only 不变**：新入口是独立 CLI `cli/race-3d-replay.mjs`；`cli/render.mjs` 未改动，纯 HUD 链路不加载任何 3D 模块。

## 5. 验证结果

- 26 个纯逻辑/集成用例全绿；`race3d:replay:build` 二次构建 SHA-256 一致（`ef830586…`）。
- fake 适配器端到端：6 帧 / 96×54 / yuv420p，ffprobe 实测 6 帧；NDJSON 阶段与逐帧进度顺序正确。
- Chromium 端到端：320×180 / 6 帧真 WebGL + HUD 合成出片（命令见 §7）。
- **个人回放样片**：`out/race3d/replay-30s.mp4`（25.5 s / 765 帧 / 640×360 / 30 fps / yuv420p，ffprobe 独立核对帧数与时长，436 KB）。端到端耗时 36.7 s（SwiftShader 软件 WebGL），无逐帧 PNG 中间文件；命令见 §7。
- 场景基准（1280×720、12 帧、SwiftShader 软件 WebGL）：平均 183.0 ms、P50 171.6 ms、P95 279.3 ms；Golden Frame 首帧 SHA-256 `5eea3d2b…`，重复渲染逐字节一致，12 帧互不相同；场景 28 分块（可见 19）、35 对象 / 2520 三角形。
- 截图：`docs/images/phase3-replay-scene.png`（黄色已完成段 + 红色当前标记 + 暗色完整路线）。
- 全量回归：783 用例中 773 通过、10 失败；10 个失败全在既有测试（浏览器焦点等待 1 个、`SAFE_DELETE_BULK_CONFIRM_REQUIRED` 单轮 50 次删除阈值导致的临时产物清理失败 9 个，日志命中 76 处），本轮新增用例全部通过。失败与 Phase 3 代码无关，换未触阈值的会话重跑即可确认。

## 6. 已知边界与后续

1. **示意场景与真实 GPS 不同源**：场景包为广州起点自建示意几何，TCX 为仓库样本（惠州市政路线），位置只按里程比例映射到示意路线；官方赛事路线坐标固化后，替换 `camera.json` 的 route 即可复用本管线，无需改代码。
2. **性能为软件渲染口径**：本机 SwiftShader，无硬件 GPU；1080p/完整时长帧耗时与显存需在目标部署机复测。Phase 0 已确认这不是 readback 路径问题。
3. **HUD-only 成片验收**：`accept:video` 仍受本机缺素材（`assets/run-*.mp4` 未入库）限制，未在本轮复测；本轮仅保证 `cli/render.mjs` 代码路径零改动。个人回放样片已用仓库 TCX 完成（§5）。
4. **编辑器接线**：Phase 4 的 Web 编辑器尚未接入回放包选择；CLI 参数已就绪。
5. **平台命名管道/额外 FD**：本轮沿用单路 stdin 叠加方案，未实现 FFmpeg 多路原始输入；在「层级固定 + 帧规格锁定」的前提下无需引入第二套进程管理。
6. **暂停 / 启动对账（ADR-0008/0009 完整语义）**：本轮有 NDJSON 进度、SIGINT/SIGTERM 取消与原子输出，但未提供 Web 暂停入口、`--supervised` 父进程看门狗与 `out/.render-state/runs/` 落盘对账——这与 Phase 0 报告 §7 的既有边界一致，等 Phase 4 Web 编辑器接入任务控制面时在同一 seam 补齐，不重复实现第二套状态机。

## 7. 复现步骤

```bash
npm run race3d:replay:build                 # 生成回放包（与 project.json 共用 TCX）
node --test tests/race-3d-route-*.test.mjs tests/race-3d-replay*.test.mjs tests/race-3d-composit*.test.mjs
node cli/race-3d-replay.mjs --project project.json \
  --replay data/replay-packages/guangzhou-start/replay.json \
  --scene data/scene-packages/guangzhou-start \
  --camera data/camera-timelines/guangzhou-start/camera.json \
  --frames 6 --width 320 --height 180 --out /tmp/replay.mp4 --progress
# 25.5 s 个人回放样片
node cli/race-3d-replay.mjs --project project.json \
  --replay data/replay-packages/guangzhou-start/replay.json \
  --scene data/scene-packages/guangzhou-start \
  --camera data/camera-timelines/guangzhou-start/camera.json \
  --frames 765 --width 640 --height 360 --out out/race3d/replay-30s.mp4
npm run race3d:replay:benchmark -- --frames 12 --screenshot docs/images/phase3-replay-scene.png
```
