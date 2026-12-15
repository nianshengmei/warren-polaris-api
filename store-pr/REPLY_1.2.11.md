# 1.2.11：.http 的改动直接同步到接口页面，不再跳出「加载磁盘版本」

1.2.11 已发布（`tag v1.2.11` → `e74b8ee`，cross-platform 三平台绿）。这一版把为「IDE 与插件同时改同一个文件」准备的两套二选一整体移除：插件是单机单用户，同时间只有自己控制，`.http` 文件就是唯一真源。下面所有行号都在 `e74b8ee` 上。

## 一、原来为什么会弹

侧栏与 `.http` 浮层共用 `DOCS.dir` 下的映射文件，两边都靠 mtime 判断文件有没有被「外部」改过：

- `syncTabsWithDocs` 只在 tab 干净时把磁盘那一段灌回 tab；tab 有草稿就挂 `docConflict`，`renderConflictBar` 亮出「加载磁盘版本 / 保留我的并覆盖 / 稍后」，tab 上还有一个 ⚠ 记号；
- `.http` 浮层保存前 `diskChanged` 发现 mtime 变了且内容不同，就置 `S.conflict`，底部 `paFeConflict` 亮出「用本地覆盖 / 载入磁盘版本」，自动保存直接停手；
- 表单写回撞上 `CONFLICT` 时也会重新把这条栏亮出来，要求先选一份再继续。

单机场景里这些「外部改动」几乎都是自己造成的：在浮层里改完、在表单里保存、或者发送时补 `@interface_id` 抬了 mtime，结果每次都要多点一次才能继续。

## 二、改动

| 层 | 改动 | 位置 |
|---|---|---|
| 反向同步 | `syncTabsWithDocs` 不再区分干净 / 脏 tab：扫到 mtime 变了就 `applyRequestToTab` + `setTabDocRef`，清掉草稿标记并对齐 `baseMtime`，冲突计数恒为 0 | `ui/app.js:361`、`:337`、`:325` |
| 冲突 UI | 删除 `docConflict` 冲突栏按钮、tab ⚠ 记号与 `resolveConflict`；`renderConflictBar` 只收起旧容器并继续渲染身份接回提示条；`.rtab .conflict` 样式一并删除 | `ui/app.js:382`、`ui/app.css` |
| 保存撞 CONFLICT | 不再要求人工选一份：`refreshDocs(true)` 后补一次 `syncTabsWithDocs`，状态条报「文件内容已更新，已同步到当前请求」 | `ui/app.js:524`、`:537` |
| URL 框 | 焦点仍停在 `#url` 时 `renderRequestBar` 会跳过赋值，磁盘赢了就强制对齐，表单不会留着旧值 | `ui/app.js:257` |
| 浮层收口 | `diskChanged` 改为自动收口：内容相同的 mtime 变化只抬基线；本地正在编辑（`S.dirty` 或文本与 `loadedText` 不同）以本地为准；否则 `setDoc(diskText)` 采用磁盘较新内容并 `reparse`，返回 true 让本次不必写盘 | `ui/http-editor.js:1586`、`:1599`、`:1601` |
| 冲突条删除 | 删掉 `paFeConflict` 容器与 `.pa-fe-cf*` 样式、`renderConflictHint` / `resolveConflict` / `S.conflict` / `setSaveState('conflict')`；`openInForm` 里改成保存未完成的普通提示 | `ui/http-editor.js` 的 `doSave`、`:1856` |
| 保存链路 | `doSave` 把 `diskChanged()` 提到 dedupe 与写盘之前，采用磁盘版本就直接返回；写盘成功后的目录重扫由 400ms 收到 150ms，接口页面几乎立刻跟上 | `ui/http-editor.js:1862`、`:1904` |
| 状态提示 | `refreshDocs` 的同步提示改为「文件内容已更新，已同步 N 个请求」 | `ui/app.js:260` |

## 三、验证

- `verify-ui/check-live-sync.mjs` 39 项真 Chrome + 真文件：干净 tab 在浮层改 URL 保存后接口页面直接跟上；接口页面有草稿时 `.http` 仍然赢，草稿被覆盖、脏标记清掉；从外部改盘时浮层自动采用较新内容且磁盘不被旧内容覆盖、接口页面同步；三种情形都逐项断言没有冲突栏、没有加载/载入/覆盖按钮、没有浮层冲突条容器、没有 tab ⚠ 记号、没有 `S.conflict`，第二段请求始终没被动过。
- `tools/verify.mjs` 81 项，S2.2 四组护栏整体改写成「单机同步」口径（`tools/verify.mjs:665`、`:679`、`:689`、`:699`）：dirty tab 不能拦住同步、不能再挂冲突标记、不能出现二选一按钮、`diskChanged` 必须本地优先且能采用磁盘内容、旧冲突机制的字符串一律不许回来；另加一组 1.2.11 护栏检查强制对齐、150ms 刷新与真浏览器用例清单（`tools/verify.mjs:1310`）。
- `tools/all.mjs` 19/19、`tools/store-meta.mjs` 版本一致；10 组真浏览器回归全绿（render 10 / method-xss 15 / body-switch 21 / dup-id 13 / dup-save 12 / ensure-ids 24 / editor-split 25 / rename 33 / export 45 / live-sync 39）。

## 四、产物与当前状态

- tag `v1.2.11`（annotated `fd160ff` → `e74b8ee`），release 482857030，cross-platform run 49492486952 三平台绿，发布构建 run 49493015417 绿。
- 6 个资产齐全；5 个 target 的 sha256 / size 与 `release-candidates.json`（1836 字节）逐项一致；windows 包 1961980 字节、sha256 `f8143a1f…1042fa85f3e`，已留一份在 `dist/`；包内 24 个文件、`manifest.json` 报 1.2.11、`checksums.json` 23 项全部对上，包内 `ui/app.js` 是无条件同步版本且没有二选一文案、`ui/http-editor.js` 没有冲突条且带自动收口、`ui/index.html` 没有冲突按钮。
- 仍是 misxzaiz/polaris-api v0.2.0 的派生（Apache-2.0），`LICENSE` / `NOTICE` 在包根，无新增依赖；版本只升 patch。
