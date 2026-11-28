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

- `status: "running" | "success" | "failure"`（取消见票 06）；
- `stage: "preparing" | "rendering" | "finalizing"`，新任务从 `preparing` 起步；
- `progress: { frame: number|null, totalFrames: number|null, percent: number|null }`；
- `startedAt`、`finishedAt`（进行中为 `undefined`）、`exitCode`、`report`、失败时的 `error`。

状态机只有一条主路径：`running → success | failure`。任务结束后的报告与退出码保留到下一次启动；服务重启即清空（状态只在进程内存里）。

## 进度单调与 100% 条件

1. `frame` 只在**大于**已记录帧号时更新；重复帧、乱序帧、非法 JSON、未知 `type`、未知/回退阶段、缺字段或字段类型不对的行**只忽略该行**，不改任务状态、不抛错。
2. `totalFrames` 变化时以最后一次合法值为准，但百分比**只增不减**。
3. `rendering` 阶段 `percent = floor(frame / totalFrames × 100)`，并**封顶 99**。
4. 非 `rendering` 阶段可以保留最后已知的 `progress`，但前端不得把阶段换算成百分比：准备 / 收尾只显示阶段名与已用时间。
5. 只有任务成功、成片检查与落定完成后，服务端才把 `percent` 置为 `100`；失败任务保持最后已知值（通常为 `null` 或 ≤ 99）。

## 服务端为唯一事实来源

编辑器不在浏览器里推算进度：启动后立即显示 `POST` 返回的任务快照，随后每 1 s `GET /api/render`，刷新、重开标签、第二个标签都读同一份服务端内存状态。已有 `running` 任务时新的 `POST` 在解析 JSON 之后、任何校验之前直接 **409** 并带回当前任务，不排队、不占用新槽位。任务只存在于服务进程内存，重启后 `GET` 返回 `task: null`。

## 取消（占位，尚未实现）

本节只记录方向，**没有对应实现**（本票未做取消）。计划中取消走 `POST /api/render/cancel`，幂等；进程组监管与临时产物清理见 ADR-0008。终态 `canceled`、杀进程组与「永不误删已有成片」的细节**由票 06 落地并补充**；在那之前 `status` 不会出现 `canceled`。

## 后果与验收

- `cli/progress.mjs` 是唯一的协议发射端；`editor/render-progress.mjs` 是唯一的消费端（纯函数，一行进、快照出），服务端只负责拼接行与落定终态。
- 服务端以 `spawn(..., { shell: false })` 的参数数组追加 `--progress`；stdout 按换行切分，跨 chunk 的半行留在缓冲区，进程结束时再尝试消费剩余部分。
- 验收覆盖：纯解析模块单测（正常序列、非法 JSON、未知 type、重复 / 乱序帧、缺字段、空行、`totalFrames` 变化）；HTTP 接缝（运行中阶段与进度、单调不减、409 复用同一任务、成功 100% 与报告、失败不为 100、新连接 / 刷新恢复）；浏览器冒烟（准备阶段无 `%`、渲染阶段有真实百分比、成功显示 100%）。
