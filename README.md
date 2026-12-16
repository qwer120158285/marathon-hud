# marathon-hud

把运动记录（TCX）渲染成带透明通道的 HUD 帧，再用 FFmpeg 与源视频合成成片。这是一个**离线**工具链：
渲染期不联网、不读时钟，同一份配置与素材每次都得到同一段视频。

联网边界：全项目只有两个联网点——显式的**天气快照**取数与使用者主动发起的 **FTP 成片交付**；
两者都不参与渲染。渲染链路仍离线、确定性不变；FTP 只在点「发送到 FTP」之后联网，
交付成功或失败都不改变渲染终态（ADR 0023）。

首版只交付一条渲染链路，没有第二条：

```
编辑器（原生 HTML + Canvas 2D，零构建）
   │  布局编辑 · 拖动 · 整数 Resize · 联合预设校验
   ▼
project.json
   │
   ▼
Node CLI（加载项目 → 解析运动数据 → 逐帧生成 RGBA）
   │
   ▼
FFmpeg（源视频 + HUD RGBA → overlay 0:0 → H.264 MP4，编码参数可配置）
   │
   ▼
成片
```

决策依据见 `docs/adr/0001`–`0008`，冻结规格见 `docs/SPEC-v1.md`，领域词汇见 `GLOSSARY.md`，
首版验收逐条结论见 `docs/ACCEPTANCE-v1.md`。

## 目录结构

```
marathon-hud/
├── project.json              # 抖音竖屏项目（源视频 1080×1920）
├── project.landscape.json    # B 站横屏项目（源视频 1920×1080）
├── activity_662602587.tcx    # 真实样本：4828 点 / 19 Lap / 18.278 km / 1:20:15
├── assets/                   # 源视频（*.mp4 被 .gitignore 忽略，需本机自备）
├── cli/                      # Node 适配层 + CLI（args / project / data / ffprobe / ffmpeg / frame-loop / progress）
├── shared/                   # 两端共用的绘制与布局（零 DOM、零 Node API）
│   ├── hud.js  layout.js  presets.js  theme.js  time.js  weather.js  validate.js
│   └── fonts/                # Inter 4.1 四个字重 + FONTS.json（SHA-256）
├── data/                     # TCX 解析、插值、可用性判定、天气取数
├── editor/                   # 浏览器编辑器 + 本地静态服务
├── tests/                    # node --test 用例、基准图与验收脚本
├── docs/                     # ADR、规格、验收、Schema、决策总览
└── archive/marathon-hud-demo # 迁移前的参考实现（只读，见 archive/README.md）
```

## 环境要求

- Node.js 22（内置 `node --test`，无测试框架依赖）
- FFmpeg 4.4+，`ffmpeg` 与 `ffprobe` 都在 `PATH` 上
- 可选：本机 Chrome（基准图的浏览器侧比对；没有则跳过浏览器侧）

```bash
npm install     # 运行时依赖：@napi-rs/canvas（绘图）与 basic-ftp（成片交付）
```

## 准备素材

源视频与 TCX 是两个独立输入：

- **TCX**：仓库自带 `activity_662602587.tcx`（真实样本）。
- **源视频**：`assets/run-portrait.mp4`（1080×1920、30 fps、12 s）与 `assets/run-landscape.mp4`
  （1920×1080、30 fps、12 s）。`*.mp4` 被 `.gitignore` 忽略，需要本机自备；也可以用
  `npm run assets:prepare` 从本机素材各取 12 s 并按画布预设缩放裁齐（默认源与等价 ffmpeg
  命令见 `node scripts/prepare-assets.mjs --help` 与 `docs/ACCEPTANCE-v1.md` 第 8 条）。

**为什么有两个 project 文件**：工具不做 scale / crop / pad（ADR 0003），源视频画幅必须与画布预设一致。
竖屏素材配 `project.json`（`targetPresets` 同时列出两个预设，用同一份布局跑联合校验），
横屏素材配 `project.landscape.json`（布局按横屏安全区摆放）。两份配置引用同一条 TCX 与同一份天气快照
（快照由 `npm run weather -- --project project.json` 真实取数后写入；同一活动、同一坐标，取数结果相同）。

## 用法

### 1. 编辑器（推荐入口）

#### macOS 桌面图标

```bash
npm run app             # 生成「马拉松 HUD.app」，只需在首次或脚本变更后运行
```

之后双击图标即可：启动本地服务 → 自动打开浏览器。顶栏右侧的「退出」会停掉服务并把
渲染 / 预览的子进程一起收走；**关掉浏览器标签页不会停服务**，请用「退出」，或在程序坞里退出。

- 需要一个系统安装的 Node.js（nvm 或官方安装包）。宿主自带的受管 node 会被启动器主动跳过——
  那类 node 的 `fs` 走宿主通道，离开宿主会话后读不了文件，表现为页面全白。
- 8787 被占用时自动退到 8788、8789…；已有实例在跑时再双击只会把浏览器切过去，不会起第二份服务。
- 日志写在 `.workbuddy/logs/app.log`。
- `马拉松 HUD.app` 是构建产物（`*.app/` 已在 `.gitignore` 里）。可以拖到桌面或程序坞；
  它指向仓库里的脚本，仓库换位置后重新 `npm run app`。

#### 命令行

```bash
npm run editor          # 默认 http://127.0.0.1:8000/
```

打开页面后在「项目」输入框里填 `project.json` 或 `project.landscape.json` → 载入。日常出片从页面上的
三个区域完成「选素材 → 选预设 → 定输出 → 出片」，不必手改 `project.json`，也不必记命令行参数：

- **布局**：拖动 / Resize / 切换显隐 → 保存。保存前用与 CLI 完全相同的 Schema 与联合校验
  （全部 `targetPresets`）检查，越界或非法字段会被拒绝并列出预设、组件与越界量，磁盘文件保持不变。
- **淡入淡出**：渲染面板里的「淡入 / 淡出」开关与毫秒输入（默认关闭、2000 ms、线性 alpha）。
  只改变 HUD 的透明度，源视频画面不变；任一端超过 HUD 有效区间一半时出片按半区间截断，
  渲染报告会写实际生效时长，命令行同时以「提示：」写 stderr。
- **素材**面板：从「授权根目录」开始浏览视频或 TCX 文件，点选后服务端只读探测规格并把路径与探测值
  写回当前项目，沿用上面的保存流程落盘（探测失败则保留原配置）。默认只授权仓库根；要用仓库之外的
  素材，启动时用可重复的 `--allow-root` 显式声明，目录在启动时解析为真实路径，越权（含符号链接逃逸）
  一律 403 拒绝。源视频色深 > 8 bit 时，规格行给出「准备 8 bit 副本」入口：先确认估时（时长 + 磁盘占用，
  与 `cli/prepare.mjs` 同一份计划），确认后调 `POST /api/prepare` 在后台转码，任务状态与取消走
  `GET /api/prepare` / `POST /api/prepare/cancel`；转码**不占用**渲染与预览的单例槽，转码期间仍可抽帧预览。
  完成后规格行显示「已准备 8 bit 副本」与生成时间；源视频换掉导致记录过期时改报「需重新准备」，绝不显示为
  已准备。转码成功后编辑器先从服务端重载工程再允许保存，避免把 CLI 写入的 `prepared` 记录覆盖掉。
- **渲染**面板：目标预设从项目的 `targetPresets` 里选，输出路径默认取配置的 `output.path`、可覆盖，
  解析后必须落在仓库目录内（含 `..` 但最终仍在仓库内可接受）。点「开始渲染」后，面板就地变成任务状态区：
  显示当前阶段（准备 / 渲染 / 收尾）、渲染阶段的真实百分比与已用时间，成功后才显示 100%，并保留退出码与
  渲染 CLI 的最终报告；准备与收尾没有帧进度，不显示伪造百分比。进度来自 CLI 的结构化 NDJSON 事件、
  由服务端计算并以服务进程内存为唯一事实来源——刷新页面或另开标签都看到同一份状态。
  已有任务在跑时再启动会收到明确拒绝（409），不排队；服务重启则清空任务。不做实时预览。
- **暂停 / 恢复渲染**：任务运行中点「暂停渲染」（`POST /api/render/pause`）。服务给整个渲染进程组
  `SIGSTOP`，**确认组内全部成员进入停止态之后**才把任务标为 `paused`，状态区显示「已暂停（可恢复）、
  暂停于 …、停在 N%」；点「恢复渲染」（`POST /api/render/resume`）发 `SIGCONT`、确认回到运行态后
  从原帧继续，不重做已完成工作。暂停期间进度停止不会被判失败；重复点击幂等（不重复发信号、`pausedAt` /
  `resumedAt` 不变），确认失败返回 500 并保持原状态，绝不谎报已暂停。暂停只在服务端内存里，
  服务重启即清空。暂停机制的门槛验证见 `docs/pause-validation-product.md`。
- **取消渲染**：任务运行中点「取消渲染」（`POST /api/render/cancel`）。服务先给整个渲染进程组
  `SIGTERM`（暂停中的任务先 `SIGCONT` 再 `SIGTERM`，否则停止态进程不处理 `SIGTERM`），
  3 s 内没退出再 `SIGKILL`，**确认整组退出并删掉本次临时成片之后**才显示「已取消」；
  期间状态区显示「取消中」，重复点击幂等、不会重复发信号。取消不清进度快照与日志，也**绝不动已有成片**；
  临时文件删不掉时任务进失败并写明原因与路径，不谎报取消完成。
- **抽帧预览**：渲染面板里的「抽帧预览」默认 7 张（首帧、尾帧与中间五张，数量可调），
  只读已保存的 `project.json`；有未保存改动时按钮禁用并提示先保存。预览只处理指定帧，
  复用与正式渲染完全相同的 HUD 核心与 FFmpeg 合成规则，产物落在 `out/preview/<UTC 时间戳>/`，
  面板显示缩略图网格、可点开原图。预览与正式渲染共用单例：一方在跑时另一方 409；
  预览不支持暂停，失败也不会覆盖上一次正式渲染的报告与成片。
- **清理中间产物**：成片区底部的「清理中间产物」按钮走 `POST /api/cleanup`，一键删除
  `out/preview/<UTC 时间戳>/` 下的抽帧预览与 `out/derived/` 下的 8 bit 派生素材。
  **成片、`project.json` 与监管记录 `out/.render-state/runs/*.json` 永远不在删除范围内**。
  清理不依赖内存里是否有成功渲染，也不占用渲染 / 预览的单例槽，随时可以执行。
  请求只接受仓库范围内的路径：规范化后越出仓库根、或经符号链接逃逸的请求一律 403；
  删除失败逐条返回路径与原因，界面按「抽帧预览 / 派生素材」两类展示，部分失败不会报成全部成功。
- **发送到 FTP（成片交付）**：渲染成功后，渲染面板下方的「成片交付（FTP）」面板可用。
  填服务器 IP 与端口（默认 21），默认匿名登录（界面没有用户名 / 密码与认证开关）；
  点「浏览目录」以**只读**方式列出远程目录，只能点选已有目录，不能新建。
  目标目录已有同名成片时界面先提示「将被覆盖」，点「发送到 FTP」后直接覆盖，不做断点续传。
  发送对象是最近一次成功渲染任务的成片路径，不扫描目录猜文件；没有成功成片时按钮禁用并提示先渲染。
  交付有独立单例槽，不占渲染 / 预览 / 转码槽，同一时刻只许一个交付；
  任务状态在服务端内存，重启清空，界面显示阶段、真实字节进度与成功 / 失败终态（失败给出可读原因）。
  协议固定 FTP，不做 SFTP / FTPS；IP / 端口 / 认证参数只存在服务端内存，终态后释放，
  不写工程配置、不落盘、不进日志或监管记录，界面不回显密码。
  服务端端点：`POST /api/transfer/browse`（只读列目录）、`POST /api/transfer`（启动）、
  `GET /api/transfer`（状态）、`POST /api/transfer/cancel`（取消交付：终止在途传送、删除服务器端
  半成品，本地成片在任何情况下都保留）。

素材画幅是否匹配仍由渲染 CLI 的 ffprobe 校验链负责；画幅不符时拒绝导出，缩放 / 裁剪 / 填充需在素材
准备阶段自行完成（见「准备素材」）。校验读的是**合成源**（新鲜的 8 bit 派生物，否则源视频）：
几何不符（宽高 / SAR / DAR / 旋转）在出片与抽帧预览两种口径下都拒绝；色深只在出片时拒绝
（错误里附一条可照抄的转码命令），抽帧预览降级为提示；帧率不符在两种口径下都只是提示。

```bash
# 自定义端口与监听地址
node editor/serve.mjs --port 8080 --host 127.0.0.1
# 授权仓库之外的素材目录：可重复声明，默认只有仓库根，目录会解析为真实路径
node editor/serve.mjs --allow-root /Users/me/Movies --allow-root /Users/me/runs
```

`node editor/serve.mjs --help` 列出全部启动参数。

下面的 §2–§10 是 CLI 与交付端点的直接用法，供脚本化、只校验、试跑、核对单帧或对接 FTP 等场景使用；日常出片走上面的编辑器即可。

### 2. 只校验配置与数据源

```bash
node cli/render.mjs --project project.json --validate-only
```

打印每个目标预设的画布尺寸、安全边距、格边长、网格规模、可放置格位，联合校验结论，
以及 TCX 的采样点 / Lap / 距离 / 时长 / 可用指标。不读视频、不启动 FFmpeg。
本命令**总是校验全部目标预设**；`--preset` 只影响出片，不缩小校验范围。

它在联合校验之后还会按每个目标预设把静态层真绘一次（渲染期预检）：卡片内容高度只有绘制时才算得出来，
「校验放行、出片半路以退出码 2 失败」这类布局在这里就会被拦住（ADR 0018）。

### 3. 试跑（不出片）

```bash
node cli/render.mjs --project project.json --preset douyin-portrait --dry-run
```

跑到导出前全量校验（Schema → 联合校验 → 字体与资源 → ffprobe 尺寸比对 → HUD 帧尺寸），
再真实跑完整帧循环，只把 RGBA 写进计数 sink。报告里可直接核对
`写入字节数 = 宽 × 高 × 4 × 帧数`。

### 4. 出片

```bash
node cli/render.mjs --project project.json --preset douyin-portrait --out out/portrait.mp4
node cli/render.mjs --project project.landscape.json --preset bilibili-landscape --out out/landscape.mp4
```

`--out` 覆盖 `output.path`（相对当前目录）；不写时用 `project.json` 里的 `output.path`（相对配置文件目录）。
输出目录不会自动创建：写不进去就是 FFmpeg 报错、CLI 退出码 3。

成片是**原子替换**的：渲染先写同目录的 `.<成片名>.partial-<pid>`，只有 FFmpeg 正常退出、
输出检查（存在、非空、ffprobe 实测的宽高 / 帧数 / 时长与预期一致）与报告生成全部通过后，
才用 `rename` 一次性换成目标成片。所以失败、中断（`Ctrl-C` / `SIGTERM`）都只删本次临时文件，
上一次成功的成片始终完好；报告里出现的路径永远是目标成片，不是临时文件。

排查长素材时还可另开一条文件快照通道（不影响 stdout 报告与退出码，编辑器不用它）：

```bash
node cli/render.mjs --project project.json --preset douyin-portrait \
  --out out/portrait.mp4 --progress-file out/portrait.progress.ndjson
```

每条 NDJSON 都是完整快照：`stage`（`hud-frame` / `ffmpeg-encode` / `done`）、
`hud.currentFrame` / `hud.totalFrames` / `hud.pct`、`ffmpeg.processedTimeMs` / `ffmpeg.totalTimeMs` /
`ffmpeg.pct`、`overallPct`。运行中总体进度钳制在 0–99，只有成片通过完工校验后才写
`stage: "done"` / `100`。显式传入的进度文件渲染后保留；不传则完全不产生该文件。

### 5. 核对某一帧的运动数据

```bash
node cli/render.mjs --project project.json --at-frame 90
```

打印第 90 帧对应的时间、插值后的配速 / 心率 / 步频 / 距离与可用性。帧号是唯一时钟
（`t = n / fps + alignmentOffsetMs`），与实际渲染耗时无关。

### 6. 天气快照（可选，两个联网点之一）

```bash
npm run weather -- --project project.json
```

按「活动开始时刻 + 首个有效 GPS」取一次 Open-Meteo 历史归档的小时值，冻结成 `weatherSnapshot`
写回 `project.json`。渲染期只读这份快照，不联网；手填快照同样能出片。

### 7. 结构化进度（NDJSON，供脚本与服务端消费）

```bash
node cli/render.mjs --project project.json --preset douyin-portrait --out out/portrait.mp4 --progress
```

传 `--progress` 后 **stdout 每行一个纯 NDJSON 事件**（无前缀、无缩进），普通日志与提示全部转到 stderr：

```
{"version":1,"type":"stage","stage":"preparing","at":1764300000000}
{"version":1,"type":"progress","frame":0,"totalFrames":360}
{"version":1,"type":"report","text":"校验通过：…"}
```

- 阶段固定三选一：`preparing`（Schema / 联合校验 / 源视频探测 / 字体与静态层）、
  `rendering`（帧循环）、`finalizing`（合成器退出、输出检查与报告落定），进入阶段时各发一次。
- `progress.frame` 从 0 起连续、单调，只报「已经画完并交给 sink」的帧，`totalFrames` 与报告里的帧数一致。
- 成功时最后是 `report` 事件，`text` 就是不带 `--progress` 时打印的同一份文本报告；失败时**不发**
  `report`，错误全文只在 stderr，退出码不变。
- `--dry-run` 三个阶段照发；`--validate-only` / `--at-frame` 没有渲染阶段，只发 `preparing` 与 `report`。

不传 `--progress` 时 stdout 仍然只有最终文本报告，脚本无需改动。

`--supervised` 是编辑器服务专用的受管启动开关（ADR-0008）：CLI 先等 stdin 的一行启动信号再开始，
并在父进程消失时 `SIGKILL` 自己所在的整个进程组（连 FFmpeg）。服务在写完 `out/.render-state/runs/<runId>.json`
监管记录之后才发启动信号，因此「记录先于第一帧」；服务在放行前崩溃时 stdin 直接 EOF，CLI 什么都不做就退出。
不传这个开关时 CLI 行为与以前完全一致（人在终端里跑不会因为关掉终端而被整组杀）。

### 8. 抽帧预览（PNG，不写正式成片）

```bash
node cli/render.mjs --project project.json --preset douyin-portrait --preview --preview-frames 7
```

- `--preview` 与 `--out` 互斥：预览只读 `project.json`，不写正式成片、不产生临时成片、不触发原子替换。
- 默认 7 张：首帧、尾帧与中间五张按视频时间均匀分布；总帧数不足时不重复。数量只作本次请求参数，不写入配置。
- 每帧都调用与正式渲染相同的共享 HUD 核心；定位用 `[0:v]fps=<fps>` 后的 `select=eq(n\,<frame>)`，
  禁止 `-ss` 近似 seek。每帧单独一次 FFmpeg，只处理指定帧，不做完整编码。
- 产物：`out/preview/<UTC 时间戳>/frame-<6 位补零>.png` 与 `manifest.json`
  （每张记录 `frameIndex` 与 `timeSec = frameIndex / fps`）。`--preview-dir` 可覆盖目录，相对项目配置所在目录解析。
- `--progress` 下预览发 `stage` / `report` 与 `warning`，**不发**逐帧 `progress`：预览图数量不是视频帧进度。
  `warning` 是独立事件（不是 `progress` 的变体），只带 `text`，用于色深、帧率这类不阻断的规格提示；
  编辑器把它投影成预览活动流的一条记录，刷新页面后仍可回放，且不影响帧号与百分比。

### 9. 准备 8 bit 副本（10 bit 素材出片前）

```bash
node cli/prepare.mjs --project project.json            # 转码，成功后写入 sourceVideo.prepared
node cli/prepare.mjs --project project.json --plan      # 只打印计划 JSON，不转码、不写文件
node cli/prepare.mjs --project project.json --progress  # NDJSON：preparing / rendering / finalizing + report
```

- 成片编码固定 8 bit `yuv420p`（ADR 0020），所以 10 bit 源视频在导出环节被拒。本命令把它转成
  `out/derived/<源文件名>.8bit.<扩展名>`：`libx264` / `crf 14` / `preset medium` / `-pix_fmt yuv420p`，
  音频 `-c:a copy`，只映射主视频与全部音轨（`-map 0:v:0 -map 0:a?`，ADR 0022 修订 1）——不映射 data /
  副视频流，否则 MP4 封装会失败。参数与出片错误里那条可照抄命令同源（`cli/prepare-plan.mjs`）。
- **派生物不是新的源**：`sourceVideo.path` 永不改动，只多一条 `prepared` 记录（路径、生成时的源时长、
  派生时长、色深、生成时间、所用命令）。校验时「合成源」= 记录新鲜就用派生物，否则回落源视频：
  新鲜 = 文件存在 + 可探测 + |记录的源时长 − 实测源时长| ≤ 1 s；过期或缺失只提示、不自动重转。
- 原子性：先写同目录临时文件，ffprobe 确认 `pix_fmt` 真为 `yuv420p`、时长差 ≤ 1 s、音轨存活后才
  `rename` 成目标文件并落记录；失败或取消只删本次临时文件，已有的派生物逐字节不变。
- HLG / PQ 传输或 BT.2020 原色属于 HDR，本命令**拒绝转换**（不做 tone mapping，转出来颜色会发灰），
  请先在外部完成色彩转换；BT.709 的 10 bit 高精度 SDR 可以安全降位深。已是 8 bit 时直接说明无需转码。
- 估时来自 ADR 0022 的基线（67k 帧 / 40–70 min / 6–10 GB），按实测时长与文件大小缩放；`--plan` 把它
  摊平成 JSON（动作、理由、派生物路径、秒数与字节数、可照抄命令），供界面确认弹窗直接使用。
- 退出码：`0` 成功（含无需转码与 `--plan`）、`2` 配置 / 计划错误、`3` 编码 / 验证 / 落记录失败、
  `4` 数据源缺失、`130` / `143` 表示被 `SIGINT` / `SIGTERM` 取消（128 + 信号，便于与失败区分）。

### 10. FTP 交付（成片交付，渲染之外的联网点）

编辑器的「发送到 FTP」面板是这一节的界面入口；直接调服务端时契约如下（统一错误形状
`{ok:false,errors:[...]}`）：

```
POST /api/transfer/browse  {host, port?, remoteDir?}
  → 200 {ok:true, dir, dirs:[...], files:[...]}   只读列目录，绝不新建
POST /api/transfer         {host, port?, remoteDir?, user?, password?}
  → 202 {ok:true, task:{status:'running', phase:'uploading', bytes:0, total,
                         out, file, remoteDir, startedAt}}
  → 409 {ok:false, errors:['没有可交付的成片：请先渲染…']}
  → 409 {ok:false, errors:['已有 FTP 交付任务正在进行…'], task}
GET  /api/transfer
  → 200 {ok:true, task:{status:'running'|'success'|'failure'|'canceled',
                         phase:'uploading'|'deleting'|'done',
                         bytes, total, finishedAt?, error?, out, file, remoteDir,
                         deletedLocal?, cancelRequestedAt?, canceledAt?}|null}
POST /api/transfer/cancel  → 200 {ok:true, task}   取消交付并返回当前任务快照
```

`status` 的终态明确区分 `success`、`failure` 与 `canceled`，失败时 `error` 给出可读原因；
`phase` 有 `uploading`（传送中）与 `deleting`（删除本地成片中）两个阶段，终态为 `done`，
为后续阶段留出扩展。成片只来自最近一次成功渲染任务的 `out`；
同名文件由 FTP 的 `STOR` 直接覆盖；服务端不创建远程目录。
是否删除本地成片由下面的「传送完自动删除」开关决定，**取消交付从不删除本地成片**。
凭据只在这一次连接的内存里，终态立即释放，任何错误文案都不含密码（ADR 0024）。

#### 传送完自动删除（默认关闭）

「成片交付（FTP）」面板的「传送完自动删除」开关（默认关闭）决定传送成功后是否删掉本地刚交付的那份成片：

- **不可逆**：勾选时界面给出明确提示；删除只作用于刚交付的那份成片，不碰源视频、派生物、预览图或监管记录。
- **只在交付成功后执行**：传送未成功、或中途取消（含 `deleting` 阶段取消）都不删本地成片。
- **删除失败单独报告**：FTP 上传成功（收到 226）但本地删除失败时，交付仍记为 `success`，
  `deletedLocal:false` 且 `error` 写明路径与原因，绝不谎报已删除、也不回滚已成功的传送。
- **仅会话内有效**：勾选状态只在当前会话内记忆，不写工程配置、不落盘，服务重启即清空。

## HUD 能力与编码

所有动态元素（距离数字、距离进度条、海拔当前位置、路线已完成段、天气卡上的日期 / 时钟 / 已用时间）
在**同一帧读取同一份运动指标快照**，帧号是唯一播放位置；契约见 ADR 0011。

- **路线**：已完成段亮绿 `#2ECC71`、未完成段低对比 `rgba(255,255,255,0.42)`、方向箭头红色 `#FF4D4F`；
  横竖屏共用同一组主题颜色。0.42 是成片验收的下限（`npm run accept:video` 要求路线在亮素材上也留下墨迹）。
- **进度**：距离条填充每帧按当前快照的距离现算，不再使用规划期比例；公里刻度只按真实 Lap 落点。
- **海拔剖面**：`progress.subcomponents.elevationProfile`，按累计距离定位的折线与当前位置标记，**默认关闭**；
  高度按卡片剩余空间自适应，上限 56 px：3 行给 33 px，4 行及以上给满 56 px，装不下（低于 24 px）报错而不是画一条线。
  开关在编辑器「组件」面板的子组件区，勾上会自动把 `rowSpan` 撑到最小行数（ADR 0018）。
- **卡上时间**（ADR 0017）：天气卡第一行是日期 + 时钟（`HH:MM:SS`），第三行是 `ELAPSED` 与已用时间，
  全部随帧号逐秒推进。日期与时钟 = 活动起始 UTC + 快照 `tMs` 后再转工程时区，跨午夜会翻页；
  已用时间只取 `tMs`，与时区无关。两者都绝不使用渲染机器的当前时间。
  时区只从 `project.timezone` 读（编辑器「素材」面板可改），不从经纬度推断。
- **编码预设**：`output.codec` + `output.crf` + `output.preset` 的组合。`crf` 取 0–51、默认 19，
  `preset` 用 FFmpeg 词表、默认 `medium`；默认仍是 `libx264` / `yuv420p`，不开放码率，也不引入
  `quality` 间接字段。编码基线实验（13 组、含 CRF19 控制组）的数据与阈值见
  `docs/encoding-baseline-report.md` 与 ADR 0010；**实验未改变默认配置**，如需调整须经用户审查。

## 退出码

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 2 | 配置 / 校验失败（含参数用法错误） |
| 3 | FFmpeg 失败（启动失败、非零退出、提前退出） |
| 4 | 数据源缺失（TCX 或源视频缺失 / 不可解析） |

## 测试与验收

```bash
npm test                     # node --test：单元 + 进程边界 + 端到端出片
npm run test:serial          # 同上，但逐文件串行跑；环境受限与代码失败分开统计，可断点续跑
npm run accept:video         # 两预设成片验收（缺成片会先出片）
npm run accept:video -- --check   # 只验收，不出片
npm run accept:golden        # 两预设 × Node / 浏览器 两端基准图比对
npm run golden:generate      # 重新生成基准图（改了绘制或字体版本后才需要）
npm run golden:browser       # 只跑浏览器侧基准图比对
```

- `npm test` 包含：共享绘制纯函数、布局与联合校验、TCX 解析与插值、CLI 退出码与报告文本、
  FFmpeg 参数与背压、`--dry-run` 字节数等式、进度通道（NDJSON 快照 / 0–99 钳制 / 文件生命周期）、
  编码参数与 13 组实验矩阵、2 s 端到端出片与 HUD 位置逐像素比对、两个预设的 Node 侧基准图比对。
- `npm run accept:video` 用 ffprobe 断言宽高 / `r_frame_rate=30/1` / `nb_frames=360` / `duration≈12`、
  `ffmpeg -v error -f null -` 可完整解码，并抽帧比对「源视频同刻帧 vs 成片帧」确认 HUD 只出现在
  组件矩形内。
- `npm run accept:golden` 的判据与阈值取 `tests/golden-compare.mjs`（ADR 0001 修订 1）：
  非文字区域全图 ≤1%、关键区域 ≤0.2%；文字区域判几何三项（≤1 px）、剖面相关 ≥0.98、L1 ≤0.05、
  墨量差 ≤20%、12× 粗降采样 ≤6%。**不要为了变绿调阈值**；升级 `@napi-rs/canvas`、Skia、Chrome
  或字体版本后必须重跑标定并审查基准图。
- 基准图的浏览器侧需要本机 Chrome；找不到时跳过（可用 `CHROME_PATH` 指定），Node 侧照常比对。
- `npm run test:serial` 是这台机器上的推荐跑法，解决两件 `npm test` 解决不了的事：
  ① 浏览器用例要独占机器，并发跑会互相拖进等待超时（出现「单跑全过、并发必挂」的假失败）；
  ② 沙箱的文件删除守卫按轮累计计数（阈值 50 个文件），而单个 `out/render-task-*` 就可能超过这个数，
  所以全套在任意一轮里都跑不完。运行器把这类失败标成 `⚠ 环境受限` 而不是 `✖ 失败`，
  退出码 0/1/2 分别表示「全过 / 有代码失败 / 只有环境受限」，并给出 `--from` 断点续跑命令。

## 明确不做（首版）

以下能力**不在首版范围**，也不打算用「临时脚本」偷偷补上（ADR 0006）：

- 断点续跑（中断后只能重跑）
- PTS 精确校验
- 把编码器吞吐量对比做成产品能力（spec #19 的一次性基线实验见 ADR 0010，不改变首版范围）
- GPU 加速
- AI 跑者追踪
- 自动裁剪构图
- 实时视频预览
- 任何 scale / crop / pad：源视频画幅必须与画布预设一致，不一致就拒绝导出
- FIT / GPX 输入（首版只有 TCX）
- 自定义预设编辑 UI（只有两个内置画布预设）
- 多项目管理（一份 `project.json` 一个项目；画幅不同就复制一份配置）
- 组件自由拖拽与像素级微调（只有整数格位 + 四角锚点）

时间轴同步仍是硬性要求：固定 FPS、视频与 HUD 同一输出时间轴、帧数与时长对齐、
`alignmentOffsetMs` 生效、渲染耗时不影响运动数据时间；同一帧的动态 HUD 元素共用一份运动指标快照
（ADR 0011）。

## 归档

`archive/marathon-hud-demo/` 是迁移前的参考实现，已被 `cli/` + `shared/` + `data/` 取代，
只保留作历史参考（管道拓扑与背压的验证过程），不参与构建与测试。原因见 `archive/README.md`。
