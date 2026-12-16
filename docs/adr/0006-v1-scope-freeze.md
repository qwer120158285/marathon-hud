---
status: accepted
---

# 首版范围冻结

先验证一条完整可工作的离线渲染链路，而不是一开始就把工具做成复杂的视频处理平台。首版只交付「编辑器出布局 → CLI 逐帧出 RGBA → FFmpeg 合成」这一条链路。

## 唯一交付链路

```
HTML + Canvas 编辑器（原生、无构建）
        │
        ▼
   project.json
        │
        ▼
 Node.js CLI（加载项目 → 解析运动数据 → 逐帧生成 RGBA）
        │
        ▼
 FFmpeg（原视频 + HUD RGBA → 合成 → H.264 MP4）
        │
        ▼
      成片
```

## 技术选型（冻结）

| 模块 | 技术 |
| --- | --- |
| 编辑器 | 原生 HTML + CSS + JavaScript |
| 编辑器绘图 | 浏览器 Canvas 2D |
| CLI | Node.js |
| CLI 绘图 | `@napi-rs/canvas`[^deps-revision] |
| 共享绘制 | 独立 JS 绘制模块 |
| 项目配置 | `project.json` |
| 视频合成 | FFmpeg |
| 数据输入 | TCX 优先，FIT / GPX 后续适配 |

编辑器不引入 React、Vue、Vite、Webpack 等框架或构建工具。零构建不等于编辑器可以直接访问本地任意文件：首版通过本地 HTTP 服务或明确的文件选择接口加载项目资源，规避浏览器 `file://` 安全限制。

## 不进入首版（README 待办）

| 功能 | 首版处理 |
| --- | --- |
| 断点续跑 | 不实现 |
| PTS 精确校验 | 不实现 |
| 编码器吞吐量对比 | 不实现 |
| GPU 加速 | 不实现 |
| AI 跑者追踪 | 不实现 |
| 自动裁剪构图 | 不实现 |
| 实时视频预览 | 不实现 |

## 时间轴同步仍为硬性要求

不做 PTS 精确校验，不代表完全不处理时间轴同步。首版仍必须保证：

- 固定 FPS；
- 视频与 HUD 使用同一输出时间轴；
- 帧数与视频时长正确对齐；
- 对齐偏移 `alignmentOffsetMs` 生效；
- 不允许因 Node 渲染速度不同而改变运动数据时间。

实现口径：第 n 帧的运动时刻为 `t = n / fps + alignmentOffsetMs`，据此从采样点插值取数，与实际渲染耗时（墙钟）无关。否则即使合成成功，配速与心率也可能与视频不同步。

## 首版验收标准

1. 编辑器可以加载并修改 `project.json`。
2. 支持网格布局、组件拖动、缩放与联合预设校验。
3. 浏览器与 Node 使用共享绘制模块。
4. CLI 能读取运动数据并逐帧生成完整 RGBA 流。
5. FFmpeg 能将 HUD 与原视频合成。
6. 输出 1080p 竖屏或 1080p 横屏 MP4，取决于目标预设。
7. Golden Image 两个预设均通过（ADR 0001）。
8. 至少完成一段真实视频的端到端渲染验证。

## 备选方案与代价

先做完整的视频处理平台（断点续跑、PTS 校验、编码器基准、实时预览）。不选原因：这些能力都依赖一条已经跑通的渲染链路，提前做会把首版反馈链路拉长。代价是首版对异常中断与编码性能没有内建观测，只能靠重跑与 FFmpeg 自带日志。

---

## 修订 1（2026-11-18）：编辑器轻量工作流

原决策不变：仍然只有「编辑器出布局 → CLI 逐帧出 RGBA → FFmpeg 合成」这一条链路。本次修订只补一个轻量操作入口，消除 README 流程里两处摩擦：换素材要手改 `project.json`、出片要记 CLI 参数。渲染职责、渲染逻辑与画幅约束均不改变。

### 范围

| 项目 | 本轮处理 |
| --- | --- |
| 更换视频 / TCX 要手改 JSON | 纳入：编辑器选择素材，写回配置 |
| 记 CLI 参数、预设与输出路径 | 纳入：编辑器渲染面板，一键启动 CLI |
| 出片前看不到效果 | 不纳入：仍是离线渲染，无实时预览 |
| 素材画幅要预处理 | 不纳入：ADR 0003 不变，工具不做 scale / crop / pad |

同样不引入 FIT / GPX、AI 跑者追踪、CLI 进度协议改造，以及取消 / 队列 / 任务 ID。

### 职责边界

- **单服务、单端口**：扩展现有 `editor/serve.mjs`，不新增服务或进程；服务只负责 HTTP 接口、素材授权与浏览、配置校验、任务状态管理。
- **CLI 保持独立**：服务端 spawn 现有 `cli/render.mjs`，以参数数组调用且 `shell: false`，绝不拼接 shell 字符串；不复制、不迁移渲染逻辑。
- **任务状态在服务端内存**：页面刷新后可查询；服务进程重启后清空，不落盘。
- **进度只做三态**：`running` / `success` / `failure`，不伪造百分比。CLI 报告结束时一次性呈现，但服务端必须持续 drain `stdout` 与 `stderr`，防止管道缓冲区填满导致子进程阻塞。

### 并发与任务状态

- 服务进程级单例渲染任务；启动前原子检查并占用，已有任务运行时返回 `409`。
- 后到请求拒绝，不排队；任务结束后保留最近一次报告，直到下一次任务启动才覆盖。
- 单例只保证单进程内；多实例部署需要额外的跨进程锁，首版不引入。

### 路径授权

| 对象 | 规则 |
| --- | --- |
| 服务文件访问 | 仅授权根目录范围内 |
| 素材文件 | 在授权目录内选择，写入相对 `project.json` 所在目录的路径，允许 `..` |
| 输出文件 | 规范化后必须最终落在仓库根目录内 |

- `--allow-root <目录>` 可重复传入，启动时解析为 realpath；默认只有仓库根目录。
- 访问文件时同时校验规范化路径与 realpath，防止符号链接绕过授权。
- 素材选择端点只浏览授权目录，不提供任意路径读取；素材授权与渲染校验是两个独立环节——渲染时仍由 CLI / ffprobe 执行画幅校验（ADR 0003）。
- 写回 `project.json` 的相对路径以配置文件所在目录为基准，不以服务进程 cwd 为基准。
- `POST /api/render` 的 `out` 同样以 `project.json` 所在目录解析为绝对路径、校验落在仓库根内后再传给 CLI，避免 cwd 口径分歧。

### HTTP 契约

错误形状统一为 `{ok:false,errors:[...]}`；越权返回 `403`。

```
GET /api/asset/browse?dir=<授权根内相对目录>
  → {ok, roots, dir, entries:[{name,path,type:'dir'|'file',selectable}]}

GET /api/asset/probe?path=<授权根内相对路径>
  → {ok, path, relativePath, kind:'video'|'tcx',
     probed:{width,height,sar,dar,rotation,durationSec} | {distanceMeters,trackpoints,laps}}

POST /api/render  {project, preset, out?}
  → 202 {ok:true, task:{status:'running',project,preset,out,startedAt}}
  → 409 {ok:false, errors:[...], task}

GET /api/render
  → {ok:true, task:{status:'running'|'success'|'failure',
       project,preset,out,startedAt,finishedAt,exitCode,report,error?}}
```

素材选择端点只读，不修改配置。选中素材后由编辑器更新 state，再走现有 `saveProject()` → `PUT /api/project`，复用同一套 Schema、联合校验与原子落盘；不新增写接口。preset 必须属于 `project.targetPresets`。

### 落地清单

- [ ] `editor/serve.mjs`：`--allow-root` 解析（可重复、realpath）、授权路径守卫（`path.resolve` + realpath 双重检查）、`browse` / `probe` / `POST|GET /api/render`、spawn 与流 drain、单例任务状态。
- [ ] `editor/index.html`：侧栏增加「素材」「渲染」两个面板。
- [ ] `editor/editor.js`：登记新增 DOM 与 state，接 browse / probe、写回 state 后复用 `saveProject()`、启动与轮询任务、展示三态与最终报告。
- [ ] `tests/editor-server.test.mjs`：越权 403、`..` 规范化与符号链接逃逸、输出越界、409 / 202 / GET 任务契约。
  > 注：落地时按接缝拆分为 `editor-server.test.mjs`、`asset-browse.test.mjs`、`asset-probe*.test.mjs`、`render-task.test.mjs` 等文件，覆盖等价。
- [ ] `tests/editor-browser.test.mjs`：素材面板与渲染面板的冒烟用例（页面驱动复用 `tests/helpers/editor-page.mjs`）。
- [ ] `docs/ACCEPTANCE-v1.md`：补新工作流的验收条目。
- [ ] `README.md`：用法改为编辑器入口（并修掉 `r横屏素材`、`ns ode` 两处笔误）。
- [ ] `cli/render.mjs`、`docs/schema/project.schema.json`：无需改动；保留单一渲染入口与现有路径字符串契约。
- [x] `GLOSSARY.md`：补「运动记录文件（TCX）」「渲染任务」「授权根目录」。

### 代价

服务端多了一层任务与路径状态，且需要为每个素材端点写授权测试；换来的是使用者不再手改 JSON、不再记 CLI 参数，而渲染仍只有一个实现。

---

## 修订 2（2026-11-28）：解禁任务控制、真实进度、时间轴边界与抽帧预览

原决策及修订 1 全部保留，本轮只解禁下列条款；其余冻结约束（零构建、共享渲染、单链路、不做 scale / crop / pad、不做实时视频预览、不引入队列与任务 ID）继续有效。

| 原条款 | 解禁后的口径 |
| --- | --- |
| 修订 1「不引入 CLI 进度协议改造，以及取消 / 队列 / 任务 ID」 | 引入 CLI 结构化逐帧进度协议与取消能力；仍不排队、不引入任务 ID，仍单例且后到请求 409 |
| 修订 1「进度只做三态，不伪造百分比」 | 服务端按真实帧号 / 总帧数计算进度；准备 / 渲染 / 收尾三阶段明确区分，非渲染阶段不显示伪造百分比 |
| 修订 1「出片前看不到效果：不纳入」 | 纳入抽帧预览：按指定帧号输出合成后 PNG，复用正式渲染核心逻辑，不执行完整视频编码；仍不做实时视频预览 |
| 时间轴（Q2 / Q19 的既有口径） | 新增「HUD 有效区间」：区间外输出全透明 HUD 帧，不再把首 / 末采样点数值向外延伸；对齐偏移语义不变，视频时长与画面不受影响 |
| 新增 | 淡入淡出作用于 HUD alpha，起止独立可选、默认关闭，区间外恒透明 |
| 新增 | 建议偏移量由容器创建时刻与 TCX 首点之差推导，须展示来源与可信度、人工确认后写入，支持毫秒级微调，禁止静默覆盖 |

取消的终态要求：终止整个进程树，确认进程退出并完成临时产物清理后才标记 Canceled；任何情况下不得误删已有成片。暂停必须先经 FFmpeg / 管道 / 子进程挂起恢复的技术验证，禁止未经验证的「看起来能暂停」实现；验证失败时的回退方案另行决策。

### 补充：`--progress-file` 旁路（2026-11-28 合并）

`--progress-file` 的文件快照通道（HUD 帧 / FFmpeg 编码 / 加权总体百分比）不随本次修订废止，
作为**可选旁路**保留给外部排障工具；它与 ADR-0009 的 stdout 事件流并存，编辑器只用后者。
口径、字段与生命周期见 `ADR-0012`。

`ADR-0007` 已记录渲染核心与正式 / 预览适配器的分层；任务控制与进度协议已由 `ADR-0009`
（`docs/adr/0009-render-task-control.md`）落地，本修订 2 的解禁条款以该 ADR 为实现口径。
修订 1 / 修订 2 的决策内容不因 ADR-0009 的创建而改写。

[^deps-revision]: 依赖冻结表的明确修订：成片交付新增单一运行时依赖 `basic-ftp`，见
  `docs/adr/0024-ftp-dependency-and-credentials.md`。渲染链路的依赖范围不变。
