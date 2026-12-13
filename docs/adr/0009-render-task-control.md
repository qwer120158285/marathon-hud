---
status: accepted
---

# 渲染任务控制与真实进度：NDJSON 进度协议 + 服务端唯一事实来源

渲染面板从「三态」升级为任务状态区。CLI 在 `--progress` 下用 stdout 逐行发**纯 NDJSON** 事件（阶段、逐帧进度、最终报告），编辑器服务按行消费并维护一份进程内任务状态；HTTP 接口与页面只展示服务端算出的阶段与真实百分比。准备与收尾没有帧进度，就只显示阶段名与已用时间；只有成片检查与落定全部通过、任务成功后才到 100%。

本 ADR 与 ADR-0006 修订 2 一致：解禁结构化进度与任务控制，但**仍不排队、不引入任务 ID**，单例任务忙时后到请求 409。

## 进度协议

`node cli/render.mjs --progress` 时，stdout 每行一个 UTF-8 JSON，无前缀、无缩进；普通日志与提示全部走 stderr。不传 `--progress` 时 stdout 仍只有最终文本报告，行为与旧版逐字一致。

| 事件 | 结构 | 语义 |
| --- | --- | --- |
| 阶段 | `{"version":1,"type":"stage","stage":"preparing"\|"rendering"\|"finalizing"}` | 进入阶段时发一次；同一阶段重复进入不再发；事件另带 `at`（毫秒时间戳，仅供诊断） |
| 进度 | `{"version":1,"type":"progress","frame":<0 起>,"totalFrames":<n>}` | 每个已交给 sink 的帧发一次；帧号连续、单调递增 |
| 报告 | `{"version":1,"type":"report","text":"<最终文本报告原文>"}` | 成功时一次；正文与不带 `--progress` 时的 stdout 报告逐字一致 |

失败时 CLI **不发** `report` 事件：错误全文只走 stderr，退出码不变。这样 stdout 不会出现半条 JSON，也不会出现第二处错误文本需要与 stderr 对齐。

**阶段边界**：`preparing` = Schema / 联合校验 / ffprobe 探测 / 字体与静态层；`rendering` = 帧循环；`finalizing` = 合成器退出、成片检查、报告落定。只有 `rendering` 有真实百分比。

## 任务状态与字段

`GET /api/render`（以及 `POST /api/render` 的 202 响应与 409 响应里的 `task`）返回同一份任务对象：

- `status: "running" | "success" | "failure" | "canceled"`；
- `stage: "preparing" | "rendering" | "finalizing"`，新任务从 `preparing` 起步；
- `progress: { frame: number|null, totalFrames: number|null, percent: number|null }`；
- `startedAt`、`finishedAt`（进行中为 `undefined`）、`exitCode`、`report`、失败时的 `error`；
- `pgid`：渲染 CLI 的进程组 id（取消、暂停、诊断与落盘记录都用它定位）；
- `runId` **不在**对外快照里：它只用于落盘记录名与内部 run 句柄对账，规格 Out of Scope 明确不引入任务 ID；
- 取消相关：`cancelRequestedAt`（收到取消请求的时刻，此时 status 仍是 `running`）、`canceledAt`（确认退出并清理完成后的终态时刻）；
- 暂停相关：`paused`（服务端确认整组已停止后才为 `true`）、`pausedAt`、`resumedAt`（见「暂停与恢复」一节）；
- 终态快照：`lastProgress`（最后一帧进度副本）、`logs`（stderr 尾部，取消与失败时用来解释「为什么停的」）。

状态机：`running → success | failure | canceled`。任务结束后的报告与退出码保留到下一次启动；服务重启即清空（状态只在进程内存里），但监管记录留在 `out/.render-state/runs/` 供对账。

## 进度单调与 100% 条件

1. `frame` 只在**大于**已记录帧号时更新；重复帧、乱序帧、非法 JSON、未知 `type`、未知/回退阶段、缺字段或字段类型不对的行**只忽略该行**，不改任务状态、不抛错。
2. `totalFrames` 变化时以最后一次合法值为准，但百分比**只增不减**。
3. `rendering` 阶段 `percent = floor(frame / totalFrames × 100)`，并**封顶 99**。
4. 非 `rendering` 阶段可以保留最后已知的 `progress`，但前端不得把阶段换算成百分比：准备 / 收尾只显示阶段名与已用时间。
5. 只有任务成功、成片检查与落定完成后，服务端才把 `percent` 置为 `100`；失败任务保持最后已知值（通常为 `null` 或 ≤ 99）。

## 服务端为唯一事实来源

编辑器不在浏览器里推算进度：启动后立即显示 `POST` 返回的任务快照，随后每 1 s `GET /api/render`，刷新、重开标签、第二个标签都读同一份服务端内存状态。已有 `running` 任务时新的 `POST` 在解析 JSON 之后、任何校验之前直接 **409** 并带回当前任务，不排队、不占用新槽位。任务只存在于服务进程内存，重启后 `GET` 返回 `task: null`。

## 取消

`POST /api/render/cancel`（无请求体）是唯一的取消入口，幂等；进程组形态、落盘记录与「确认消失才删文件」的守卫见 ADR-0008 与 `docs/service-supervision.md`。

**状态机**在 `running → success | failure` 之外增加 `running → canceled`，且 `canceled` 只有一个入口条件：

```
running --(用户取消)--> running（已记 cancelRequestedAt，仍在跑）
                        --SIGTERM(-pgid) --等 ≤ 3 s--> 
                        --(仍在) SIGKILL(-pgid) --等 ≤ 2 s-->
                        --确认 kill(-pgid, 0) 失败--> 删本次临时成片 --> canceled
```

- **信号顺序**：先 `SIGTERM` 整组（CLI 有机会中止 FFmpeg、删临时成片），3 s 内整组没消失才 `SIGKILL` 整组，再等 2 s；两次等待都用 `kill(-pgid, 0)` 轮询确认，不看 CLI 的退出码自述。
- **终态条件**：只有「整组确认退出 + 临时产物清理完成」之后才置 `canceled`，同时写 `canceledAt`、`finishedAt`，并把 `progress` 停在取消那一刻的值（绝不补到 100）。`lastProgress` 保留最后一帧快照，`logs` 保留 stderr 尾部。
- **清理失败 / 杀不掉不谎报**：进程组在两次等待后仍存在，或临时文件删不掉（例如路径被目录占用），任务进 `failure`，`error` 写明「渲染进程已终止，但临时产物清理失败：…」或「…仍未退出，需人工处理」，并保留现场（临时产物、记录文件、最后进度、日志）。记录相应写 `cleanup-failed`，不写 `aborted`。
- **幂等**：任务不存在、已终态、取消已在进行中，一律 `200` + 当前快照，**不投递任何信号、不推进状态**；`canceledAt` 与最后进度不因重复点击而变化。
- **已有成片一个字节都不动**：取消只删本次临时成片（`.<目标名>.partial-<pid>`，与目标同目录），目标成片只在 CLI 正常完成并 `rename` 时才被替换。清理函数在「临时路径 == 目标路径」时直接拒绝。
- **独占槽位**：`canceled` / `failure` 都是终态，取消完成后即可接受新的 `POST /api/render`，不排队。

落盘记录与任务状态的对应关系：`canceled → aborted`、清理失败 → `cleanup-failed`、正常完成 → `finished`、其他失败 → `failed`。记录文件保留在 `out/.render-state/runs/`，供事后核对进程组与临时文件名。

## 暂停与恢复

**门槛验证见 `docs/pause-validation-product.md`**（#37）：真实链路 `editor/serve.mjs → detached CLI → FFmpeg` 下整组 `SIGSTOP` / `SIGCONT` 能让渲染真正停住并原样继续，三次暂停恢复后的成片与不暂停对照整文件同 SHA-256，暂停期间进度停滞不被判失败。因此本轮提供**真暂停**，不提供「伪暂停」（不退出进程、不落半成品、不续跑）。

### 接口与字段

- `POST /api/render/pause`、`POST /api/render/resume`，均无请求体；只允许 `POST`（其他方法 405）。
- 任务对象新增：`paused: boolean`（新任务从 `false` 起步，终态恒 `false`）、`pausedAt`、`resumedAt`（ISO 8601，历史事实，恢复 / 取消后不清空）。`GET /api/render`、`POST /api/render` 的 202 / 409 快照与暂停 / 恢复响应同形。
- 暂停不改变 `status` 与 `stage`：暂停中的任务仍是 `running` / `rendering`，`progress` 停在冻结帧；不新增任务状态。

### 信号与确认（为什么不能只看 HTTP 200）

1. **暂停**：`SIGSTOP(-pgid)` → 轮询进程组状态，确认**组内全部存活成员都处于停止态** → 才置 `paused = true`、`pausedAt`。上限 1 s，探测用 `editor/proc-inspect.mjs` 的 `inspectGroupStates`（`ps` 取 `stat`，受限环境退回 libproc 的 `pbi_status`）。**不看** `kill(-pgid, 0)`：被 `SIGSTOP` 的进程同样「存活」。
2. **恢复**：`SIGCONT(-pgid)` → 确认组内没有成员仍处于停止态 → 才清 `paused`、记 `resumedAt`；组已经消失视为已恢复（没有什么还在停着）。
3. **确认失败不改状态**：返回 `500` + `{ ok: false, errors: [...], task }`，`task` 保持调用前的事实（未暂停 / 仍暂停）。暂停确认失败时会**尽量回滚**一次 `SIGCONT`，避免出现「任务说没暂停、进程却停着」的僵局；恢复确认失败则保留 `paused = true`，绝不谎报已恢复。
4. **僵尸不算未停下**：组里只剩僵尸进程时它不会再执行任何指令，也不响应 `SIGCONT`；暂停判定忽略僵尸，但组里一个存活成员都没有时判失败（没有可暂停的东西）。

### 幂等与并发

- 没有任务、任务非 `running`、`cancelRequestedAt` 已存在、或已处于目标状态：一律 `200` + 当前快照，**不投递任何信号、不推进状态**；`pausedAt` / `resumedAt` 不因重复调用变化。
- 同一任务的暂停 / 恢复请求在服务端**串行执行**（队列挂在进程组句柄上）：多标签同时点「暂停」只有一个请求真正发 `SIGSTOP`，后到者在队列里读到「已暂停」就只回快照。并发行为以服务端单例状态收敛，界面不做乐观更新。

### 暂停中取消

取消流程在 `SIGTERM` 之前**先 `SIGCONT` 整组**：停在 `T` 状态的进程只会把 `SIGTERM` 挂着，直到被恢复才处理；不先唤醒，现有取消流程必然白等 3 s 再升级 `SIGKILL`，丢掉 CLI 优雅清理临时文件的机会。唤醒是尽力而为（确认窗口 500 ms，等不到也照常继续取消），取消的信号顺序、终态条件与清理守卫不变；落盘记录在 `cancel.resumedFromPause` / `cancel.forcedKill` 里留下证据。

### 内存态与异常路径

- 暂停状态只在服务进程内存里，**服务重启即清空**（重启后本来也没有任务，`GET` 返回 `task: null`）。
- 暂停中服务被 `SIGKILL`：CLI 的父进程存活看门狗也在组内被停，无法及时自尽；这一步交给启动对账（`SIGKILL` 对停止态进程有效），记录保持 `running` 直到对账处理（ADR-0008）。
- **优雅关闭先释放暂停**：`close()` 在关监听之前对暂停中的组发 `SIGCONT`（幂等，未暂停时是空操作），让 CLI 按既有路径（看门狗发现父进程消失 / 渲染自然完成）收尾，不把组永久留在停止态。
- **没有「进度超时」判定**：任务状态只由 CLI 进程 `close`、取消流程或暂停 / 恢复接口改变；`editor/render-progress.mjs` 是纯函数、不读时间，因此暂停期间进度停滞不会被解释成失败。

### 界面

渲染面板运行中出现「暂停渲染 / 恢复渲染」按钮（同一个按钮，文案由服务端 `paused` 决定；取消中禁用）。暂停中状态区显示「已暂停（可恢复）、暂停于 HH:MM:SS、停在 N%」，恢复后回到阶段与百分比。界面不自行推断暂停成功。

## 抽帧预览任务（#42）

抽帧预览是正式渲染之外的另一种轻量任务：只对用户指定的帧调用同一共享 HUD 核心，再走同一 FFmpeg 合成规则输出 PNG；不写正式成片、不产生临时成片、不触发原子替换。它与正式渲染共用「同一时刻只跑一个任务」的槽位，但任务快照、产物与失败互不影响。

- **接口**：`POST /api/preview`（`{project, preset?, frames?}`）返回 `202 {ok:true, task}`；`GET /api/preview` 返回当前 / 最近一次预览任务，无任务时 `task:null`。`preset` 缺省用工程 `targetPresets` 的唯一项，多项时必须指定；`frames` 缺省 7，必须是正整数。
- **单例互斥**：渲染在跑时 `POST /api/preview` 返回 409；预览在跑时新的预览或 `POST /api/render` 也返回 409。不排队；忙检查与占用发生在解析请求体之后、任何校验之前，校验被拒会归还槽位。
- **帧号定义**：首帧 `0` 与尾帧 `totalFrames-1` 必选，中间按视频时间均匀分布；总数不足时不重复。定位与正式渲染使用同一帧定义——`[0:v]fps=<fps>` 之后按 `select=eq(n\,<frame>)` 取帧，禁止 `-ss` 近似 seek。每帧单独调用一次 FFmpeg，只处理指定帧，不做完整编码。
- **产物**：默认目录 `out/preview/<UTC 时间戳>/`（相对 `project.json` 所在目录），每帧一张 `frame-<6 位补零>.png`，外加 `manifest.json`：`{version, generatedAt, project, preset, fps, totalFrames, frames:[{frameIndex,timeSec,path}]}`，`timeSec = frameIndex / fps`。图片由受路径守卫的 `GET /api/preview/image?path=<相对仓库根>` 读取，不把仓库根变成静态可读目录。
- **逐帧进度与活动流（见 ADR-0013）**：预览仍只发阶段事件，但每张图写完后额外发一条 `preview-frame` 事件（记第几张 / 总张数 / 对应视频帧号与时间点），**不复用** `progress` 类型，以免把「第 3 张预览图」误读成「视频第 3 帧」。服务端把这些阶段切换、逐张完成与终态投影成有上限的「预览活动流」存进 `previewTask.events`，与任务快照同源、刷新可恢复；缩略图也随每张完成逐个出现。
- **无暂停 / 取消**：预览只处理少量指定帧，不提供暂停或取消入口；它以 `--supervised` 随服务进程组存活，服务被强杀时由 CLI 的父进程看门狗整组退出。预览任务快照因此不出现 `paused` / `cancelRequestedAt` / `lastProgress`，也无需写监管记录（没有临时成片可清理，帧数是常量级、没有「停在半路」的业务意义）。
- **共用受监管骨架**：行缓冲解析、进度落进任务、退出事实与失败终态拼装都在 `editor/supervised-task.mjs`（`createLineBuffer` / `applyProgressToTask` / `captureExitFacts` / `absorbFailureOutput` / `settleFailure`），两个 launch 只在「任务字段、记录字段、终态能力」上有差异。取消进行中的分支两端形状相同：预览永远不会设置 `cancelRequestedAt`，因此该分支在预览里不可达，但保留同一形状以防两份 settle 再分叉。
- **失败隔离**：预览任务只写自己的 `previewTask` 快照。预览失败不会覆盖、清空或改动 `GET /api/render` 的最近一次正式任务报告与成片；正式渲染的临时成片 / 原子替换记录也完全不受预览影响（预览不写监管记录）。
- **只读已保存配置**：预览只读 `project.json`；抽帧数量只作本次请求参数，不写入配置。编辑器在 `state.dirty` 时禁用触发并提示先保存。

## 受管启动（进程组前提）

服务以 `spawn(process.execPath, [cli/render.mjs, '--progress', '--supervised', …], { detached: true, shell: false })` 启动 CLI：CLI 自建进程组（`pid === pgid`），FFmpeg 继承同组。`--supervised` 做两件事：先等 stdin 的一行启动信号（服务写完监管记录才放行，因此「记录先于第一帧」是硬保证；服务在放行前死掉时 stdin EOF，CLI 什么都不做就退出），随后每 200 ms 检查父进程存活，父进程消失即 `SIGKILL` 整组。不传 `--supervised` 时 CLI 行为与以前完全一致。

## 启动对账

服务在处理**第一个** `POST /api/render` 之前完成一次对账（幂等，只跑一次）：扫 `out/.render-state/runs/*.json`，跳过终态记录与「服务进程仍存活」的记录；对仍在的进程组做三重身份核对（组长 pid 存活且 `pid === pgid`、组长启动时刻与记录相差 ≤ 3 s、组长命令行包含记录里的 `commandMatch`），全部通过才 `SIGKILL` 整组；确认整组消失后才删记录里的临时文件。核对不通过或组杀不掉 → 记录写 `cleanup-failed` 并保留现场，绝不误杀、绝不谎报。实现见 `editor/render-reconcile.mjs` 与 `editor/proc-inspect.mjs`（`ps` 取不到身份时退回 macOS libproc；两条都拿不到就按 §5 第 5 步退化为不杀）。


## 后果与验收

- `cli/progress.mjs` 是唯一的协议发射端；`editor/render-progress.mjs` 是唯一的消费端（纯函数，一行进、快照出），服务端只负责拼接行与落定终态。
- 服务端以 `spawn(..., { shell: false })` 的参数数组追加 `--progress`；stdout 按换行切分，跨 chunk 的半行留在缓冲区，进程结束时再尝试消费剩余部分。
- 验收覆盖：纯解析模块单测（正常序列、非法 JSON、未知 type、重复 / 乱序帧、缺字段、空行、`totalFrames` 变化）；HTTP 接缝（运行中阶段与进度、单调不减、409 复用同一任务、成功 100% 与报告、失败不为 100、新连接 / 刷新恢复）；浏览器冒烟（准备阶段无 `%`、渲染阶段有真实百分比、成功显示 100%）。
- 暂停 / 恢复验收覆盖：控制面单测（确认后才改状态、确认失败不改状态并回滚、幂等、并发只投递一次信号、组状态解析）；HTTP 接缝（暂停期间帧号零前进且不被判失败、恢复从原帧接续、重复点击 `pausedAt` / `resumedAt` 不变、多次暂停恢复后的成片与不暂停对照同规格同 SHA-256、暂停中取消不退化成 `SIGKILL`、无任务 / 终态时只回快照）；浏览器冒烟（按钮文案随服务端 `paused` 变化、暂停期间百分比冻结、恢复后成功）。
