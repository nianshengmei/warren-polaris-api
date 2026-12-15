# 1.2.10：一键导出最近 10 次调用，可多选、必须选保存地址

1.2.10 已发布（`tag v1.2.10` → `e0a532a`，cross-platform 三平台绿）。这是 `base` 分支的第一个版本：本地 mock 服务（`.http.mock`）与局域网分享/投稿在开分支时整体移除，`main` 冻结保留旧线。下面所有行号都在 `e0a532a` 上。

## 一、数据的真源与入口

`_history/<collection>/<interfaceId>.jsonl` 只存摘要（状态 / 耗时 / 大小 / URL）加一个 `resultPath` 指针；完整请求与响应是每次发送后由 `http/saveResult` 落到 `_results/*.json` 的 `entry`（`request` + `response`）。`http/listResults` 按时间倒序列全部条目，`http/getResult` 取回完整快照，所以这次导出没有改动 Rust 侧的存储格式，也没有新增依赖。

顶栏新增「⇩ 导出历史」（`ui/index.html:29`），点击弹出多选面板：全局最近 10 次调用、最新在上、默认全选，逐条勾选或全选 / 清空，页脚实时显示已选条数。取数口径收在 `ui/http-export.js:43` 的 `pickRecent(items, 10)`，UI 不自己排序、不拼路径。

## 二、改动

| 层 | 改动 | 位置 |
|---|---|---|
| 纯函数格式化 | 新增 `ui/http-export.js`：文件名 `exportFileName`、取最近 N 条 `pickRecent`、兼容 `{path,entry}` 与裸 entry 的 `normalizeEntry`、单条 `formatOne`、整份 `formatHistoryTxt` | `ui/http-export.js:27`、`:43`、`:58`、`:90`、`:133` |
| 文本字段 | 请求含方法 / URL / 名称 / 来源文件 / 接口 ID / 结果文件 / Body-Type / 头 / 体；响应含状态与状态文本 / ok / 耗时 / 大小 / contentType / 最终 URL / 头 / 体；二进制体标注 base64 与字节数后照贴，CRLF 归一为 LF | `ui/http-export.js:90` |
| 多选面板 | `openExportModal` 调 `http/listResults`，渲染 10 行 checkbox、全选 / 清空 / 计数，导出只送勾中条目 | `ui/app.js:3077`、`:3100` |
| 导出链路 | `doExportHistory` 逐条 `http/getResult` 读快照 → `formatHistoryTxt` → `http/pickFile(mode:'save', ext:'txt')` 选地址 → `http/writeFile` 写盘；取消或无路径一个字节都不写，不降级成浏览器下载 | `ui/app.js:3134`、`:3142`、`:3152`、`:3157` |
| 按钮绑定 | `#exportHistoryBtn` 接进 `bindEvents` | `ui/app.js:3173` |
| 脚本与样式 | `http-export.js` 在 `app.js` 之前加载；`.export-modal` / `.exp-list` / `.exp-row` 等样式 | `ui/index.html:154`、`ui/app.css:551` |
| 另存为默认后缀 | Windows `SaveFileDialog` 的 `DefaultExt` 由硬编码 `http` 改成跟随请求里的 `ext`，导出 txt 时不会补出 `.http`；`ext=txt` 时过滤器文案改为「文本文件」 | `backend/src/main.rs:551`、`:552`、`:585` |
| 调试桩 | 调试宿主无系统对话框，`http/pickFile` 的 save 模式返回工作区内确定路径，便于真浏览器验收整条写盘链路 | `dev/dev-server.mjs:213` |

第一次推上去的 CI 三平台在「路径与文件系统契约」处全红，原因是 `tools/export.test.mjs` 把固定毫秒时间戳写死成本地时区的字符串，CI 跑在 UTC。已把期望改成按 `E.fullTime()` 动态计算（`tools/export.test.mjs` 的时间断言），本地与 `TZ=UTC` 两种时区都验过，随后 `#74` 三平台全绿。

## 三、验证

- `tools/export.test.mjs` 24 项：最近 10 条的排序与截断、两种 `getResult` 返回形态、头部的对象 / 数组 / 字符串三种写法、请求与响应逐字段、二进制标注、CRLF 归一、多条编号、脏条目跳过。
- `tools/verify.mjs` 80 项，新增一整组护栏（`tools/verify.mjs:1253`）：脚本顺序、按钮绑定、默认全选、`pickRecent(...,10)`、`mode:'save'` 与 `ext:'txt'`、先 `pickFile` 后 `writeFile`、取消不写、不许出现 `a.download` / `createObjectURL` 降级、`DefaultExt` 动态化。
- `verify-ui/check-export.mjs` 45 项真 Chrome + 真文件：造 12 份完整快照，面板只列最近 10 条且最旧两条不出现；清空后按钮禁用、全选 / 只勾 2 条计数正确；另存为写出 `history_{时间}.txt` 后逐字段比对请求与响应，未勾中的不出现；把宿主 `http/pickFile` 打桩成取消时没有新增 txt；全选 10 条只写 10 段。
- `tools/all.mjs` 19/19、`tools/store-meta.mjs` 1 个版本一致；9 组真浏览器回归全绿（render 10 / method-xss 15 / body-switch 21 / dup-id 13 / dup-save 12 / ensure-ids 24 / editor-split 25 / rename 33 / export 45）。

## 四、产物与当前状态

- tag `v1.2.10`（annotated `d75829a` → `e0a532a`），release 482804263，cross-platform run 49484413285 三平台绿，发布构建 run 49484834171 绿。
- 6 个资产齐全；5 个 target 的 sha256 / size 与 `release-candidates.json`（1836 字节）逐项一致；windows 包 1963240 字节、sha256 `7f6e6234…efcdd80`，包内 24 个文件、`manifest.json` 报 1.2.10、`checksums.json` 23 项全部对上，包内 `ui/index.html` 有导出按钮与 `http-export.js` 脚本、`ui/app.js` 有 `openExportModal`、没有 mock 面板脚本。
- 仍是 misxzaiz/polaris-api v0.2.0 的派生（Apache-2.0），`LICENSE` / `NOTICE` 在包根，无新增依赖；版本只升 patch。
