# 1.2.12：侧栏新增「项目」—— 一个磁盘文件夹挂 N 个 .http

1.2.12 已发布（`tag v1.2.12` → 本次提交，cross-platform 三平台绿）。这一版在侧栏第一层加了「项目」：项目对应文件系统里一个真实文件夹，里面挂多个 `.http` 文件，登记同样写在 `wpa-workspace.json` 里，并且每个项目有自己的颜色。下面所有行号都在本次提交上。

## 一、做了什么

- **第一层混排**：侧栏第一层原来只有逻辑文件夹和根上的散 `.http`，现在项目节点与它们并列；项目下的文件仍走原来的 `renderMapFile` → `renderFileGroup`，方法、URL、名字、请求行、▶ 跳转、改名与删除行为完全一致。
- **新建项目**：侧栏底部「＋ 新建项目」输入名字，`http/ensureDir` 在资源目录下真建一个同名文件夹，映射里多一个空项目；之后用项目头的 ＋ 一条条手动关联 `.http`（优先系统文件选择器，调试宿主没有对话框时退回填路径）。
- **导入项目**：「＋ 导入项目」填一个已有文件夹路径，`http/listFiles` 递归扫出该文件夹下全部 `.http` / `.rest`（含子目录）一次性自动关联，磁盘文件一个字节都不改。
- **样式区分**：项目节点用 `--pc` 项目色画左边框、项目体竖线、菱形图标与项目名，和普通文件夹一眼可分；点 ◑ 从 6 色调色板切换并写回 json。折叠、重命名、删除都在项目头，拖拽已有文件到项目头或项目体也能完成关联。

## 二、改在哪

| 层 | 改动 | 位置 |
|---|---|---|
| 映射数据 | `wpa-workspace.json` 新增 `projects:[{name,dir,color,collapsed,files}]`，与 `folders` / `unfiled` 共用路径归一、`pathKey` 比对和全局去重；旧映射自动补空数组，坏色归一到调色板首色 | `ui/workspace-map.js:29`、`:117`、`:220` |
| 映射读写 | `stringify` 固定键序 `version → folders → projects → unfiled`；`entries`、`detach`、`resolve` 全部纳入项目文件，所以 `collectDocsList` 不改一行就能读到项目里的 `.http` | `ui/workspace-map.js:220`、`:269`、`:290` |
| 纯函数 | 新增 `addProject` / `renameProject` / `removeProject` / `setProjectCollapsed` / `setProjectColor` / `moveToProject` / `registerProject` / `projectOf` / `nextColor` / `colorOf`，并与 `addFolder` / `renameFolder` 共用名字空间；`removeProject` 只把文件 concat 回根，没有删文件调用 | `ui/workspace-map.js:465`、`:492`、`:512`、`:520`、`:533` |
| 侧栏渲染 | `renderSidebarMapped` 先渲染 `view.projects` 再渲染 folders 与根区；新增 `renderProjectNode`、`toggleProjectPalette`、`bindProjectDrop`；项目下文件复用 `renderMapFile(node,q,stat,null,p.name)` | `ui/app.js:752`、`:784`、`:812`、`:833` |
| 新建 / 导入 | `newProjectFlow` 用 `http/ensureDir` 建目录后 `addProject`；`importProjectFlow` 用 `http/listFiles` 扫目录后逐个 `registerProject`；项目名过 `safeProjectName` 挡掉路径分隔符与非法字符 | `ui/app.js:1173`、`:1190` |
| 手动关联 | `linkFileToProject` 走 `pickNative('open')`，`unavailable` 时退回 `askLinkPath` 输入框；`applyLinkPath` 校验扩展名与 `stat` 后 `registerProject` 并刷新侧栏 | `ui/app.js:1220`、`:1244` |
| 拖拽 | `applyFileMove` 增加 `project` 分支，落到 `moveToProject`；项目内文件互相排序、从根或文件夹拖进项目都走同一条落盘与展开逻辑 | `ui/app.js:922` |
| 宿主 | `pickNativeInner` 把 `unavailable` 透传出来，调用方才分得清「没有系统对话框」和「用户点了取消」 | `ui/http-editor.js:1639` |
| 样式 | `.project` / `.project-head` / `.project-body` / `.proj-palette` / `.proj-swatch`，色值全部走 `--pc`，没有新增 Rust 命令 | `ui/app.css:162` |

## 三、怎么验

- `verify-ui/check-project.mjs` 55 项真 Chrome + 真文件 + 真映射：第一层 `.http` / 文件夹 / 项目并存且项目名颜色与文件夹不同；新建项目真在磁盘上建出目录、json 里 `dir` 是相对路径、`color` 合法、空项目计数 0；手动关联分别验系统选择器与填路径两条链路，断言写进映射的是相对路径、侧栏不重复渲染、点项目下请求能载入接口页面；换色写回 json 且色条跟着变、折叠状态落盘；导入项目递归关联 3 个 `.http`（含子目录）、两个项目颜色不同、磁盘文件逐字节没变；删除项目后文件退回根、磁盘文件夹与文件都还在；全程无 JS 报错。
- `tools/map.test.mjs` 29 项：旧映射补空数组、键序、颜色轮转与坏色归一、跨 folders / projects / unfiled 的全局去重、`registerProject` 幂等、`resolve` 的 dir 绝对化与 missing 统计、`removeProject` 不动磁盘、项目完整落盘读回。
- `tools/verify.mjs` 82 项，新增 1.2.12 组（`tools/verify.mjs:1320`）盯住映射纯函数与导出、侧栏第一层渲染、两个入口、`http/ensureDir` 与 `http/listFiles`、`M.entries(DOCS.map)` 仍未被绕过，并禁止为选文件夹新增 Rust 命令。
- `tools/all.mjs` 19/19、`tools/store-meta.mjs` 版本一致；11 组真浏览器回归全绿（render 10 / method-xss 15 / body-switch 21 / dup-id 13 / dup-save 12 / ensure-ids 24 / editor-split 25 / rename 33 / export 45 / live-sync 39 / project 55）。

## 四、产物与当前状态

- tag `v1.2.12`（annotated `248c170` → `a24a9e3`），release 490877843，cross-platform run 50756591302 三平台绿，发布构建 #42 run 50756914842 绿。
- 6 个资产齐全；5 个 target 的 sha256 / size 与 `release-candidates.json`（1836 字节）逐项一致；windows 包 1966165 字节、sha256 `d4e4f157…74ef8e68ba6130ae1e`，已留一份在 `dist/`；包内 24 个文件、`manifest.json` 报 1.2.12、`checksums.json` 23 项全部对上，包内 `ui/app.js` 带「＋ 新建项目 / ＋ 导入项目」、`ui/workspace-map.js` 带 `projects` 归一与 `addProject`、`ui/app.css` 带 `--pc` 项目样式。
- 仍是 misxzaiz/polaris-api v0.2.0 的派生（Apache-2.0），`LICENSE` / `NOTICE` 在包根，无新增依赖；版本只升 patch。
