# 1.2.9：接口名字有了常驻入口，四个改名入口写的是同一个东西

1.2.9 已发布（`tag v1.2.9` → `24359eb`，cross-platform 三平台绿）。这一版补上请求面板上缺的名字入口，并把原先不一致的两条改名路径收成一条。下面所有行号都在 `24359eb` 上。

## 一、原来只有侧栏 ✎ 真正改文件

名字来自 `.http` 里那一段的 `###` 标题，界面上只显示在 tab 上；`.reqbar` 里方法、URL、发送、保存、源码、cURL 一排按钮，没有任何能改名字的地方。

改名字有两条路，行为不一致：

- 侧栏悬停 ✎ / 双击（`renameSaved`）调 `DOCS.store.writeRequest` 带 `title`，写回 `###` 标题（`ui/http-store.js:417` 的 `merged.title`），再同步 tab 与侧栏；
- 双击 tab 或右键菜单只改内存里的 `t.name` 并 `persist`（旧实现 `ui/app.js:1515`、`ui/app.js:3125`），不碰文件。`syncTabsWithDocs` 在 `ui/app.js:378` 用 `applyRequestToTab` 把磁盘那一段灌回 tab，`t.name` 会被 `###` 覆盖 —— 改完看着生效，下一次按 mtime 刷新又变回去。

## 二、改动

| 层 | 改动 | 位置 |
|---|---|---|
| 标题行 | tab 栏下方新增 `.titlebar`：当前接口名 + 旁边一个小 ✎，右侧提示来自哪个 `.http`；`flex:none`，`.split` 自动让出这一行 | `ui/index.html:55`、`ui/app.css:232` |
| 行内编辑 | 点 ✎ / 双击标题把名字换成输入框，回车提交、Esc 取消；事件委托绑在标题栏上，行内编辑换掉节点也不丢 | `ui/app.js:1547`、`ui/app.js:1572` |
| 统一链路 | 新增 `applyRenameRequest`：带 `title` 调 `writeRequest` 只重写这一段的 `###`，`patchGroup` 重读后把 tab（含 `savedId` / `docRef`）、侧栏、标题栏一起对齐；`CONFLICT` 时刷新文件而不是覆盖 | `ui/app.js:3040` |
| tab 侧入口 | `renameTabName`：有已保存请求就走上面那条链路，未保存的新 tab 只改 `t.name`；双击 tab 与右键菜单都换到它 | `ui/app.js:3068` |
| 侧栏入口 | `renameSaved` 只负责取名字，落盘交给 `applyRenameRequest` | `ui/app.js:3076` |
| 名字跟随 | `renderAll`、`refreshDocs`、写盘成功、另存为都刷新标题栏，外部改了 `###` 标题时不会留在旧名字 | `ui/app.js:3357`、`ui/app.js:252`、`ui/app.js:571`、`ui/app.js:2954` |
| 提示 | 首页 tips 补一句入口说明 | `ui/index.html:105` |

只重写改名那一段；其它段、身份行、行结束符不动。空名、同名、Esc 不写盘；未保存的新 tab 不动任何文件。

## 三、验证

- `verify-ui/check-rename.mjs` 33 项，真 Chrome + 真文件：点 ✎ 改名后 `.http` 的 `###`、tab、侧栏、标题栏四处一致，第二段一行不动、`@interface_id` 保留；双击 tab 与侧栏 ✎ 同样落盘并同步；Esc / 空名 / 同名不改文件；未保存 tab 只改 tab 名。
- `tools/verify.mjs` 131 项，新增一整组护栏：标题栏常驻且 `flex:none`、`bindTitleBar` 接进 `initApi`、`applyRenameRequest` 必须调 `writeRequest` 且 `title:name`、两处 tab 改名必须走 `renameTabName`、不再有只改内存的 `t.name=n.trim()||t.name`。
- `tools/all.mjs` 26/26；真 Chrome 回归 render 10 / method-xss 15 / body-switch 21 / unlock 20 / lan 35 / collab 31 / dup-id 13 / dup-save 12 / editor-split 25 / ensure-ids 24。

## 四、产物

- tag `v1.2.9`（annotated `d891b86` → `24359eb`），release 482622279，CI run 49452962403 三平台绿，构建 run 49453426433 绿。
- 6 个资产齐全；5 个 target 的 sha256 / size 与 `release-candidates.json` 逐项一致；windows 包 2164855 字节、sha256 `784abe74…20e3043`，包内 `manifest.json` 报 1.2.9、30 个文件、`checksums.json` 29 项全部对上，根目录只有 `LICENSE` / `NOTICE` / `manifest.json` / `checksums.json`；包内 `ui/index.html` 有标题栏、`ui/app.js` 有 `renderTitleBar` 与 `applyRenameRequest`。
- 仍是 misxzaiz/polaris-api v0.2.0 的派生（Apache-2.0），无新增依赖。
