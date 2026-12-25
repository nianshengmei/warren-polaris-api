# verify-ui — 真浏览器验收

`tools/` 下那套是纯 Node 的单测：快、能在 CI 里跑，但它们看不出「DOM 里到底
插了什么」「iframe 里的按钮点下去有没有反应」「身份文件是不是真的落了盘」。
这一目录是补那一块的——**在真 Chrome 里点真的按钮、读写真的文件、连真的端口**。

## 为什么不在 CI 里跑

这些脚本要一台带图形界面的 Chrome。CI 的 runner 上装浏览器、跑 iframe +
本地端口的组合，稳定性远不如它带来的信息量。所以它们**随仓库走**是为了让
评审能核对与复跑，而不是为了让每次 push 都跑一遍。

同一条不变量在 `tools/verify.mjs` 里都有一条静态护栏（读源码断言写法），
`tools/all.mjs` 会跑它。浏览器脚本是「真跑一遍」，静态护栏是「不许改回去」。

## 怎么跑

```bash
cd verify-ui
npm install            # 只有 playwright-core，不下载浏览器
npm run check:render
```

用本机已装的 Chrome，不额外下载。路径按顺序找：

1. `WPA_CHROME` 环境变量
2. `C:/Program Files/Google/Chrome/Application/chrome.exe`
3. `C:/Program Files (x86)/Google/Chrome/Application/chrome.exe`
4. `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
5. `/usr/bin/google-chrome`、`/usr/bin/google-chrome-stable`、`/usr/bin/chromium`

另外两个可覆盖的路径：

| 变量 | 默认 | 用途 |
|---|---|---|
| `WPA_ROOT` | 本目录的上一级 | 插件仓库根目录 |
| `WPA_WORK` | `<仓库>/../dev-workspace` | 需要真文件系统的脚本用的工作区 |

## 各脚本管什么

| 脚本 | 覆盖 |
|---|---|
| `check-render.mjs` | `el()` / `toast()` 对任何外部文本都只当文本；multipart 的 `filename="<img onerror=…>"` 进不了 DOM |
| `check-method-xss.mjs` | 方法名从 `curl -X` / Postman 导入进来时被净化，渲染处也转义 |
| `check-body-switch.mjs` | Body 区在「文本 / 文件(JSON)」之间切换不吃掉请求体；旧版本留下的坏状态能被自愈 |
| `check-dup-id.mjs` | 复制粘贴出来的重复 `@interface_id`：侧栏只亮一条、条目带 `!` 记号、点开时说清跟哪一段撞了；反向验证「id 撞了会亮两条」 |
| `check-dup-save.mjs` | 真文件保存一次：后出现的那段换新 id、第一个保持原值、其它字节一行不改；连存两次文件不再变 |
| `check-ensure-ids.mjs` | 保存时给缺身份的段补齐（原有行不动、光标不跳、幂等）；点 ▶ 运行后文件出现身份行且历史 jsonl 逐次追加 |
| `check-editor-split.mjs` | 拖 .http 下把手：请求区变高、响应区跟着变矮（不遮挡），两者之和不变；拉到底留最小可视高度、双击复位、收起后拖分隔条再展开仍贴着上沿；反向验证「只吃 bottom 会盖住响应区」 |
| `check-rename.mjs` | 顶部标题栏 ✎ 改名：`.http` 的 `###`、tab、侧栏、标题栏四处同步，别的段一行不动；双击 tab / 侧栏 ✎ 走同一条链路；Esc、空名、同名不落盘；未保存的新 tab 不动文件 |
| `check-export.mjs` | 导出最近 10 次调用：面板只列 10 条且默认全选、全选/清空/逐条勾；另存为 `history_{时间}.txt` 后请求与响应字段完整；取消另存为不写文件 |
| `check-live-sync.mjs` | `.http` 改完直接同步到接口页面：干净 tab 与有草稿的脏 tab 都以文件为准，外部改盘自动采用较新内容；全程没有冲突栏、覆盖/载入按钮与 ⚠ 记号 |
| `check-project.mjs` | 侧栏项目：第一层 .http / 文件夹 / 项目并存且项目有独立配色；新建项目真建目录并写进 `wpa-workspace.json`，系统选择器与填路径两条手动关联链路、换色、折叠落盘；导入项目递归扫目录自动全挂（含子目录），删除项目只摘登记、文件退回根 |
| `check-doc.mjs` | 一键导出接口文档：顶栏按钮把工作区 .http 导成 `api_{时间}.md`，按文件与 `@tag` 分节，含方法/URL/头/体/变量/接口 ID/脚本且原样保留 `{{var}}`；不编造响应状态、不引渲染器与外链；取消另存为一个字节都不写 |

`check-dup-save` / `check-ensure-ids` / `check-editor-split` / `check-rename` / `check-export` / `check-live-sync` / `check-project` / `check-doc` 需要先起 dev-server（它把 `invoke`
落到真实文件系统与真实网络）：

```bash
cd ..
PORT=8899 node dev/dev-server.mjs      # 另开一个终端
node verify-ui/check-dup-save.mjs
node verify-ui/check-editor-split.mjs
node verify-ui/check-ensure-ids.mjs
node verify-ui/check-rename.mjs
node verify-ui/check-export.mjs
node verify-ui/check-live-sync.mjs
node verify-ui/check-project.mjs
node verify-ui/check-doc.mjs
```

`check-render` / `check-method-xss` / `check-body-switch` / `check-dup-id` 用 `file://` 打开
`ui/index.html`，自带内存宿主桩，不需要 dev-server。
