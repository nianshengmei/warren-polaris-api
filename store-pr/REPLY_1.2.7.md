# 1.2.7：两处实际使用中的问题已修

1.2.7 已发布（`tag v1.2.7` → `87c125a`，cross-platform 三平台绿，release 资产 6 个）。这一版不在复审清单里，是两个实际使用中遇到的问题，一并处理掉。下面所有行号都在 `87c125a` 上。

## 一、复制粘贴导致两段共用 `# @interface_id`

复制一整段请求会把身份行一起带过来，两段就成了同一个身份。侧栏判断「当前」是拿 `activeTab().savedId` 和 `r.id` 比，而 `r.id` 以前直接取 `interfaceId`，于是两条一起高亮；`openSaved()` 里 `state.tabs.find(t => t.savedId === r.id)` 命中第一条，点第二条打开的是第一条、保存也写回错段；调用历史按这个 id 归档，两段混进同一份记录。

`ui/http-identity.js` 里本来就有 `dedupe(text, doc)`（保留首个、其余换新 8 位 base36），也有单测，但没有任何 UI 调用它 —— 所以这个问题一直不会被自动修掉。

| 层 | 改动 | 位置 |
|---|---|---|
| 投影 | 组内去重：第一个沿用 `@interface_id`（跨会话稳定），重复的退回 `路径#行号`，再撞加 `~2`。侧栏只亮当前那一条，点哪条开哪条 | `ui/http-store.js:718` |
| 解析 | 跨段重复进 `warnings`，行号指向身份行本身（不是请求首行），并写明「保存时会自动换一个新的」 | `ui/http-file.js:736` |
| 侧栏 | 身份重复的条目加 `has-dup-id` + 左侧黄条 + `!` 记号，tooltip 带对方名字与身份值。状态条会被下一次「已载入」覆盖，记号不会。点开时再 toast 一句 | `ui/app.js:1094`、`ui/app.css:140` |
| 保存 | `doSave` 写盘前 `dedupeIds`：第一个不动、其余换新；文本同步回编辑区（不同步下次保存又写回旧的），光标按替换点修正；幂等；自动保存走同一条路 | `ui/http-editor.js:2303` |

## 二、面板与响应区不共用边界

`.pa-fe` 是 `.work` 内的绝对定位浮层，底边由 `layoutLayer()` 算成「贴着响应区上沿」。下把手以前只把 `S.feGrow` 从 `bottom` 里减掉，即把浮层往下吃：`--reqH` 没变、`.res-region` 也没变，响应区不是变小而是被盖住，总高不变 —— 所以拉大编辑器之后要再把 `.http` 拉回去才看得见结果。

现在两个把手改的是同一个数：

| 改动 | 位置 |
|---|---|
| 抽出 `reqBox()` / `currentReqH()` / `setReqH(h, commit)`，`MIN_REQ_H=80`、`MIN_RES_H=120`，用 `window.POLARIS_LAYOUT` 暴露给浮层；分隔条也改走 `setReqH`（以前自己夹一份 `r.height-120`，两个把手会给出两个答案） | `ui/app.js:3254` |
| 下把手拖 `setReqH`，每帧 `layoutLayer()` 重新量（响应区上沿已动）并 `syncGutter()` | `ui/http-editor.js:704` |
| 旧偏好里的 `feGrow` 在 `enterMode()` 里并进 `--reqH`，之后恒为 0，否则升级后那一截仍压着响应区 | `ui/http-editor.js:677` |
| 左右分栏没有上下可拉的量，把手 `off`；双击把手 `setReqH(240)` | `ui/http-editor.js:667` |

## 三、验证

- `tools/verify.mjs` **130** 项。S3.4 那一块改成守新契约：不许再用 `bottom` 吃掉响应区、两个把手必须共用 `setReqH`、`feGrow` 只作为迁移字段存在。
- `tools/project.test.mjs` 12 项：两段 / 三段同 id 的投影唯一性与告警条数。
- `verify-ui/check-dup-id.mjs` 13 项：侧栏只亮一条、条目带记号、点开时说清跟哪一段撞了；反向把 id 改回重复的，侧栏立刻亮两条（证明用例抓得住）。
- `verify-ui/check-dup-save.mjs` 12 项：真文件保存一次，后出现的那段换新 id、第一个保持原值、除 id 值外一字不动、连存两次文件不再变。
- `verify-ui/check-editor-split.mjs` 25 项：断言几何而不是调用顺序 —— 浮层底边 = 响应区上沿（≤2px）、请求区 +dy 响应区 −dy、两者之和 = split 高、拉到底响应区仍有 ≥112px 可视高度、双击回到 240、收起浮层后拖分隔条再展开仍贴着上沿、左右分栏把手隐藏；末尾把 `pane.style.bottom='0px'`（旧做法）复现一次，确认断言抓得住。
- 回归：render 10 / method-xss 15 / body-switch 21 / unlock 20 / lan 35 / collab 31。
- `tools/all.mjs` 26/26。

## 四、产物

- tag `v1.2.7`（annotated `ec81676` → `87c125a`），release 481264483，构建 run 49238171933 绿。
- 5 个 target 的 sha256 / size 与 `release-candidates.json` 逐项一致；windows 包 2160255 字节、包内 `manifest.json` 报 1.2.7、30 个文件、`checksums.json` 29 项全部对上，根目录只有 `LICENSE` / `NOTICE` / `manifest.json` / `checksums.json`。
- 仍是 misxzaiz/polaris-api v0.2.0 的派生（Apache-2.0），无新增依赖。
