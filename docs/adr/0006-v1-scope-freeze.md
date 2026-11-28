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
| CLI 绘图 | `@napi-rs/canvas` |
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

## 修订 2（2026-11-19）：可选渲染进度协议

本次修订**替换**修订 1「### 范围」段落里「同样不引入 FIT / GPX、AI 跑者追踪、CLI 进度协议改造，以及取消 / 队列 / 任务 ID」中关于 **CLI 进度协议改造** 的冻结条款；该句其余部分（FIT / GPX、AI 跑者追踪、取消 / 队列 / 任务 ID）继续有效。修订 1 原文保留不改写，替换关系以本节为准。

动机：长素材编码期间只有「渲染中 / 成功 / 失败」三态，无法判断还要等多久、卡在 HUD 帧生成还是 FFmpeg 编码（spec #19）。协议只做**可选观测**，不改变渲染职责、链路、画幅约束与既有契约。

### 范围

| 项目 | 本轮处理 |
| --- | --- |
| 渲染过程无机器可读进度 | 纳入：CLI 可选 `--progress-file`，写 NDJSON 进度事件 |
| 编辑器看不到总体进度与阶段 | 纳入：`GET /api/render` 增加可选 `progress` 快照，面板显示总体百分比 + 当前阶段 |
| 改动 stdout 报告 / 退出码 / 三态 / 409 | 不纳入：逐字节、逐语义保持不变 |
| 新增服务、队列、任务 ID、依赖 | 不纳入：仍是单服务、单 CLI 进程、零新增依赖 |

### 进度事件

每条事件是一行独立 NDJSON，携带三个阶段百分比的**完整快照**；消费者不必拼接历史事件，漏读任意一行也不会丢掉某个百分比：

```json
{
  "type": "progress",
  "stage": "ffmpeg-encode",
  "hud": { "currentFrame": 1000, "totalFrames": 1000, "pct": 100 },
  "ffmpeg": { "processedTimeMs": 1200000, "totalTimeMs": 5405000, "pct": 22.2 },
  "overallPct": 45.54
}
```

- `stage` 只表示当前正在推进的阶段：`hud-frame` / `ffmpeg-encode` / `done`。
- 字段名自带单位：`hud.currentFrame` / `hud.totalFrames` 以帧为单位，`ffmpeg.processedTimeMs` / `ffmpeg.totalTimeMs` 以毫秒为单位；不保留跨阶段通用的 `current` / `total` / `pct`。
- 三个百分比与计数字段在**每条**事件里都存在且为有效数值；某阶段尚未启动时统一为 0（例如 FFmpeg 未开始时 `ffmpeg.pct = 0`、`processedTimeMs = 0`）。
- 总体进度 `P = 0.3 · P_HUD + 0.7 · P_FFmpeg`，FFmpeg 首次报告前退回帧比例；运行中的 `overallPct` 钳制在 **0–99**，并按已发布值取最大值，保证只前进不倒退。
- 只有 FFmpeg 成功退出，且成片通过文件存在、大小大于 0、ffprobe 可读、视频流存在、分辨率 / 帧率符合预设、时长偏差 ≤ `durationToleranceMs = 1000` 的检查后，才写 `stage: "done"` / `overallPct: 100`。失败退出不产生 `done`，避免把失败伪装成完成。
- FFmpeg 进度以 `-progress pipe:1` 汇报，stdout 由忽略改为持续 drain；时间换算优先 `out_time_us`（微秒 / 1000），`out_time_ms` 字段名不可信，仅在缺失 `out_time_us` 时按同一口径回退。

### 进度文件生命周期

| 所有者 | 行为 |
| --- | --- |
| 使用者在 CLI 显式传入 `--progress-file <path>` | 打开即截断（不追加旧内容）；渲染结束、成功或失败后**保留**，交给使用者排障 |
| 编辑器服务为渲染任务创建的临时文件 | 每个任务在仓库 `out/` 下独占一个临时目录；成功 / 失败 / 异常路径都由服务按任务清理，只删本次任务自己创建的文件 |

- 父目录不存在时递归创建；路径不可创建 / 不可写时在**渲染启动前**报错并以退出码 2 失败，不进入渲染流程。
- 不传 `--progress-file` 时完全不写进度文件，stdout 中文报告、stderr 错误提示与退出码逐字节不变。

### 不变项

- 渲染任务状态仍是 `running` / `success` / `failure` 三态，`409` 忙冲突语义不变。
- `GET /api/render` 的 `progress` 字段是可选的附加快照；旧客户端忽略它即可，其余字段与轮询逻辑不受影响。
- 编辑器面板只展示「总体进度 + 当前阶段」，三个分项百分比只存在于机器可读通道，不进入 UI。
- 仍是 Node CLI + Canvas HUD + FFmpeg 一条链路，不新增服务、框架或依赖；ADR 0003 的画幅约束不变。

### 代价

CLI 与编辑器服务各多了一条可选文件通道、一套快照合并与清理逻辑；换来的是长素材出片可观测，而默认行为与既有脚本完全不变。
