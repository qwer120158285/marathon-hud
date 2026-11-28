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
- `runId`、`pgid`：本次任务的服务端 id 与渲染 CLI 的进程组 id（取消、诊断与落盘记录都用它定位）；
- 取消相关：`cancelRequestedAt`（收到取消请求的时刻，此时 status 仍是 `running`）、`canceledAt`（确认退出并清理完成后的终态时刻）；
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

## 抽帧预览任务（#42）

抽帧预览是正式渲染之外的另一种轻量任务：只对用户指定的帧调用同一共享 HUD 核心，再走同一 FFmpeg 合成规则输出 PNG；不写正式成片、不产生临时成片、不触发原子替换。它与正式渲染共用「同一时刻只跑一个任务」的槽位，但任务快照、产物与失败互不影响。

- **接口**：`POST /api/preview`（`{project, preset?, frames?}`）返回 `202 {ok:true, task}`；`GET /api/preview` 返回当前 / 最近一次预览任务，无任务时 `task:null`。`preset` 缺省用工程 `targetPresets` 的唯一项，多项时必须指定；`frames` 缺省 7，必须是正整数。
- **单例互斥**：渲染在跑时 `POST /api/preview` 返回 409；预览在跑时新的预览或 `POST /api/render` 也返回 409。不排队；忙检查与占用发生在解析请求体之后、任何校验之前，校验被拒会归还槽位。
- **帧号定义**：首帧 `0` 与尾帧 `totalFrames-1` 必选，中间按视频时间均匀分布；总数不足时不重复。定位与正式渲染使用同一帧定义——`[0:v]fps=<fps>` 之后按 `select=eq(n\,<frame>)` 取帧，禁止 `-ss` 近似 seek。每帧单独调用一次 FFmpeg，只处理指定帧，不做完整编码。
- **产物**：默认目录 `out/preview/<UTC 时间戳>/`（相对 `project.json` 所在目录），每帧一张 `frame-<6 位补零>.png`，外加 `manifest.json`：`{version, generatedAt, project, preset, fps, totalFrames, frames:[{frameIndex,timeSec,path}]}`，`timeSec = frameIndex / fps`。图片由受路径守卫的 `GET /api/preview/image?path=<相对仓库根>` 读取，不把仓库根变成静态可读目录。
- **无暂停 / 取消**：预览只处理少量指定帧，不提供暂停或取消入口；它以 `--supervised` 随服务进程组存活，服务被强杀时由 CLI 的父进程看门狗整组退出。
- **失败隔离**：预览任务只写自己的 `previewTask` 快照。预览失败不会覆盖、清空或改动 `GET /api/render` 的最近一次正式任务报告与成片；正式渲染的临时成片 / 原子替换记录也完全不受预览影响（预览不写监管记录）。
- **只读已保存配置**：预览只读 `project.json`；抽帧数量只作本次请求参数，不写入配置。编辑器在 `state.dirty` 时禁用触发并提示先保存。

## 暂停（尚未实现）

暂停接口与 `paused` 状态都还没实现，留给后续票。**已验证底层挂起且产品门槛通过**（`docs/pause-validation-product.md`）：服务端记录的 PGID 与 CLI 一致、整组 STOP/RUN、10 s 无进度不被判失败、恢复后成片与对照逐字节相同。**产品接口（HTTP 暂停 / 恢复、`paused` 状态机、多标签幂等、信号确认后才改状态）见票 08，尚未实现、尚未验收**。实现时必须「确认组内全员 STOP / RUN 后才改状态」，暂停中取消先 `SIGCONT` 再 `SIGTERM`（要求见该报告第 8 节）。

## 受管启动（进程组前提）

服务以 `spawn(process.execPath, [cli/render.mjs, '--progress', '--supervised', …], { detached: true, shell: false })` 启动 CLI：CLI 自建进程组（`pid === pgid`），FFmpeg 继承同组。`--supervised` 做两件事：先等 stdin 的一行启动信号（服务写完监管记录才放行，因此「记录先于第一帧」是硬保证；服务在放行前死掉时 stdin EOF，CLI 什么都不做就退出），随后每 200 ms 检查父进程存活，父进程消失即 `SIGKILL` 整组。不传 `--supervised` 时 CLI 行为与以前完全一致。

## 启动对账

服务在处理**第一个** `POST /api/render` 之前完成一次对账（幂等，只跑一次）：扫 `out/.render-state/runs/*.json`，跳过终态记录与「服务进程仍存活」的记录；对仍在的进程组做三重身份核对（组长 pid 存活且 `pid === pgid`、组长启动时刻与记录相差 ≤ 3 s、组长命令行包含记录里的 `commandMatch`），全部通过才 `SIGKILL` 整组；确认整组消失后才删记录里的临时文件。核对不通过或组杀不掉 → 记录写 `cleanup-failed` 并保留现场，绝不误杀、绝不谎报。实现见 `editor/render-reconcile.mjs` 与 `editor/proc-inspect.mjs`（`ps` 取不到身份时退回 macOS libproc；两条都拿不到就按 §5 第 5 步退化为不杀）。


## 后果与验收

- `cli/progress.mjs` 是唯一的协议发射端；`editor/render-progress.mjs` 是唯一的消费端（纯函数，一行进、快照出），服务端只负责拼接行与落定终态。
- 服务端以 `spawn(..., { shell: false })` 的参数数组追加 `--progress`；stdout 按换行切分，跨 chunk 的半行留在缓冲区，进程结束时再尝试消费剩余部分。
- 验收覆盖：纯解析模块单测（正常序列、非法 JSON、未知 type、重复 / 乱序帧、缺字段、空行、`totalFrames` 变化）；HTTP 接缝（运行中阶段与进度、单调不减、409 复用同一任务、成功 100% 与报告、失败不为 100、新连接 / 刷新恢复）；浏览器冒烟（准备阶段无 `%`、渲染阶段有真实百分比、成功显示 100%）。
