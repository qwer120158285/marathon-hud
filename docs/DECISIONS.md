# 架构决策记录

本文件是 Q1–Q43 设计拷问的共识落点，也是本项目 ADR 的索引。决策细节以各 ADR 为准，本表只作总览与追溯。

- **状态：Q1–Q43 全部收敛；首版范围经 ADR-0006 修订 2 解禁第二批能力；色深门禁的作用范围经 ADR-0022 修订**
- 日期：2026-11-16（首轮）；2026-11-28（Q20–Q39）；2026-12-13（Q40–Q43）
- 结论：设计树无未决决策。底层暂停技术验证与产品形态验证均已通过，暂停 / 恢复已按 ADR-0009 交付；服务异常退出兜底见 ADR-0008（进程组监管 + 落盘记录 + 启动对账）并已落地。

## ADR 索引

| 编号 | 标题 | 状态 | 覆盖问题 |
| --- | --- | --- | --- |
| 0001 | 共享绘制模块 + 双端薄适配层 | Accepted（2026-11-17 修订 1：文字区域比对口径） | Q10；Q18 补齐验收标准 |
| 0002 | 格位网格与布局存储 | Accepted | Q3、Q11、Q15、Q16 |
| 0003 | 导出前校验与工具边界 | Accepted | Q9、Q12 |
| 0004 | HUD 组件清单基线 | Accepted | Q6（部分）、Q14 |
| 0005 | 单一项目配置 project.json | Accepted | Q17 |
| 0006 | 首版范围冻结 | Accepted（2026-11-18 修订 1：编辑器轻量工作流；2026-11-28 修订 2：解禁任务控制、真实进度、时间轴边界与抽帧预览） | Q19、Q28 |
| 0007 | 共享 HUD 核心 + 正式 / 预览双适配器 | Accepted | Q34、Q39、架构约束 |
| 0008 | 服务异常退出的进程组监管与启动对账 | Accepted | Q32（兜底）、Q30 |
| 0009 | 渲染任务控制与真实进度：NDJSON 协议 + 服务端唯一事实来源 | Accepted | Q23、Q24、Q25、Q26、Q27、Q30、Q31、Q32、Q33、Q35、Q36、Q38 |
| 0010 | 编码基线与实验方法 | Accepted | spec #19 C1（编码实验与默认值审查） |
| 0011 | 统一运动快照与唯一播放位置 | Accepted | spec #19 A2–A3（同步契约、时间组件与海拔剖面） |
| 0012 | 进度快照通道（`--progress-file`） | Accepted | spec #19 #24（合并时归档为独立 ADR） |
| 0013 | 抽帧预览进度与活动流 | Accepted | 第二轮预览体验工作 |
| 0014 | 交互式时间轴与视觉对齐校准 | Accepted（原型已验证，待合入正式编辑器） | 抽帧工作方式质疑；对齐偏移的视觉校准 |
| 0015 | 编辑器改为三栏工作台与阶段化流程 | Accepted（2026-12-12 修订 1：槽位两个入口与「更换」的可见反馈） | 编辑器交互整理 |
| 0016 | 桌面图标启动与干净退出 | Accepted（2026-12-12 修订 1：PATH 补 ffmpeg / ffprobe 所在目录） | 桌面启动方式 |
| 0017 | 天气卡兼任计时 | Accepted | 独立 `time` 组件与天气卡二选一 |
| 0018 | 海拔剖面的高度与开关入口 | Accepted | 剖面默认关闭却没有入口；内容高度只在绘制期检查 |
| 0019 | 一个工程一个画布预设 | Accepted | 多画幅改为多工程；画幅一致性 |
| 0020 | 色深硬拒、帧率只提示 | Accepted（2026-12-13 修订 1：作用范围，见 ADR-0022） | spec #19 C2（素材规格门槛） |
| 0021 | 读取工程时丢弃遗留画幅字段 | Accepted | 旧工程兼容 |
| 0022 | 素材准入与派生素材：预览不挡色深 | Accepted | Q40–Q43（色深门禁的作用范围） |
| 0025 | Three.js 地理场景与本地化授权素材包 | Accepted | 3D Race Video：地理引擎与场景资源策略 |
| 0026 | 独立 3D 渲染进程与确定性 RGBA 帧管线 | Accepted | 3D Race Video：渲染进程、帧确定性与 FFmpeg 集成 |
| 0027 | 摄像机时间轴、可复用视频模板与 Web 编辑器 | Accepted | 3D Race Video：镜头编排、模板与编辑器 |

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
| Q14 | 组件清单基线 | 四类组件；PACE / HR / CAD 默认开、GCT 不画不留空；功率 / 海拔 / Lap 刻度为可选子组件、默认关；`shouldRender = configEnabled && dataAvailable`。spec #19 扩展：新增默认关闭的 `time` 组件与 `progress.subcomponents.elevationProfile`，四类产品分类不变 | ADR 0004；扩展见 ADR 0011 |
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

- **已冻结**：Q1–Q19 全部决策、ADR 0001–0012 的内容（含 ADR 0006 修订 2 的范围解禁；进度协议见 ADR-0009 / ADR-0012）、`GLOSSARY.md` 的领域语言。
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
  路线完成段 `#2ECC71`、未完成段 `rgba(255,255,255,0.42)`、方向箭头 `#FF4D4F`
  （未完成段由 0.28 回调至 0.42：0.28 在亮背景素材上与源帧最大色差仅 27，
  过不了成片验收 `max|ΔRGB| > 32` 的「组件必须留下墨迹」判据）。
- **编码配置**：`output.crf`（0–51，默认 19）与 `output.preset`（FFmpeg 词表，默认 `medium`）
  可由配置读取；默认仍为 H.264 / CRF 19 / medium / yuv420p，未开放码率、未引入 `quality` 字段。
  实验数据与结论见 `docs/encoding-baseline-report.md` 与 ADR 0010，**不构成默认配置变更**。
- **文档落点**：术语见 `GLOSSARY.md`；进度协议见 ADR-0009 与 ADR-0012；编码方法与阈值见 ADR 0010；
  统一快照、时间组件与海拔剖面见 ADR 0011。

## 第二轮（2026-11-28）：任务控制、真实进度、时间轴边界、抽帧预览

- **状态**：Q20–Q28 共识达成；暂停机制的独立技术验证已通过（见 `docs/pause-validation-report.md`），具体实现仍待用户审阅后决定是否进入产品实现。
- 术语更新见 `GLOSSARY.md`；范围解禁见 `ADR-0006` 修订 2；架构分层落点见 `ADR-0007`；任务控制与进度协议见 `ADR-0009`（已创建）。

| Q | 主题 | 结论 | 落点 |
| --- | --- | --- | --- |
| Q20 | 输入术语 | 沿用 TCX 与 `GLOSSARY.md`，不新增 FIT / GPX 解析 | GLOSSARY |
| Q21 | 时间轴边界 | 新增「HUD 有效区间」；区间外输出全透明 HUD 帧，首/末采样点不再向外延伸；视频本身不受影响 | GLOSSARY / ADR-0006 修订 2 |
| Q22 | 建议偏移量 | 探测仅提供建议，展示 creation_time、TCX 首点、时间差与数据来源；需可信度判断，人工确认后写入 `alignmentOffsetMs`，支持毫秒级微调，禁止静默覆盖 | GLOSSARY / `editor/serve.mjs`（`GET /api/asset/probe`）|
| Q23 | 真实进度 | CLI 输出结构化逐帧进度（阶段、当前帧、总帧数），服务端计算真实进度；UI 只展示总体进度与阶段；准备 / 渲染 / 收尾三阶段明确区分，不伪造进度 | ADR-0009 |
| Q24 | 暂停 | 真暂停、恢复后从原位置继续，不做退出后续跑；进程挂起机制必须先经 FFmpeg / 管道 / 子进程行为验证，禁止未经验证的伪暂停 | GLOSSARY / ADR-0009（已验证并交付，见 `docs/pause-validation-product.md`） |
| Q25 | 取消 | 终止整个进程树，确认进程退出且临时文件清理完毕才标记 Canceled；绝不删除已有成片；仍单例、不排队、后到 409 | GLOSSARY / ADR-0009 |
| Q26 | 淡入淡出 | 仅作用于 HUD alpha，起止独立开关与配置，默认关；顺序固定为时间轴映射 → 有效区间判断 → 淡入淡出 alpha → HUD 合成，区间外恒透明 | GLOSSARY / ADR-0009 / `shared/fade.js` |
| Q27 | 抽帧预览 | 手动触发、默认 7 张（首 / 尾 + 中间 5 张，数量可调），输出合成后 PNG 展示在渲染面板；复用正式渲染核心逻辑但只处理指定帧、不编码；配置变更不自动重抽；区间外帧显示无 HUD 视频画面属预期 | GLOSSARY / ADR-0007 / ADR-0009 |
| Q28 | ADR 处理 | 正式修订 ADR-0006 并保留历史修订；新增 ADR 记录任务控制、真实进度、暂停取消与抽帧预览取舍；其余冻结条款继续有效 | ADR-0006 修订 2 |

### 第二轮未决分支的收敛

上述未决分支已由 Q29–Q38 全部收敛。**暂停机制的技术验证已通过**（`docs/pause-validation-report.md`：进程组全员 STOP/RUN、3 次暂停恢复、901 帧无跳号重复、13 帧零差异），产品形态验证随后通过（`docs/pause-validation-product.md`），暂停已按 Q24 / Q30 实现（ADR-0009）。验证方案见 `docs/pause-validation.md`。

## 第三轮（2026-11-28）：验证门槛、协议细节、架构分层

- **状态**：Q29–Q38 共识达成；暂停技术验证与产品形态验证均已通过，暂停已按 ADR-0009 交付。
- 架构落点：`docs/adr/0007-shared-renderer-adapters.md`；暂停验证方案：`docs/pause-validation.md`；验证结果与数据：`docs/pause-validation-report.md`、`docs/pause-validation-product.md`。

| Q | 主题 | 结论 | 落点 |
| --- | --- | --- | --- |
| Q29 | 暂停验证 | 独立验证、不改产品代码；覆盖管道缓冲/背压、暂停期间输出停止、恢复后帧连续、视频时长、HUD 时间轴一致性、多次暂停恢复；与不暂停对照渲染比较，形成可复现报告；通过后才能进入产品实现 | docs/pause-validation.md |
| Q30 | 挂起范围 | 整体挂起进程组（Node + FFmpeg），暂停状态仅在服务端内存；服务重启清空，界面不自行推断暂停成功 | ADR-0009（已实现） |
| Q31 | 回退路径 | 协作式暂停必须独立证明「确认后不推进帧、不写成片、恢复后帧序列与成片和对照一致」；否则本轮不提供暂停按钮 | ADR-0009（进程组方案达标，未触发回退） |
| Q32 | 取消与输出保护 | 同文件系统临时文件 + 全部校验通过后原子重命名；SIGTERM → 等待 → 超时 SIGKILL → 确认子进程退出 → 清理本次临时文件 → Canceled；清理失败则保留可诊断状态，不谎报取消完成；保留进度快照与日志；已有成片不受失败/取消影响 | ADR-0009 |
| Q33 | 进度协议 | **收敛为纯 NDJSON**：stdout 每行一个 JSON 事件，普通日志全部写 stderr；事件至少含 `version` / `type`，提供 `stage` / `progress` 两类，`progress` 含 `frame`、`totalFrames`，`stage` 含当前阶段；三阶段边界固定；仅 Rendering 显示百分比；最终文本报告独立保留；服务端容忍非法、重复、乱序事件与进度中断 | ADR-0009 |
| Q34 | 预览路径 | 共享 HUD 核心 + FFmpeg overlay 只对指定帧出 PNG；帧号 0 / totalFrames-1 / 中间均匀分布，总数不足不重复；每张记录 frameIndex 与实际 PTS / 时间点，抽帧定位与正式渲染使用同一帧定义，禁止近似 seek；只读已保存配置，数量不入配置；必须复用时间轴映射、TCX 插值、HUD 绘制、Alpha 与合成规则 | ADR-0007 |
| Q35 | 预览产物与隔离 | `out/preview/<时间戳>/`、缩略图网格、可打开原图；轻量任务进统一状态区、单例保护、不支持暂停；失败不影响上次正式渲染报告与成片 | ADR-0007 |
| Q36 | 淡入淡出计算 | 毫秒配置、默认 2000、线性 alpha、两端独立；锚定 HUD 有效区间起止；两端 alpha 相乘、未启用端系数 1；超过半区间截断并提示；区间外透明优先 | GLOSSARY / ADR-0009 / `shared/fade.js` |
| Q37 | 建议偏移量 | `creation_time` 仅作建议依据、不代表绝对可信的拍摄时间；可解析 + 首点存在 + 差值绝对值 ≤ 视频时长才给建议；展示原始来源与时间、人工确认后才写入配置；否则只展示原始信息与不可信提示；微调单位 ms，负=视频早于记录、正=晚于；重新探测不覆盖已确认值 | GLOSSARY / `editor/serve.mjs`（`GET /api/asset/probe`）|
| Q38 | 状态区 | 原渲染面板内扩展，当前任务 + 最近终态，无任务 ID/历史；服务端内存、重启清空；刷新 GET 恢复；多标签服务端为准；暂停/恢复/取消幂等 | ADR-0009 |
| Q39 | 架构分层 | 保留「共享绘制模块 + 双端薄适配层」；渲染核心显式分为共享 HUD 渲染器（TCX 插值 / 时间轴映射 / HUD 绘制 / Alpha）、正式渲染适配器（完整帧流 → FFmpeg → MP4）、预览渲染适配器（指定帧 → FFmpeg → PNG）；两适配器共享全部业务规则 | ADR-0007 |

### 复核意见处理（2026-11-28）

- 可复现材料已归档到 `tests/spikes/pause/`（驱动 / 比对 / 进程状态脚本、进度注入补丁、配置副本、运行参数、素材 SHA-256、三份原始结果 JSON）；视频素材与 TCX 不入库，只记录哈希。无需重跑验证。
- 文档总览已更新为 Q1–Q39 收敛、产品暂停实现待批准；标题与状态不再停留在 Q1–Q19。
- Q33 由「纯 NDJSON 或固定前缀事件帧」二选一收敛为**纯 NDJSON**，普通日志走 stderr。
- 明确底层 Spike 验证与产品暂停验收的边界；服务异常退出兜底机制列为产品实现前必须解决的问题（见 E、D 节）。

### 最终验收清单（Q20–Q39）

**A. 时间轴与对齐**
- [x] `alignmentOffsetMs` 语义不变；`creation_time` 仅作建议依据、不代表绝对可信的拍摄时间。建议值仅在容器 `creation_time` 可解析、TCX 首点存在、时间差绝对值 ≤ 视频时长时生成；必须展示原始来源与时间，人工确认后才写入配置，否则只展示原始信息与不可信提示。
- [x] 重新探测只更新建议值与原始信息，不覆盖已确认值；微调单位毫秒，负数表示视频早于运动记录、正数表示晚于。
- [x] HUD 有效区间外每帧透明通道全为 0，首/尾对称；区间内沿用去重与线性插值；视频时长与画面不变。
- [x] 覆盖区间外首帧、尾帧、边界帧，以及视频短于 / 长于运动记录的场景。

**B. 淡入淡出**
- [x] 毫秒配置、默认 2000、线性 alpha、两端独立开关；顺序固定为时间轴映射 → 有效区间判断 → 淡入淡出 alpha → HUD 合成；区间外透明优先。（#40 已实现，默认值与截断规则落在 `shared/fade.js`，`tests/fade.test.mjs`）
- [x] 两端 alpha 系数相乘，未启用端为 1；覆盖短区间、两端同时启用、达到截断上限三类边界，超长时截断至半区间并提示。（#40：`tests/fade-render.test.mjs` 真实出片抽帧、`tests/fade-cli.test.mjs` 截断提示）

**C. 抽帧预览**
- [x] 共享 HUD 核心 + 预览适配器；只处理指定帧、不执行完整编码；不在 Node 重新实现视频解码与叠加。
- [x] 帧号为 0、`totalFrames - 1` 与按视频时间均匀分布的中间帧；默认 7 张可调，总数不足不重复；每张记录 `frameIndex` 与实际 PTS / 时间点，抽帧定位与正式渲染使用同一帧定义，禁止近似 seek 代替指定帧。
- [x] 只读取已保存 `project.json`，未保存改动时提示先保存；抽帧数量仅为本次请求参数，不写入配置。
- [x] 产物落在 `out/preview/<时间戳>/`，渲染面板显示缩略图网格且可打开原图；预览失败不覆盖或清除上一次正式渲染报告与成片。
- [x] 同一帧号的预览 PNG 与正式渲染结果按 ADR-0001 容差一致，不能只比对静态 HUD 图片。

**D. 进度与任务状态**
- [x] stdout 每行一个纯 NDJSON 事件（`version` / `type` 必填），普通日志全部写 stderr；不使用自定义前缀事件帧协议；至少 `stage` / `progress` 两类事件，`progress` 含 `frame`、`totalFrames`，`stage` 含当前阶段；最终文本报告独立保留。
- [x] 阶段边界固定为 Preparing / Rendering / Finalizing；仅 Rendering 显示真实百分比，其余阶段只显示阶段名与耗时。
- [x] 服务端正确处理非法、重复、乱序事件与进程异常退出、进度中断，不因解析异常改写任务状态。
- [x] 状态区位于原渲染面板；只显示当前任务与最近终态；刷新通过 `GET /api/render` 恢复；多标签以服务端状态为准；暂停 / 恢复 / 取消幂等。
- [x] 单例不排队，后到请求 409；服务重启后任务状态清空。
- [x] Node 服务异常退出 / 崩溃（含 `SIGKILL`）时，不得依赖 `process.on('exit')` 兜底：必须有明确的进程组监管与落盘 PID/PGID 记录，确保 CLI / FFmpeg 进程组被终止、临时文件被清理；服务重启后能依据落盘记录识别并清理遗留产物，不得因内存状态丢失而遗留仍在运行的渲染进程。该兜底机制必须在产品实现前确定方案并实测验证。**2026-11-28 已定案并落地：ADR-0008 / `docs/service-supervision.md`。实现为 `spawn(detached)` + CLI `--supervised` 父进程存活看门狗（`cli/supervision.mjs`）+ `out/.render-state/runs/<runId>.json` 落盘 + 启动对账（`editor/render-reconcile.mjs`）；自动化证据：`tests/render-supervision.test.mjs`（记录先于 202、独立进程组）、`tests/service-reconcile.test.mjs`（对真实残留进程组按三重身份核对后整组 SIGKILL、确认消失才删临时文件，身份不符保留现场）、`tests/render-watchdog.test.mjs`（父进程退出后 CLI 与 FFmpeg 整组 5 s 内消失）；端到端服务强杀场景的复现材料见 `tests/spikes/service-exit/`。**

**E. 暂停（验证门槛）**
- [x] `docs/pause-validation.md` 的底层验证已完成并通过（`docs/pause-validation-report.md`，复现材料 `tests/spikes/pause/`）：进程组全员 STOP/RUN、3 次暂停恢复、901 帧无跳号重复、13 帧零差异。**这只证明底层方案可行；产品形态验证与实现见下一条与 ADR-0009。**
- [x] 产品形态为 `editor/serve.mjs → detached CLI → FFmpeg`，实现阶段须另行验证：服务端保存的 PGID 正确；暂停 / 恢复接口操作同一进程组；多标签重复操作幂等；服务端状态只在信号确认成功后改变；暂停期间进度事件停止不被误判为任务失败。**2026-11-28 已完成产品形态门槛验证（`docs/pause-validation-product.md`，复现材料 `tests/spikes/pause-product/`）：服务端记录的 PGID 与 CLI pid 一致、FFmpeg 同组；3 次暂停（5 s / 0.5 s / 10 s）组内全员 STOP/RUN、冻结期间帧号与临时文件零推进、任务状态始终 `running`；恢复后成片与不暂停对照整文件同 SHA-256（300 帧、10 s、11 帧零差异）。接口已按 ADR-0009 实现：`tests/render-pause-control.test.mjs`（确认后才改状态、失败不改状态并回滚、并发只投递一次信号）、`tests/render-pause.test.mjs`（冻结期间帧号零前进且不被判失败、恢复接续、多次暂停恢复后成片与对照同 SHA-256）、`tests/editor-pause-browser.test.mjs`（按钮文案随服务端 `paused` 变化、暂停期间百分比冻结、恢复后成功）。**
- [x] 实现为进程组整体挂起 / 恢复，暂停状态仅在服务端内存，界面不自行推断成功。已按 ADR-0009 实现：「确认组内全员 STOP / RUN 后才改 `paused`」（`editor/render-pause.mjs`、`tests/render-pause-control.test.mjs`），暂停中取消先 `SIGCONT` 再 `SIGTERM`（`tests/render-pause.test.mjs`、`tests/render-pause-control.test.mjs`）。
- [x] 若改用协作式暂停，必须通过同等的「确认后不推进帧、不写成片、恢复后帧序列与成片一致」验证；否则本轮不提供暂停按钮。**不适用：进程组挂起方案已达标，本轮不使用协作式暂停（见 `docs/pause-validation-product.md` 判定表）。**

**F. 取消与输出保护**
- [x] 正式渲染写同文件系统临时文件，FFmpeg 正常退出、输出检查与报告生成全部通过后，原子重命名替换目标成片。
- [x] 取消按 SIGTERM → 等待 → 超时 SIGKILL → 确认全部子进程退出 → 清理本次临时文件 → Canceled；清理失败时保留可诊断状态，不谎报取消完成；保留最后进度快照与日志。
- [x] 已有成片在新成片成功前不被删除或覆盖；失败与取消均不破坏已有成片。

**G. 架构与文档**
- [x] ADR-0007 的三层落地；共享核心不依赖 FFmpeg、HTTP 或文件 IO；浏览器端继续遵守 ADR-0001。
- [x] `GLOSSARY.md`、本文件、ADR-0006 修订 2、ADR-0007 与实现一致；Golden Image 回归不退化。

## 第四轮（2026-12-13）：色深门禁的作用范围与素材准入

- **状态**：Q40–Q43 共识达成，落点 ADR-0022（Accepted），ADR-0020 据此修订作用范围。
- 触发事实：抽帧预览在 preparing 阶段被色深硬拒拦死；被拦的源片实测为 `hevc / Main 10 / yuv420p10le / bt709 SDR / 1920×1080 / 29.97 / 2248 s / 9.1 GB`，在本机（i7-4870HQ，8 线程，可用 63 GB）转 8 bit 约 30–60 分钟、另占 5–10 GB。ADR-0020 自身已写明「色带不在单帧预览里暴露」，因此拿出片门禁拦预览没有收益。

| Q | 主题 | 结论 | 落点 |
| --- | --- | --- | --- |
| Q40 | 转码挂在哪个时刻 | 选素材时**检出并告知**；转码是显式动作（后台、有进度、可取消），**预览不等它**——预览产物走 PNG 路径，与位深无关 | ADR-0022 |
| Q41 | 派生物归处与绑定 | 落 `out/derived/`，文件名带 `.8bit`；**槽位永远指向原片**，派生物记在 `sourceVideo.prepared`（路径 / 原始时长 / 转码后时长 / 参数 / 生成时刻）；新鲜度按时长核，容差 1 s，不自动重转 | ADR-0022 / GLOSSARY |
| Q42 | 自动还是确认 | 先问一句（含估时与占用），不静默开始；理由是一小时 CPU 与数 GB 写入不该由一次点击隐式触发（ADR-0003 精神） | ADR-0022 |
| Q43 | 残余门禁 | 预览只挡几何（宽高 / SAR / DAR / 旋转），色深与帧率进提示；出片仍硬拒，且校验**合成源**（新鲜的派生物，否则源视频）；提示必须进预览活动流，不能只写 stderr | ADR-0022 |

### 转码参数（实现基线，可调）

`-c:v libx264 -crf 14 -preset medium -pix_fmt yuv420p -c:a copy -map 0:v:0 -map 0:a?`（ADR-0022 修订 1：只映射主视频与全部音轨，`-map 0` 会因 DJI 源片的 data / 副视频流让 MP4 封装失败）。出片还会用工程 `output.codec/crf` 再压一次，中间片必须足够干净；音频不改，直接 copy。bt709 SDR 源不做 tone mapping。HDR（HLG/PQ + BT.2020）源不在本轮范围，若要做 10 bit 出片属另一次改动（HUD 合成的 8 bit RGBA 管道与 PNG 编码都要升位）。


## 第五轮（2026-12-16）：3D Race Video 架构收敛

- **状态**：Q1–Q4 决策已确认；架构基线落点 ADR-0025、ADR-0026、ADR-0027。
- **目标**：同时支持赛事赛道预览与个人 TCX 比赛回放；采用模板自动生成初稿 + Web 编辑器人工精修。
- **实施计划**：`docs/3d-race-video-implementation-plan.md`。
- **第一张实施票**：[#65 Phase 0：Three.js → RGBA → FFmpeg 技术验证](https://github.com/qwer120158285/marathon-hud/issues/65)。

| 决策 | 选择 | 约束 |
| --- | --- | --- |
| Q1 3D 引擎 | Three.js 为核心；必要时借鉴 Cesium 地理数据体系 | 地理领域模型不依赖 Three.js 类型；Cesium/3D Tiles 仅作为可选互操作来源 |
| Q2 地图数据 | 开放数据 + 自建 3D 场景 + 精细地标模型 | 通过素材准入记录来源、许可证、归属、离线缓存与视频导出权限；正式渲染使用本地 Scene Package |
| Q3 渲染架构 | 独立 3D 渲染进程，RGBA 流接入现有 FFmpeg | 固定帧规格、背压、有界内存、异常进程组清理；不生成逐帧 PNG 中间文件 |
| Q4 编辑方式 | 轻量 Web 编辑器，支持镜头时间轴和属性调整 | 编辑器与正式渲染共享时间轴求值；项目与模板分离并版本化 |

### 实施顺序

1. Phase 0：Three.js/WebGL → RGBA → FFmpeg 技术验证，先量化目标硬件性能。
2. Phase 1：地理数据适配与 Scene Package。
3. Phase 2：路线动画、Camera Timeline 与自动镜头初稿。
4. Phase 3：TCX 个人回放、HUD 对齐与 FFmpeg 合成。
5. Phase 4：Web 镜头编辑器与模板。
6. Phase 5：资源缓存、长任务稳定性与批量生产。

本轮不改变现有 HUD-only 默认行为；Phase 0 通过前不开始大规模领域实现。


## 第六轮（2026-12-16）：3D Race Video 进入 Phase 1

- **状态**：Phase 0 技术验证完成；继续 Chromium/WebGL2 + Three.js + 原始 RGBA → FFmpeg 路线。
- **证据**：`docs/race-3d-phase0-report.md`；提交 `7c08963`；Issue [#65](https://github.com/qwer120158285/marathon-hud/issues/65)。
- **当前阶段**：Phase 1 地理数据适配与 Scene Package；实施票 [#66](https://github.com/qwer120158285/marathon-hud/issues/66)。
- **范围收敛**：先以广州马拉松起点周边代表性路段制作离线样例，不在本阶段构建完整 42.195 km 高精度城市模型。
- **重要未覆盖项继续保留**：硬件 GPU/显存基准、显式 PGID/真实 3D 子进程崩溃验证、素材齐备环境下的 HUD-only `accept:video`。这些不得在报告中误记为 Phase 0 已通过。
- **实施计划**：`docs/3d-race-video-implementation-plan.md` 已更新为 Phase 0 完成、Phase 1 当前阶段。
