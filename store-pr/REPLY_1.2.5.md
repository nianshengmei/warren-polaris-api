# 对 #631 审查意见的回应（1.2.5）

六条阻塞项**全部成立**，八条建议也一并处理了。1.2.5 已经发布（`tag v1.2.5`，cross-platform 在 win/mac/linux 三个平台都是绿的）。
下面逐条对应「改在哪」和「怎么验」，行号都是 `v1.2.5` 上的。

这一版没有引入任何 Rust 依赖，5 个平台的产物仍然是官方 reusable workflow 构建的。

## 阻塞项

| 审查意见 | 1.2.5 的做法 | 怎么验 |
|---|---|---|
| **① 存储型 XSS → 完整 sidecar 权限** | `el(tag,cls,html)` 拆成两个函数：`el()` 只写 `textContent`（默认路径），需要真标记的地方必须显式用 `elH()`（内联 SVG、JSON 高亮）。`toast()` 参数从 `html` 改名 `text`，写 `textContent`；调用点里所有 `<b>✓</b>` 与手动 `esc()` 全部去掉（否则会二次转义）。multipart 的 `filename=` 现在走 `el()`，天然安全。 | `ui/core.js:18/19/60`；`ui/app.js`、`ui/json-view.js`、`ui/http-editor.js`、`ui/mock-panel.js` 共 10 处改成 `elH`、21 处 `toast` 去标签。真浏览器（Chromium）里塞 `filename="</span><img src=x onerror=…>"` 断言它以字面量显示：`verify-ui/check-render.mjs`（10 项）。另有静态护栏禁止 `toast()` 里拼标签/手动 `esc()`：`tools/verify.mjs:1554-1571` |
| **② 默认口令可离线爆破** | 口令改成 20 个随机字符（32 个符号表 × 20 ≈ **100 bit**），`crypto.getRandomValues`，分 4 组 5 字符只为好念；`/_wpa/pair-info` 按 IP 限速 20 次/分钟（60 秒窗口，桶 `pair`）；分享响应不再带 `Access-Control-Allow-Origin`，浏览器页面读不到 `pair.json` 密文。 | `ui/lan-page.js:126`（字符表）、`:153`（`newPass`）；`backend/src/share.rs:53`（`RATE_PAIR`）、`:244`（限速）、`:386`（`rate_ok`）、`:581`（`send()` 不发 ACAO）。`tools/lan-sign.test.mjs` 有熵与分布断言 |
| **③ 签名没覆盖任何内容** | `canonicalRequest` 现在**两个字段都收**：`bodyBytes` 优先、`body` 兜底 —— 字段名对不上这件事从根上堵死。接收方补齐整条验证链：作者 id → `meta.sig`（用 `copies.json` 里存的所有者 `ownerJwk` 验）→ `meta.bodySha` 对解密后的正文；`copies.json` 新增 `ownerJwk`/`ownerFp`；`wpa://…&fp=` 解析后真的比对指纹。 | `ui/lan-sign.js:100-104`；`ui/lan-page.js:1564`（`verifySnapshot`）、调用点 `:1379`/`:1507`/`:2040`；收副本时存公钥 `:1418`；加入时比对 `fp` `:1357`。`tools/lan-sign.test.mjs` 加了 9 项（含「传 `body` 也要签出同样的哈希」） |
| **④ 关掉分享后接口仍然可达** | `stopped` 检查提到所有端点之前：服务停了一律 `410 E_ENDED`，`ping`/`whoami`/`pair-info` 也不例外。监听地址改成「按当前还有谁在用重算」：`narrow_to_mock()`，分享停了只剩 mock 时从 `0.0.0.0` 缩回 mock 自己的绑定地址。 | `backend/src/share.rs:196`（`if !st.running` → 410）；`backend/src/gateway.rs:137`（`narrow_to_mock`）、`:131`（`release_if_idle` 里调）。`tools/share-wire.test.mjs` 打真二进制验这条链 |
| **⑤ 静默自启** | boot 不再 `share/start`。只记 `{shareId, collection, readonly}`，界面出一个「上次没停止 / 继续分享」卡片，点了才起；起分享时可选监听地址（`0.0.0.0` / `127.0.0.1`），选的值记进 `share.json` 的 `host`，重启后按上次的地址恢复。 | `ui/lan-page.js:435-442`（继续分享卡片）、`:462`（地址下拉）、`:1089`（读 `#lpHost`）；`ui/lan-page.js:1202`（`doResume`）、`:1227`（`doForget`）。`verify-ui/check-collab.mjs` 里两处「重启后」都改成断言必须先点「继续分享」 |
| **⑥ 未认证即可耗尽资源** | 三层一起加约束。读取层：单行上限 8 KiB（`read_line_capped`）、头部上限 32 KiB、正文 16 KiB 分块读（不再按 `Content-Length` 预分配）、按路径给上限（分享 8 MiB / mock 16 MiB）。分派层：并发上限 128，超了直接 503；读超时 10 s **设置在 `read_request` 之前**。应用层：inbox 上限 200（到顶 429 `E_BUSY`），`commits/` 只保留最近 500 个。 | `backend/src/wire.rs:16/41/60`；`backend/src/gateway.rs:36/38/40/271/286`；`backend/src/share.rs:47/49/340/478`（`prune_commits`） |

## 建议项

| 建议 | 做法 |
|---|---|
| `openPair` 信任远端 `iterations` | 加 `KDF_MIN=50000` / `KDF_MAX=1000000`，`safeIter()` 把远端值夹进区间，`openPair` 与 `sealPair` 都过它（`ui/lan-sign.js:24-25/280/318/328`） |
| 加入时 `name` 可注入分隔注释 | `cleanName()`：剥 0x00–0x1f/0x7f、压空白、截 60 字符；`appendBlock` 与 `msgNew` 都用它，空名字回落「成员」（`ui/lan-collab.js:39`） |
| 「接受」不是 diff、原样追加、非原子 | ①预览时 `scanBody()` 体检正文：`< 路径`、行内 `@var =`、A 里没有的变量、`# @disabled`、`# @file_id`/`# @tag` 都列成黄条，`< path` 单独标红（`ui/lan-collab.js:152`，UI 在 `ui/lan-page.js:593-596`）；②预览时记下 A 的短哈希，采纳时若 A 变了就拒绝（乐观锁 `:664`/`:696`）；③写盘改原子写 `{atomic:true}` → `write_atomic`（`:702`） |
| `identity.json` 无 0600 / 非原子 / 损坏当没身份；`copies.json` 明文 | 新 sidecar 方法 `http/writeSecret`：临时文件 + `rename`，Unix 上 `0o600`（`backend/src/main.rs:314/329/424`）。UI 侧 `writeSecretJson()` 一律走它，`identity.json`、`copies.json`、`share.json` 都过这条（`ui/lan-page.js:104`）。`loadIdentity()` 区分「文件不存在」与「解析失败」，后者进 `S.identityBroken` 并在界面明说，不再静默当成没身份 |
| mock CORS 是 `*` + PNA | `origin_allowed()`：只认 localhost / `*.local` / 回环 / 私网 / 链路本地，命中才回显来源 + `Vary: Origin` + PNA；没有 `Origin`（curl/Postman）才给 `*`；公网来源一个 CORS 头都不给（`backend/src/mock.rs:446/469`）。`dev/mock-svc.mjs` 的桩也照同一套重写，并加了静态护栏防止退回 |
| `pending/<id>` 用含 `/` 的 Base64 | id 改成 64 字符 hex（`newToken()`，`ui/lan-page.js:131`）。同时把「token 既是 token 又是文件名」这个假设在 `safe_id` 与测试里钉死 |
| 分享响应带 CORS | 与 ② 同一条：`share.rs` 的 `send()` 不再发 ACAO |

## 需要你知道的两个取舍

1. **`copies.json` 结构没改，仍是明文 `token` / `pairKey`**，但文件现在是 `0600` + 原子写，且只在本机用户目录。要不要再叠一层（用口令派生的密钥加密这两个字段）我可以在下一版做——只是那样每次同步都要多一次 KDF，取舍交给你。
2. **`share/start` 的 RPC 兜底默认值仍是 `0.0.0.0`**。它不是写死的：UI 每次都显式传下拉框里选的值，默认选项就是 `0.0.0.0`（局域网分享的语义），`127.0.0.1` 是可选项，适合自己多开验一遍。如果你希望兜底值更保守（默认 `127.0.0.1`、要开才显式选），说一声我改，但那要重出二进制。

## 商店侧两条

- 1.2.1 / 1.1.1 两节 releaseNotes 里的字面 `/n/n` 已换成真换行。
- 候选 `description` 与 `localizations.zh-CN.description` 恢复了 fork 归属那句：「社区 fork，**不是上游插件的更新**，版本号是本 fork 自己的历史、与上游 0.2.0 不可比」。

## 验证

- `tools/all.mjs`：26 个测试文件全过（`verify` 124 项静态护栏、`lan-sign` 74、`lan-collab` 40、`lan-identity` 52、`importer` 40、`http-file` 36）。
- 真浏览器（Chromium，非 jsdom）：`check-render` 10、`check-unlock` 20、`check-lan` 31、`check-collab` 31、`check-mock` 47。
- 真二进制线格式：`mock-wire`、`share-wire`、`lan-gate` 在 win/mac/linux 三平台通过（`cross-platform`，commit `2457c3b`）。
- 产物：5 个 target + `release-candidates.json`；`windows-x64` sha256 `f392728bd1bdb3fe19f95f98925a0e1eb5631f242488994444b2db15cdc45860`、2,151,450 B；解包核对 `manifest.json`（`com.warren.polaris.api` / `1.2.5` / `warren`）与 `LICENSE`、`NOTICE`、`checksums.json` 齐全。

`#631`（1.2.4）可以由 1.2.5 取代后关掉；1.2.5 的自动化 PR 起来后我再把这份说明贴过去，或者你直接在这个 PR 里继续看也行。
需要 `/sign` 的话随时说。
