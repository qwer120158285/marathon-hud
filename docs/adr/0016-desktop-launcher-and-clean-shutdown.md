---
status: accepted
---

# 桌面图标启动与干净退出

编辑器一直靠 `npm run editor` 启动：要记命令、要留一个终端窗口、退出靠 `Ctrl+C`。对一个单人本地工具，
这层门槛没有换来任何东西。更麻烦的是「退出」本身没有契约：渲染与预览都是以 `detached: true` 起在
独立进程组里的 CLI，直接关终端或 `kill` 服务，子进程只能靠各自的父进程看门狗（`--supervised`）自保，
页面也没有任何「已经停了」的反馈。

## 决策

1. **`马拉松 HUD.app` 是构建产物，不入库。** `npm run app` 调 `scripts/build-app.mjs`，用系统自带的
   `iconutil` 组装最小目录束：`Info.plist` + `MacOS/launch` + `AppIcon.icns`。图标由
   `scripts/app-icon.mjs` 用仓库已有的 `@napi-rs/canvas` 逐尺寸绘制（`scripts/build-app.mjs` 里列了
   iconutil 要求的十个槽位），不引入打包器、不新增依赖。
2. **启动脚本 `exec` 成 node，中间不留 shell。** 程序坞退出与 `SIGTERM` 因此打在同一个 pid 上，
   不会出现「窗口关了进程还在」的半死状态。Finder 启动时 `PATH` 只有 `/usr/bin:/bin`，所以 node
   由脚本显式定位，顺序为 nvm → Homebrew → `/usr/local` → volta → `~/.local`。
3. **必须跳过宿主自带的受管 node。** WorkBuddy 这类宿主会把 `fs` 挂到自己的 broker 通道上
   （`NODE_OPTIONS=--require .../node-language-shim.cjs`）。离开宿主会话后 `createReadStream`
   会同步抛「execution attempt 不存在或已关闭」：`/api/ping` 正常、页面整片空白，极难排查。
   启动脚本做两件事：`unset NODE_OPTIONS NODE_REPL_EXTERNAL_MODULE`，并在候选列表里跳过
   `.workbuddy/` 与 `WorkBuddy.app` 下的 node；`scripts/app-launch.mjs` 再用一次
   `createReadStream` 自检，失败就直接报清楚原因而不是让用户对着白屏猜。
4. **单实例靠端口上的自报身份**：新增 `GET /api/ping` 返回 `{app:'marathon-hud', pid, port, root}`。
   启动器先问 8787，命中就直接开浏览器退出；不是本程序则依次试 8788…，连续 10 个都不可用才报错。
   不复用 pid 文件——进程被 `SIGKILL` 后残留的 pid 文件比没有更糟。
5. **退出走一个新端点，且只做一件事**：`POST /api/shutdown` 必须带 `x-editor-command: shutdown`
   请求头（自定义头不在浏览器的「简单请求」集合内，本站不返回 CORS 头，跨站请求会在预检被拦下），
   回 `202` 后发 `shutdown-requested` 事件。**服务端不自己 `process.exit`**：`createEditorServer`
   被测试直接引入，退出码属于调用方（CLI 入口或启动器）。
6. **`server.shutdown()` 的三条顺序约束**：先把暂停中的渲染组 `SIGCONT` 唤醒（停在 `T` 状态的进程
   只会把 `SIGTERM` 挂进队列），再按 `-pgid` 终止渲染与预览（`detached` 起的组才能连 FFmpeg 一起收走），
   最后关监听——页面每 1 s 轮询且走 keep-alive，`close()` 不会自己返回，所以还要兜底
   `closeIdleConnections()` + 1 s 后 `closeAllConnections()`。
7. **页面上的「退出」**：确认框（有任务在跑时点名是哪几个）→ 停轮询 → `POST /api/shutdown` →
   全屏遮罩「编辑器已关闭」。失败时还原按钮与状态，不能把用户卡在既退不出去也点不动别的状态。

## 为什么

- 桌面应用的心智是「双击就开、点了退出就干净」。这两件事都必须由启动器与退出路径显式保证，
  而不是靠用户记住「先 Ctrl+C 再确认终端里没别的进程」。
- 把收尾放在 `server.shutdown()` 里，`npm run editor` 与双击图标共用同一段代码，不存在两套退出逻辑。
- 单实例与端口回退都是为了「双击永远是安全的」：重复双击不会起第二份服务，端口被占也不会把人挡在门外。

## 代价

- 构建产物不入库，换机器要跑一次 `npm run app`；图标改了要重新构建。
- `.app` 未签名、未公证，只在本机可用。分发出去需要开发者证书，这不是本项目当前的目标。
- `x-editor-command` 头挡得住跨站请求，但挡不住本机上故意调 `/api/shutdown` 的脚本——本地单用户工具，
  这一层够用。

## 验证

- 双击启动 → `/api/ping` 返回本进程 → 页面与静态资源连续请求 600/600 成功。
- 点「退出」→ 日志出现「收到关闭请求（页面退出按钮）/ 已退出」→ 8787 释放 → 无 `app-launch`、
  `serve.mjs`、`cli/render.mjs` 残留。
- 应用在跑时再双击 → LaunchServices 直接激活已有实例，不产生第二个进程。
- 既有测试：`editor-server` / `asset-browse` / `render-progress` 28/29 通过（唯一失败是
  「示例配置 5 个组件」的断言，与本决策无关，用户当前工程是 4 组件）。

## 修订 1（2026-12-12）：PATH 里不只补 node，也要补 ffmpeg / ffprobe

第 2 条当年只把「Finder 启动时 PATH 只有 `/usr/bin:/bin`」这件事用在 **node** 上：启动脚本辛苦地挨个
目录找 node，却把 PATH 原样交给了它。而 `cli/ffprobe.mjs` 与 `cli/ffmpeg.mjs` 都是**裸名 spawn**
（`spawnSync('ffprobe', ...)` / `spawn('ffmpeg', ...)`），依赖进程 PATH 解析。

结果：双击应用启动的编辑器里，探测源视频必然报

```
源视频探测失败：无法启动 ffprobe：spawnSync ffprobe ENOENT
```

同一台机器上从终端 `npm run editor` 启动却一切正常——因为终端 PATH 里有 `/usr/local/bin`。
本机的 ffmpeg / ffprobe 是 evermeet.cx 的静态版，就装在 `/usr/local/bin`（没有 Homebrew，
`/usr/bin` 里根本没有 ffprobe），最小 PATH 下必然 ENOENT。出片与抽帧预览同理会报
`无法启动 FFmpeg（ffmpeg）：… ENOENT`——只是用户还没走到那一步。

**修订**：启动脚本在 `exec` node 之前补一行

```sh
PATH="/usr/local/bin:/opt/homebrew/bin:/opt/local/bin:$PATH"
export PATH
```

前置而非替换（系统路径与用户 PATH 都保留）。选 PATH 而不是给 CLI 加 `HUD_FFMPEG` / `HUD_FFPROBE`
之类的路径变量，是因为要修的是「GUI 进程丢了环境」这个边界问题，一次解决所有外部工具的解析；
给每个工具配一条覆盖变量，是把同一个环境缺陷复制成 N 份配置。

**验收**：双击启动后，`/api/asset/probe` 对 `assets/` 下的视频返回规格而不是 ENOENT
（2026-12-12 已实测：改前复现 ENOENT，改后返回 1920×1080）。

