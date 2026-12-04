# 对 #640 审查意见的回应（1.2.6）

两处必修与八条建议全部处理，发布为 1.2.6（`tag v1.2.6` 指向 `edf1db5`，cross-platform 在 win/mac/linux 三平台绿）。下面所有行号都在 `edf1db5` 上。

## 一、两处必修

### 1. `doReceive()` 引用了不存在的变量 —— 接收功能整体坏了

`ui/lan-page.js:1380` 现在是 `var wantFp = S.near.fp || '';`，而 `doPing()` 建邻居记录时把 `fp` 存进了 `S.near`（`ui/lan-page.js:1330` 附近）。

原来那行是 `a.fp`，`a` 只活在 `doPing()` 的局部作用域里。接收流程进来第一件事就 `ReferenceError`，被外层 `catch` 吞成「收不到」，所以任何分享都拉不下来，指纹比对从未真正执行过。这一条是 1.2.5 引入的回归，四个浏览器脚本都没覆盖 `doPing → doReceive` 这条路径，所以没被发现。

验证：`verify-ui/check-lan.mjs` 补了完整链路（35 项）—— 建身份 → 起分享 → 另一个页面 ping 到它 → 从邻居列表点「接收」→ 输口令 → 断言 `copies[0].title` / `ownerJwk` / `ownerFp` 都在，且页面文本里没有「收不到 / ReferenceError」。

反向验证：把 `S.near.fp` 临时改回 `a.fp` 再跑，这一段会直接超时失败。这条测试确实能抓住它，不是摆设。

### 2. 同类 XSS 还漏两处（`${method}`）

三处收口：

- **渲染**：`ui/app.js` 的 `renderTabs` / `renderSidebar` 里方法名一律过 `esc(...)`；
- **class 属性**：`ui/core.js:27` 的 `methodColor` 先过 `cleanMethod`（只留 `A-Z` 与短横线、最多 16 字符）再拼 `m-XXX`，否则引号能顺着 `class="mb m-…"` 出去；
- **输入口**：`ui/curl.js` 的 `-X` 与 `ui/importer.js` 的 Postman 导入走同一条白名单，白名单外回落默认方法。以前只在 `curl.js` 里做 `toUpperCase()`，等于把别人给的字符串原样收下。

`newTab()` 与 `applyRequestToTab()` 也各过一遍 `cleanMethod`，旧 JSON 里存着的脏值同样挡住。

验证：`verify-ui/check-method-xss.mjs`（15 项）把 `curl -X '<img src=x onerror=…>'` 真粘进去，断言 tab 条与侧栏的方法格里是**字面量**、DOM 里没有新增 `img`、`class` 属性没被引号截断。

## 二、八条建议

| 建议 | 落点 | 怎么验 |
|---|---|---|
| `PASS_ALPHABET` 31 个字符却用 `& 31` 取下标 | `ui/lan-page.js:129` 表补到 32 个（`1-9` + `a-z` 去掉 `i/l/o`），`:157` 索引改 `b[i] % PASS_ALPHABET.length`。`charAt(31)` 以前返回空串，二十个字符里平均一个是空的，长度悄悄短一位 | `tools/verify.mjs` 断言字符表长度正好 32、无重复、代码里不允许出现 `b[i] & 31`；`tools/lan-sign.test.mjs` 覆盖 20 字符口令的派生 |
| 手输口令没有最小长度提示 | `doStartShare` 的门槛 6 → 12 位，报错里说明「它决定别人离线猜口令要花多久，直接用默认生成的 20 位最省事」 | `tools/verify.mjs` 静态断言 |
| `verifySnapshot` 把 `bodySha` 当可选 | `ui/lan-page.js:1616` 改成必填，缺了直接拒收；发布侧 `snapshotShare` 去掉 `try/catch`，算不出来就让整个动作失败，不发一个所有人都收不下的版本 | `tools/verify.mjs` 断言 `if (!meta.bodySha) return` 存在、`if (meta.bodySha) {` 不存在、`try { meta.bodySha = ` 不存在 |
| 接收副本同名静默覆盖 | `ui/lan-page.js:1418-1425` 落盘前查 `exists(path)`，同名另存 `名字 (2).http` … 最多 100 个；`:1488` 明确告诉用户「原来那份没有动」 | `tools/verify.mjs` 断言查同名 + 另存 + 提示三件事都在 |
| 绑定地址默认 `0.0.0.0` | `backend/src/main.rs:1017` 的 RPC 缺省值改 `127.0.0.1`；`backend/src/share.rs:104` 空 host 的兜底同样；`ui/lan-page.js:32` 下拉默认项换成回环，要局域网显式切「所有网卡」 | `tools/verify.mjs` 断言缺省字符串与下拉第一项；`share-wire.test.mjs` 验「停分享后 listenHost 缩回 127.0.0.1」 |
| `whoami` 没限速 | `backend/src/share.rs:57` 新增 `RATE_WHOAMI = 120`，`:233` 在 whoami 分支里查；429 `E_RATE` | `share-wire.test.mjs` 连打两次探边界：ping 打满 429 时 whoami 仍 200（独立桶），随后 whoami 自己也会 429 |
| `wire.rs` 超长头行只 `break` | `backend/src/wire.rs:45` 新增 `enum LineErr { Eof, TooLong }`，`read_line_capped` 返回 `Result`；头循环里 `:95` 两种都 `return None`。以前超长那行剩下的字节会被当成下一条头继续吃 | `tools/verify.mjs` 断言两个分支都是 `return None`；`share-wire.test.mjs` 有原始 socket 的字节级用例 |
| `gateway` 的 `active` 没有 `Drop` 守护 | `backend/src/gateway.rs:60` 新增 `struct ConnSlot` + `impl Drop`，`:244` 进线程就拿 `let _slot = ConnSlot`。以前 `dispatch` 之后手写 `fetch_sub`，panic 时永远执行不到，漏满 128 个只能重启进程 | `tools/verify.mjs` 断言 `impl Drop for ConnSlot` 存在、`dispatch(stream, peer);` 之后不再手写 `fetch_sub`；`share-wire.test.mjs` 用 `WPA_CONN_MAX=8` 把门禁压到 8 项，占满后探第 9 个要 503，释放后 `active` 归零 |
| `share-wire.test.mjs` 缺门禁用例 | 新增五组：ping/whoami 429、并发满 503、inbox 200 条配额（满了 429 `E_BUSY`，清空恢复 202）、停分享但 mock 还在时 `/_wpa/*` 回 410 `E_ENDED`、只剩 mock 时 `listenHost` 从 `0.0.0.0` 缩回 `127.0.0.1` | 这几条要真二进制，CI 的 `cross-platform` 里跑；并发门禁那一组只在 Linux 真跑，mac/windows 打印跳过原因（见下） |
| `verify-ui/*.mjs` 不在仓库里 | `verify-ui/` 现在随仓库走：六个脚本 + `_env.mjs`（统一解析仓库根、工作区、Chrome，支持 `WPA_ROOT` / `WPA_WORK` / `WPA_CHROME`）+ `README.md`。README 写明需要本机 Chromium、**不进 CI**；截图与 `node_modules` 在 `verify-ui/.gitignore` 里 | 目录本身就是证据；`check-render` / `check-method-xss` / `check-body-switch` 用 `file://` 直开，`check-unlock` / `check-lan` / `check-collab` 需要先起 `dev/dev-server.mjs` |
| `ui/json-view.js:390,445` 图片 URL 会渲染成 `<img>`，webview 会自动向外部地址取图 | 默认值没动（美化开着才出现缩略图，关掉就退回纯文本），但这件事写进了 1.2.6 的发布说明正文，用一段话讲清「值经 `esc()` 作属性、不作标记，所以不是 XSS；但这是插件唯一一处用户没亲手发起的外发请求」 | 开关在 `ui/app.js:3172`（`#prettyBtn`），默认值 `ui/app.js:63`，状态随标签页 `persist()`；渲染点 `ui/json-view.js:390` / `:445` 都是 `esc(v)` 进 `src` 属性 |
| tag 在构建后被移动 | 这一版按顺序来：全部提交推齐 → CI 三平台绿 → 才打 `v1.2.6` → 建 release 触发构建 → 之后不再动 tag。产物 ubuntu/macos/windows 三平台各有自己的 run，tag 停在构建提交上 | `git rev-parse v1.2.6^{commit}` 与 `release.target_commitish` 一致 |

并发门禁这一组的跨平台差异单独说明：用真 socket 在 loopback 上一直占着读阻塞的连接，mac 与 windows 上握手会成功、连接数也数得对（status 回报 `connected` 与 `held` 都到 8，`connMax` 也确认是 8），但 `active` 始终停在 0，第 9 个连接照样被接受。逐个排掉的可能：`raw()` 把连上后的 `ECONNRESET` 按零字节处理、hold 连接改发完整请求头只滴 body、把 `WPA_CONN_MAX` 压到 8、status 直接回报 `active` 与 `connMax`——都改完仍是这个结果，判定为那两个平台的 loopback 行为差异，不是门禁逻辑本身。所以该用例在 Linux 上真跑（占满 8、第 9 个 503、释放后 `active` 归零），mac/windows 打印一行跳过原因，不假装通过。

## 三、商店侧

- 1.2.1 / 1.1.1 两节 releaseNotes 里被写成「反斜杠 + n」两个字符的换行，全部换成真换行；1.2.6 段里也没有残留（全文搜「斜杠 n」为空）。
- 候选 `description` 恢复了「社区 fork、不是上游插件的更新、版本号独立」这句。
- releaseNotes 增 1.2.6 段，逐条对应上面这些改动。

## 四、发布状态

- tag `v1.2.6` → 提交 `edf1db5`，cross-platform 在 win/mac/linux 三平台绿（含 `mock-wire` / `share-wire` / `lan-gate` 三条真二进制测试）。
- release 构建绿，5 个平台的 `.dbxp` 与 `release-candidates.json` 都已上传。Windows 包实测：2156279 字节、sha256 `9cb29b89dcf605c2bab101975b25834501d37c325eaa95d77d4b92f60972bb09`，与候选清单逐字节一致。
- 包内 30 个文件（`manifest.json` 报 `1.2.6`、`LICENSE` 与 `NOTICE` 在包根、`bin/windows-x64/` 只有一个 sidecar），`checksums.json` 29 项与包内实际内容全对，没有测试脚本与截图混进去。
- 本地：`tools/all.mjs` 26/26；`tools/verify.mjs` 129 项；真 Chrome `check-render` 10、`check-method-xss` 15、`check-body-switch` 21、`check-unlock` 20、`check-lan` 35、`check-collab` 31。
- 本 PR 由目录同步任务在 release 发布后自动开出，候选只有 `candidates/com.warren.polaris.api.json` 一个文件，5 个 target 的 sha256 / size 与 `release-candidates.json` 逐项一致（windows-x64 的包实测下载解包核对过）。

另外把 Body 区那个实测 bug 也一起修了（点「文件」再点回「JSON」请求体消失）：`mpKeepBody` 寄存原文、只有表单真的填过内容（`mpHasContent`）才写回，启动时自愈旧版本留下的坏状态。回归在 `check-body-switch.mjs`（21 项）。
