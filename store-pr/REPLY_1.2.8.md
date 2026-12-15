# 1.2.8：没有 `@interface_id` 的段也能拿到身份

1.2.8 已发布（`tag v1.2.8` → `ff04921`，cross-platform 三平台绿）。这一版处理实际使用中发现的一处不一致：文件里有的请求段有 `# @interface_id`，有的没有，明明点过、也拿到 200 OK。下面所有行号都在 `ff04921` 上。

## 一、两条发送路径行为不一致

`# @interface_id` / `# @file_id` 不是解析时生成的，而是**表单 tab 的「发送」成功**时由 `POLARIS_HISTORY.record` 写入：先把身份行写进 `.http` 并等写盘成功，再往 `_history/<collection>/<id>.jsonl` 追加一行，历史里绝不能出现文件里没有的 id（`ui/app.js:2312` 的 `recordHistory`，唯一调用点在 `ui/app.js:2277` 的 `send`）。

而 `.http` 浮层里请求首行左侧的 ▶ 走的是另一条路：`runOne → runReq → POLARIS_API.runRaw`（`ui/http-editor.js:2812` 附近），只发请求、把结果渲染进响应框，不建 tab、不落身份、不记历史。所以响应是 200 OK，段里却始终没有身份行，历史也一次都没记过。同一文件里两种发送方式行为不一致。

另外 1.2.7 加的保存收口只处理**重复**的 `@interface_id`，不处理**没有**的，所以点侧栏、Ctrl+S 也不会补上。

## 二、改动

| 层 | 改动 | 位置 |
|---|---|---|
| 历史桥 | `POLARIS_DOCS` 开 `recordFromEditor`，复用同一个 `POLARIS_HISTORY` 实例；`changed` 时同步 tab 基线并让编辑器按 mtime 重读，与表单链路的 `afterRecord` 一致 | `ui/app.js:3553` |
| ▶ 运行 | `recordRun` 接在 `runRaw` 之后：先 `doSave(false)` 落盘（保存收口补齐身份行、行号与磁盘对齐），再拿新的解析结果去记历史。这时身份已在文件里，record 通常 `changed:false`，只追加 jsonl。`ensureFresh` 作为兜底留在桥里 | `ui/http-editor.js:2820`、`ui/http-editor.js:2812` |
| 身份纯函数 | 新增 `ensureIds`：文件头先补 `@file_id`（会把它下面所有行号往后推），重新解析后**从后往前**逐段补 `@interface_id`，后面的插入不影响前面段的行号；新 id 避开文件里已有的值，补完再交给 `dedupe` 收口。返回 `inserted` 明细，全部基于原文坐标 | `ui/http-identity.js:270` |
| 保存收口 | `dedupeIds` 扩展成「`ensureIds` 补齐 + `dedupe` 去重」；没有变化时自动保存不再多写一次盘 | `ui/http-editor.js:2249`、`ui/http-editor.js:2318` |
| 光标同步 | 插入整行与行内替换坐标基准不同：`applyInserted` 重放出中间文本，`adoptDedupedText` 分两步把 caret 推过去，编辑区与磁盘文本保持一致 | `ui/http-editor.js:2268`、`ui/http-editor.js:2284` |
| 提示 | 补了几个请求 / 换了哪些 id 的说明挪到写盘成功之后；放在写盘前会被 `afterSave` 的「已保存第 N 次」盖掉 | `ui/http-editor.js:2334`、`ui/http-editor.js:2364` |

只插入缺的那几行，**原有每一行一字不动**；再存一次不会重复插（幂等），CRLF 文件仍是纯 CRLF。

## 三、验证

- `tools/identity.test.mjs` 17 项，其中 4 项针对 `ensureIds`：补齐后解析读回、幂等、`inserted` 明细按原文坐标可重放出最终文本（编辑器靠它同步光标，坐标错了光标就跳）、补完再 `dedupe` 全文件仍唯一、CRLF 不混裸 LF。
- `tools/verify.mjs` 130 项，1.2.7 那一块补了 8 条护栏：`ensureIds` 必须先于 `dedupe`、插入行要同步回编辑区、`recordFromEditor` / `recordRun` 必须接在 `runRaw` 之后、记历史前先落盘。
- `verify-ui/check-ensure-ids.mjs` 24 项，真文件 + 真编辑器 + 真 ▶：三段拿到互不相同的 id、原有的 `wb166d49` 保持不动、除插入的身份行外其它行一字不动、光标仍停在同一处内容上、编辑器文本与磁盘一致、连存两次不变；点 ▶ 一次文件里出现身份行且 jsonl 记 1 条，再点一次追加到 2 条且 id 不变。
- 回归：`tools/all.mjs` 26/26；真 Chrome render 10 / method-xss 15 / body-switch 21 / unlock 20 / lan 35 / collab 31 / dup-id 13 / dup-save 12 / editor-split 25。

## 四、产物

- tag `v1.2.8`（annotated `8f40a1c` → `ff04921`），release 482553485，构建 run 49441472049 绿。
- 6 个资产齐全；5 个 target 的 sha256 / size 与 `release-candidates.json` 逐项一致；windows 包 2163377 字节、sha256 `148447ca…e0b12c13`，包内 `manifest.json` 报 1.2.8、30 个文件、`checksums.json` 29 项全部对上，根目录只有 `LICENSE` / `NOTICE` / `manifest.json` / `checksums.json`。
- 仍是 misxzaiz/polaris-api v0.2.0 的派生（Apache-2.0），无新增依赖。
