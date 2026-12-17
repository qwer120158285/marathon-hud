# Phase 2 镜头编排实施报告（TDD 接缝 1–3）

## 1. 目标与边界

本轮实现 ADR-0027 决策 1/2/3/4/6 的核心：镜头编排是项目级、引擎无关的数据；编辑器预览与正式渲染共用同一个绝对时间求值器。对应实施计划 Phase 2 工作项 4（Schema + 求值器）、5（六种基础镜头）、6（自动编排初稿）与 7 的指定帧确定性部分。

本轮**不做**：路线三层表现（工作项 1–3）、个人回放/TCX 映射与 FFmpeg 合成（Phase 3）、Web 编辑器（Phase 4）。官方路线坐标仍未固化，样例沿用 Phase 1 自建示意几何。镜头包是可编辑初稿，不是人工精修成片。

## 2. TDD 接缝与交付

| 接缝 | 公共接口 | 用例 | 独立真值 |
|---|---|---|---|
| 1 模型 + schema | `modules/race-3d/camera/model.mjs` | 5 | ADR-0027 模型边界列举的类型、冻结对象、非法枚举/非有限数值 |
| 2 绝对时间求值器 | `modules/race-3d/camera/evaluator.mjs` | 5 | 手算 `easeInOutCubic(0.25)=0.0625`、`easeOutCubic(0.5)=0.875`、插值中点、锚点偏移代数和、转场 50/50 混合 |
| 3 自动编排器 | `modules/race-3d/camera/orchestrator.mjs` | 4 | 六种镜头类型、显式时间预算、里程节点顺序、确定性 |
| 4 浏览器集成 | `createChromiumRenderer(..., { timelinePath })` | 2 | 浏览器 `cameraPose(frameIndex)` 与 Node `evaluateTimeline` 指定帧完全一致；同帧重复字节一致；零外部请求 |

合计新增 18 个用例：模型 6、求值器 5、编排器 5、浏览器集成 2。测试均在写实现前先红后绿。两轮 code-review 另补了两处闸门回归：schema 校验器原先 `keyframes.length < 0` 恒假、且不查重叠 Shot（已在模型用例覆盖）；编排器的 `milestones`/`fps` 原为死参数，现用于派生巡航段与整帧对齐（已在编排器用例覆盖）。

## 3. 领域模型

- **CameraTimeline**：`schemaVersion='1.0'`，冻结且按 `startMs` 排序的 Shot 数组，Shot 之间不得重叠。
- **CameraShot**：`id/kind/label/startMs/durationMs/keyframes/easing/transition/constraints`。`kind` 覆盖城市全景、起点俯冲、路线巡航、地标环绕、低空掠过、终点拉升。
- **CameraPose（关键帧）**：绝对时间 `atMs` + position/target 锚点 + `fovDegrees` + `rollDegrees`。关键帧必须覆盖 Shot 起止时间且严格递增。
- **锚点**：只有三类——局部 ENU 点、地标 id（`offset`）、路线里程（`offset`）。领域对象不含经纬度、TCX 字段或 Three.js 类型；`JSON.stringify(timeline)` 不含 `Object3D/Vector3/Camera/uuid`。
- **转场**：`cut`（边界硬切）与 `dissolve`（在 `durationMs` 内与上一镜头末位姿线性混合）。

## 4. 求值器契约

`evaluateTimeline(timeline, timeMs, context)` 是纯函数：不读墙钟、不持有状态、返回冻结对象（每次调用返回独立对象，避免调用方互相污染）。时间落在时间轴外时钳制到首尾位姿。缓动只实现三种（`linear/easeInOutCubic/easeOutCubic`），由独立真值覆盖。

浏览器端通过 `createAnchorContext(bundle)` 由镜头包构造地标表与里程采样解析器，调用**同一个** `evaluateTimeline`，从设计上消除「编辑器一套动画、渲染另一套」的漂移（ADR-0027 不选方案第 4 条）。

## 5. 样例与性能基线

- 镜头包：`data/camera-timelines/guangzhou-start/camera.json`，构建器 `scripts/race-3d-camera-build.mjs`，二次构建 SHA-256 完全一致。
- 7 个镜头：全景 4 s / 俯冲 2.5 s / 两段巡航各 5 s / 环绕 3 s / 掠过 3.5 s / 拉升 2.5 s，合计 25.5 s、765 帧（30 fps）。
- 场景复用 Phase 1 广州起点包：5 道路 / 21 建筑 / 4 地标 / 4 路线控制点 / 21×21 地形网格。

| 分辨率 | 帧数 | 平均帧耗时 | P50 | P95 | Golden Frame | 重复帧差异 |
|---|---|---|---|---|---|---|
| 1280×720 | 30 | 177.0 ms | 170.9 ms | 196.5 ms | `e4b4e827…cd3`（首帧 SHA-256） | 0；30 帧互不相同 |

截图：`docs/images/phase2-camera-scene.png`。耗时为 SwiftShader 软件 WebGL，不代表硬件 GPU。

## 6. 验证与已知边界

- 18 个新增用例全绿；既有 Phase 1 用例默认无镜头包，仍走验证镜头，行为不变。
- 最终全量 757 用例：748 通过、9 失败，全部命中沙箱 `SAFE_DELETE_BULK_CONFIRM_REQUIRED` 单轮 50 次删除阈值（日志 76 处）导致的既有测试临时产物清理失败，与本轮镜头代码无关；换未触阈值的会话重跑即可确认。
- 镜头 schema 非法时浏览器端拒绝加载并报错，不静默回退到验证镜头。
- **冲突标注**：Phase 1 的验证镜头在无镜头包时仍存在，与 ADR-0027 决策 1/2 存在边界冲突；有镜头包时已由时间轴求值器完全替换。保留回退只为不破坏既有场景包加载测试，非产品行为。
- 连续 30 秒镜头目前由确定性帧地址与 30 帧采样验证完整管线；未出完整 765 帧样片，留给 Phase 3 合成。
- 转场是位姿线性混合，不做遮挡/光线一致性；镜头切换「无明显跳变」需人工精修时校验，自动初稿只保证位姿连续。
