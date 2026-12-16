# FTP 交付与中间产物清理：落地清单

设计决策见 `docs/adr/0023-ftp-delivery-and-network-boundary.md` 与
`docs/adr/0024-ftp-dependency-and-credentials.md`；领域词汇见 `GLOSSARY.md`
的「成片交付 / FTP 传送 / 自动删除 / 中间产物」。本文件只列实现改动，不重复论证。

本轮交付两个能力，都是渲染**之后**的独立动作，不改渲染链路、不动 CLI：

1. **清理中间产物**：删 `out/preview/<UTC>/`（抽帧预览图与 manifest）+ `out/derived/`
   下的 8 bit 派生物。成片与监管记录 `out/.render-state/runs/*.json` 都不动。
2. **FTP 交付**：把当前渲染成功的成片发到使用者指定的 FTP 服务器；带「传送成功后
   自动删除本地成片」开关（默认关）。

## 依赖

- `package.json`：新增 `basic-ftp`。这是 ADR 0006 冻结依赖表的一次明确修订（ADR 0024）。

## 服务端 `editor/serve.mjs`

新增两组 HTTP 端点，沿用统一错误形状 `{ok:false,errors:[...]}` 与 403 越权口径：

```
POST /api/cleanup
  → 202 {ok:true, result:{preview:..., derived:...}}   清理中间产物，返回删了哪些
  只删 out/preview 与 out/derived 下的内容，路径规范化后必须落在仓库根内；
  成片、project.json、监管记录一律不碰；删除失败逐条报路径与原因，不谎报成功。

POST /api/transfer                 {host, port?, user?, password?, remoteDir?, autoDelete?}
  → 202 {ok:true, task:{status, ...}}   启动 FTP 交付任务
GET  /api/transfer
  → {ok:true, task:{status, phase, bytes, total, finishedAt, error?, deletedLocal?}}
POST /api/transfer/cancel
  → 200 {ok:true, task}   中止上传、删服务器端半成品、保留本地成片；task 为当前任务快照
```

- **成片来源**：`task.out`（最近一次成功渲染的成片），与渲染 / 预览共用同一份任务状态的
  只读快照；没有成功成片时返回 409 并提示先渲染。不扫描目录猜文件。
- **单例**：FTP 交付有自己的任务槽，不占用渲染 / 预览槽；同一时刻只允许一个交付，后到 409。
- **凭据**：本次连接的 host / port / user / password 只存服务端内存；任务终态后释放；
  任何日志、错误与监管记录都不得写密码字段（ADR 0024）。
- **目标目录**：`remoteDir` 只读浏览、可选已有目录；同名文件直接覆盖，发送前在界面提示。
- **删除结果分离**：`phase` 区分 `uploading` / `deleting` / `done`；上传成功（226）记为交付成功，
  删除失败单独放进 `error` / `deletedLocal:false`，不回滚、不谎报（ADR 0023）。
- **取消**：断连、删服务器端半成品、`autoDelete` 一律不执行、本地成片保留。

### 新增模块（建议从 serve.mjs 拆出，与 render-pause / output-file 同级）

- `editor/ftp-transfer.mjs`：连接、列目录（`LIST`/`MLSD`）、上传、取消、半成品清理；
  对 `basic-ftp` 的 Promise API 做薄封装，错误归一成项目错误形状。
- `editor/cleanup.mjs`：中间产物清理，路径守卫复用 `editor/` 现有的授权根校验，
  只删白名单目录，逐条返回删除结果。

## 前端

- `editor/index.html`：在渲染面板的成片区（`render-report` 附近，约 232 行）加「清理中间产物」
  与「发送到 FTP」两个按钮；FTP 面板即前述原型：服务器 IP + 端口、用户名 / 密码 +
  匿名开关、远程目录树（只读）、自动删除复选框（默认关、勾选出不可逆提示）、发送 / 取消、
  状态与终态反馈。
- `editor/editor.js`：登记新 DOM（`ui` _map 约 82–99 行），接 `/api/cleanup` 与
  `/api/transfer*`；复用现有任务轮询模式（`refreshRenderTask` 一带，约 1154–1329 行）。
  自动删除勾选状态存在 `state`，只在会话内有效、不写 `project.json`。
- `editor/editor.css`：面板与目录树样式，沿用渲染面板的卡片风格（约 413–520 行）。

## 测试

- `tests/ftp-transfer.test.mjs`：成功（含匿名 / 带密码两种）、同名覆盖、取消、上传成功但删除失败
  四条路径；凭据不出现在任何日志 / 错误里。用本地假 FTP 服务，不连外网。
- `tests/cleanup.test.mjs`：只删预览 + 派生物，成片与监管记录保留；越权路径 403；
  删除失败逐条上报。
- `tests/editor-browser.test.mjs`：面板冒烟——展开、切匿名、勾自动删除出提示、发送按钮走通。

## 文档

- `README.md`：编辑器用法补「清理中间产物」「FTP 交付」两节；明确渲染期仍离线，
  天气快照与 FTP 是仅有的两个联网点且都不参与渲染。
- `docs/adr/0006-v1-scope-freeze.md`：技术选型表加一行脚注，指向 ADR 0024 的依赖修订。
- 本轮改动不碰 `cli/`、`shared/`、`data/` 与 `project.json`。
