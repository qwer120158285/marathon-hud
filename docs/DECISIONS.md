# 架构决策记录

本文件是 Q1–Q19 设计拷问的共识落点，也是本项目 ADR 的索引。决策细节以各 ADR 为准，本表只作总览与追溯。

- **状态：共识达成，首版范围冻结**
- 日期：2026-11-16
- 结论：设计树前沿为空，Q1–Q19 全部有明确结论，可以开始实现。

## ADR 索引

| 编号 | 标题 | 状态 | 覆盖问题 |
| --- | --- | --- | --- |
| 0001 | 共享绘制模块 + 双端薄适配层 | Accepted（2026-11-17 修订 1：文字区域比对口径） | Q10；Q18 补齐验收标准 |
| 0002 | 格位网格与布局存储 | Accepted | Q3、Q11、Q15、Q16 |
| 0003 | 导出前校验与工具边界 | Accepted | Q9、Q12 |
| 0004 | HUD 组件清单基线 | Accepted | Q6（部分）、Q14 |
| 0005 | 单一项目配置 project.json | Accepted | Q17 |
| 0006 | 首版范围冻结 | Accepted（2026-11-18 修订 1：编辑器轻量工作流；2026-11-19 修订 2：可选渲染进度协议） | Q19 |
| 0007 | 编码基线与实验方法 | Accepted | spec #19 C1（编码实验与默认值审查） |
| 0008 | 统一运动快照与唯一播放位置 | Accepted | spec #19 A2–A3（同步契约、时间组件与海拔剖面） |

术语定义见仓库根 `GLOSSARY.md`；首版冻结规格见 `docs/SPEC-v1.md`；配置 Schema 见 `docs/schema/project.schema.json`。

## Q1–Q19 决策总览

| Q | 主题 | 结论 | 落点 |
| --- | --- | --- | --- |
| Q1 | 基线选择 | 以既有 `marathon-hud-demo` 为起点，拆成 TCX 解析器 / 布局渲染器 / 管道驱动三层；合并工作区原型的 4 类组件绘制，消除两套实现 | SPEC-v1 目录结构 |
| Q2 | 时间轴与时区 | 视频帧为主时钟；`alignmentOffsetMs` 对齐；相邻采样点线性插值、暂停保持上一有效值；`timezone` 显式配置，采样点内部用 UTC 相对时间插值，仅墙钟显示层做时区转换 | SPEC-v1 时间轴 |
| Q3 | 画布与坐标 | 画布预设 = 成片分辨率；布局用与预设无关的坐标 + 锚点。经 Q11/Q16 收敛为整数格位 + 四角锚点自动推导，不做自由拖拽与智能参考线 | ADR 0002 |
| Q4 | 管道拓扑 | 只输出透明 RGBA HUD 帧，FFmpeg `overlay` 合成；源视频与编码全部交给 FFmpeg | 既有 demo `render.js` |
| Q5 | 背压 | 零丢帧 pull：`write()` 返回 false 即等 `drain`；FFmpeg 提前退出时用 `Promise.race` 同时监听 `close`/`error`，避免渲染循环挂死 | 既有 demo `render.js` |
| Q6 | TCX 映射与缺值 | 规范化采样点；18 个重复时间戳去重、7 s 间隔照常插值；配速由 `ns3:Speed` 换算并做 10 s 滑动平滑；步频 ×2 记 SPM；进度终点 18.278 km；前 36 点无 GPS 断笔；GCT 无来源整行隐藏 | ADR 0004 / SPEC-v1 数据层 |
| Q7 | 天气数据来源 | 编辑期按「活动开始时刻 + 首个有效 GPS 坐标」取一次，冻结为天气快照（含来源 URL、取数时刻、网格坐标、WMO code）；渲染期零网络；手工覆盖优先；单快照而非逐小时序列 | ADR 0005 / SPEC-v1 |
| Q8 | 静态层 | 仍走单条 RGBA 管道；静态组件预绘到离屏位图，每帧只合成一次，不重排文字、不描路径 | ADR 0001 |
| Q9 | 画幅适配 | 使用者自行匹配源视频画幅（竖屏视频用竖屏素材）；工具只保证安全边距，绝不 scale / crop / pad | ADR 0003 |
| Q10 | 渲染后端统一 | 共享绘制模块 + 双端薄适配层；不共享运行环境、字体显式注册、Golden Image 用容差而非逐像素；最终原则「浏览器原型就是最终渲染器的可视化预览」 | ADR 0001 |
| Q11 | 网格与布局存储 | 40 px @ 短边 1080、按短边缩放、全画布 27×48 / 48×27、原点左上、安全边距独立；存锚点 + 整数格位 + `zIndex`/`visible` + `gridVersion` + 预设标识；跨格允许、整数格 Resize、无像素微调、重叠允许但区分视觉重叠与允许的层叠、网格线默认显示可关、不自动避让 | ADR 0002 |
| Q12 | 导出校验与工具边界 | 安全边距 64/160/240（抖音）、64/80/120（B 站），按短边缩放；硬约束在布局引擎层且校验完整矩形；分别比较 width/height/SAR/DAR 与旋转元数据；不匹配拒绝导出；工具不做 scale / crop / pad | ADR 0003 |
| Q13 | 历史天气 API | Open-Meteo Historical Archive（免 key、CORS `*`、CC BY 4.0）；接受 ERA5 0.25° 网格再分析值；来源 URL 与网格坐标写入快照 | ADR 0005 / SPEC-v1 |
| Q14 | 组件清单基线 | 四类组件；PACE / HR / CAD 默认开、GCT 不画不留空；功率 / 海拔 / Lap 刻度为可选子组件、默认关；`shouldRender = configEnabled && dataAvailable`。spec #19 扩展：新增默认关闭的 `time` 组件与 `progress.subcomponents.elevationProfile`，四类产品分类不变 | ADR 0004；扩展见 ADR 0008 |
| Q15 | 跨预设策略与联合校验 | 定案 **A**：`colSpan`/`rowSpan` 不变、格边长按短边缩放、位置按 `anchor + col + row` 映射、不因方向变化改尺寸；B 仅原型对照。任何布局变更须对全部目标预设联合校验通过才可保存，且基于同一候选布局与同一版本预设配置 | ADR 0002（Accepted，删除待确认） |
| Q16 | 网格语义 | 网格线铺满整张画布、仅作视觉辅助；可放置格位仅完整落在安全区内的整格（抖音从 `col 2` 起）；边界判断用完整矩形。「网格铺满画布，可放置区域受安全区硬约束」 | ADR 0002（并澄清 ADR 0003 措辞） |
| Q17 | project.json | 单文件配置入口；`sourcePresetId` 编辑上下文 vs `targetPresets[]` 适用预设；相对路径、探测值与使用者配置分开、`version` 与 `gridVersion` 独立 | ADR 0005 |
| Q18 | 字体与 Golden Image | Inter / OFL 1.1 / 内置 / 双端注册 / `tabular-nums` / 固定版本与 SHA-256；全图 ≤1%、关键区域 ≤0.2%、单通道 ≤8/255、Alpha 参与、分别计算；关键区域 = 组件矩形外扩 8 px + 文字实际绘制包围盒；固定数据 × 两预设；升级依赖须重审基准图、不得放宽容差 | ADR 0001 验收标准 |
| Q19 | 首版范围冻结 | 唯一链路（编辑器 → `project.json` → CLI → FFmpeg → 成片）；技术选型冻结、零构建但需本地 HTTP 服务或文件选择接口；7 项不做；时间轴同步 5 条硬要求；8 条验收 | ADR 0006 / SPEC-v1 |

## 事实基线（决策依据，不是决策）

- 真实样本 `activity_662602587.tcx`（3.6 MB，`~/Downloads` 副本与仓库副本 MD5 相同）：4828 个 Trackpoint、19 个 Lap、18.278 km、时长 1:20:15；首点 `2026-11-15T11:44:02Z`（Asia/Shanghai 19:44:02）。
- 字段：Time、DistanceMeters、HeartRateBpm、AltitudeMeters、`ns3:Speed`、`ns3:RunCadence`、`ns3:Watts`、Position（4792 个，最前 36 点缺失）；无 `Cadence`、无 `TrackpointExtension`、无 GCT / 触地时间。
- `ns3:RunCadence` 中位 92 为单脚 rpm，显示步频需 ×2 ≈ 184 spm；配速中位 3.84 m/s；心率 60–168；功率中位 337 W。功率与海拔范围只是该样本的事实，不得写成组件默认值。
- 18 个重复时间戳、1 处 7 s 间隔；插值前需去重。
- 天气实测：Open-Meteo archive + `timezone=Asia/Shanghai`，11/15 19:00 为 22.0 °C / 89% / 0.1 mm / WMO 51；ERA5 网格吸附到 22.9525 / 115.3653（距 GPS 点约 4 km），是再分析估计值而非站点实测。
- 环境：FFmpeg 4.4.1-tessus（支持 rawvideo rgba、overlay、libx264/libx265）、Node 22.22.2 x86_64、`@napi-rs/canvas` 0.1.100 预编译二进制、Chrome 150。
- 既有 `marathon-hud-demo`（迁移完成后归档到 `archive/marathon-hud-demo/`）的 `render.js` 已验证透明 RGBA + overlay + `drain` 背压，`csv.js` 已验证二分查找 + 线性插值；但其 `activity.csv` 是演示假数据，TCX 未接入、`hud.js` 坐标硬编码。

## 已冻结与拟定

- **已冻结**：Q1–Q19 全部决策、ADR 0001–0008 的内容（含 ADR 0006 修订 2 对进度协议冻结条款的显式替换）、`GLOSSARY.md` 的领域语言。
- **拟定（依已确认决策推导，不推翻任何原则）**：`SPEC-v1.md` 中的目录命名、CLI 参数与退出码、JSON Schema 的具体字段细节、Golden Image 基准图生成脚本，以及把 Q14 的布尔开关合并进 `layout.components[].visible` 的实现口径。这些属于实现参数，调整时不得与 ADR 冲突。

## 实现参数补充（2026-11-17 首版收口）

只记录「依已冻结决策推导出来的实现细节」，不改任何 ADR 原则：

- **CLI 参数**：`--at-frame <n>`（打印第 n 帧的运动指标，核对数据源用）、`--out <path>`（覆盖
  `output.path`）、`--validate-only`、`--dry-run`。退出码 0 / 2 / 3 / 4 见 `SPEC-v1.md` 第 4 节。
- **两个项目实例**：`project.json`（抖音竖屏）与 `project.landscape.json`（B 站横屏）。源视频画幅不同，
  工具不做 scale / crop（ADR 0003），因此一行一个画幅。两份配置引用同一条 TCX 与同一份天气快照。
- **天气短语用英文**：`CLEAR` / `PARTLY CLOUDY` / `OVERCAST` / `FOG` / `DRIZZLE` / `RAIN` / `SNOW` /
  `SHOWERS` / `THUNDER` 等；未知 WMO 码显示 `WX <code>`。原因：Inter 没有汉字字形，中文短语会落到
  本机系统字体，换机器时字宽变化（实测「晴」40 px 下 40.00 → 34.60），基准图跨机器不可复现（ADR 0001）。
- **`sourceVideo.probed.durationSec`**：只是探测记录，不参与规格校验；与 ffprobe 实测时长相差 >1 s 时
  在导出前校验里给一条不阻断的提示，并给出重跑探测的命令（素材替换是合法操作）。
- **未标注的 SAR / DAR**：ffprobe 的 `0:1` 在报告里写成「未标注（按 1:1 处理）」/「未标注（按画面宽高处理）」，
  校验行为不变（仍按方形像素处理）。
- **验收命令**：`npm test`（单元 + 进程边界 + 端到端）、`npm run accept:video`（两段成片 ffprobe 断言
  与 HUD 位置）、`npm run accept:golden`（两预设 × Node/浏览器两端基准图）。逐条结果见
  `docs/ACCEPTANCE-v1.md`。
- **既有 demo**：`marathon-hud-demo/` 已 `git mv` 到 `archive/marathon-hud-demo/`，只作历史参考，
  不参与构建与测试（原因见 `archive/README.md`）。

## 实现参数补充（spec #19，2026-11-19）

只记录「依已冻结决策推导出来的实现细节」，不改任何 ADR 原则：

- **进度协议**：CLI 新增可选 `--progress-file <path>`，写 NDJSON 进度事件（三百分比完整快照）；
  不传参数时 stdout / stderr / 退出码逐字节不变。`GET /api/render` 运行中可带可选 `progress` 快照，
  `running` / `success` / `failure` 三态与 `409` 语义不变。编辑器只显示「总体进度 + 当前阶段」。
- **进度文件所有权**：显式 CLI 路径截断写入并在渲染后保留；服务临时文件按任务清理。
- **组件扩展**：新增 `time` 组件与 `progress.subcomponents.elevationProfile`，均默认关闭；
  路线完成段 `#2ECC71`、未完成段 `rgba(255,255,255,0.28)`、方向箭头 `#FF4D4F`。
- **编码配置**：`output.crf`（0–51，默认 19）与 `output.preset`（FFmpeg 词表，默认 `medium`）
  可由配置读取；默认仍为 H.264 / CRF 19 / medium / yuv420p，未开放码率、未引入 `quality` 字段。
  实验数据与结论见 `docs/encoding-baseline-report.md` 与 ADR 0007，**不构成默认配置变更**。
- **文档落点**：术语见 `GLOSSARY.md`；进度协议见 ADR 0006 修订 2；编码方法与阈值见 ADR 0007；
  统一快照、时间组件与海拔剖面见 ADR 0008。
