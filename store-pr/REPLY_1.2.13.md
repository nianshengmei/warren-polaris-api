# 1.2.13：一键导出接口文档（.http → 纯 Markdown）

1.2.13 已发布（`tag v1.2.13` → 本次提交，cross-platform 三平台绿）。这一版把工作区里已挂载的 `.http` 文件直接导成一份 Markdown 接口文档，产物是 `api_{时间}.md`；没有引入文档渲染器、CDN 或 vendor 目录，包体与打包白名单都不变。下面所有行号都在本次提交上。

## 一、做了什么

- **一键导出**：顶栏新增「▤ 接口文档」，点了之后逐个重读侧栏已挂载的 `.http` 文件，用 `POLARIS_HTTP.parseHttpFile` 重新解析出真源，格式化成 Markdown，再弹系统对话框选保存位置写出 `api_{时间}.md`。取消对话框就一个字节都不写。
- **重读真源而非表单投影**：`state.collections` 是给表单用的投影，会丢掉 `preScript` / `postScript` / `warnings`；导出改走 `DOCS.store.read(g.path)` 拿原始文本再解析，文档里的脚本、解析提醒与文件级变量都是完整的一份。
- **文档结构**：按文件分节、按 `@tag` 首次出现顺序分组，每个接口写方法、URL、`@interface_id`、请求头表格、请求体代码块、文件变量表与预请求/响应脚本；目录列出文件与分组及各自接口数。`{{var}}` 占位符原样保留不代值，表格单元格转义竖线与换行，代码围栏长度自适应正文里的反引号串。
- **不编造**：`.http` 源码里没有响应状态码与 schema，文档就不写这两项，结尾明确说明这一点。没有新增 Rust 命令，Windows 另存为的 `DefaultExt` 沿用 1.2.10 已改好的跟随 `ext` 逻辑。

## 二、改在哪

| 层 | 改动 | 位置 |
|---|---|---|
| 纯函数 | 新增 `ui/http-doc.js`，挂 `window.POLARIS_DOC`，同时 `module.exports` 供 Node 单测；`formatDoc` / `formatFile` / `formatRequest` 三层格式化，`normalizeFile` 同时收裸解析结果与 `{name,parsed}` 包裹形态 | `ui/http-doc.js:66`、`:98`、`:139`、`:167`、`:213` |
| 转义与围栏 | `cell` 转义 `\|` 并把换行压成 `<br>`；`fence` 扫描正文里最长的反引号串，围栏长度取 `Math.max(3, longest+1)`，请求体含 ``` 也不会截断代码块 | `ui/http-doc.js:30`、`:34` |
| 分组与语言 | `groupRequests` 按 `@tag` 首次出现顺序分组，空标签单独一组不显示标题；`langOf` 按 Content-Type / bodyType 选 json / xml / javascript / html | `ui/http-doc.js:87`、`:57` |
| 文件名 | `docFileName` 用本地时间生成 `api_YYYYMMDD_HHMMSS.md`，不含路径分隔符与空格 | `ui/http-doc.js:26` |
| 入口 | 顶栏按钮与脚本加载，顺序为 `http-export.js` → `http-doc.js` → `app.js` | `ui/index.html:30`、`:156` |
| 导出链路 | `doExportDoc` 重读并解析真源 → `D.formatDoc(files)` → `http/pickFile(mode:'save',ext:'md')` → `http/writeFile`；`p.cancelled \|\| !p.path` 时直接返回，读文件失败的条目跳过并在状态里报数 | `ui/app.js:3321` |
| 事件绑定 | `#exportDocBtn` 绑到 `doExportDoc` | `ui/app.js:3359` |
| 打包 | `dbx-plugin.toml` 的 `include = ["assets","ui","LICENSE","NOTICE"]` 未改，`http-doc.js` 随 `ui/` 进包 | `dbx-plugin.toml:9` |

## 三、怎么验

- `verify-ui/check-doc.mjs` 26 项真 Chrome + 真文件系统：工作区挂两个真实 `.http`（一个带 `@file_id` / `@interface_id` / 两个 `@tag` / 文件变量 / JSON 请求体 / 预请求与响应脚本，一个极简）加 dev-server 启动期补登记的示例文件；点顶栏按钮另存为 `api_{时间}.md` 后逐项验一级标题、生成时间、文件与接口统计、目录顺序、按文件/分组分节、方法 URL 原样保留 `{{var}}`、接口 ID 元信息表、请求头表格、`json` 代码块、脚本块、结尾汇总；断言文档里没有 `HTTP 200` / 响应体 / `responses:` 之类编造内容，也没有 `<script>`、CDN 或任何外链。再打桩让 `http/pickFile` 返回 `cancelled`，验取消后没有新增 md。全程无 JS 报错。
- `tools/doc.test.mjs` 21 项：文件名与时间口径、竖线/换行转义、自适应围栏、三种请求头形态、语言选择、坏数据容错、分组顺序、单接口与单文件结构、目录开关、标题覆盖、空工作区、不编造响应信息；最后用 `tools/fixtures/with-ids.http` 与 `handwritten.http` 两个真实 fixture 走完整解析 → 文档链路，逐个请求核对方法与 URL 都在。
- `tools/verify.mjs` 83 项，新增 1.2.13 组（`tools/verify.mjs:1354`）盯住纯函数导出与无宿主/DOM 依赖、脚本加载顺序、按钮入口、`DOCS.store.read` 重读真源、`pickFile` 先于 `writeFile`、取消不写、没有偷换浏览器下载，以及打包白名单未扩容、全仓无渲染器/CDN 引用；并要求 `doc.test.mjs` 登记进 `tools/all.mjs`、`check-doc.mjs` 登记进用例清单与 `package.json`。
- `tools/all.mjs` 20/20、`tools/store-meta.mjs` 版本一致；12 组真浏览器回归全绿（render 10 / method-xss 15 / body-switch 21 / dup-id 13 / dup-save 12 / ensure-ids 24 / editor-split 25 / rename 33 / export 45 / live-sync 39 / project 55 / doc 26）。

## 四、产物与当前状态

- tag `v1.2.13`（annotated `8c71e6c` → `ca50890`），release 496864144；cross-platform #80（run 51712161433）三平台绿，发布构建 #43（run 51713016602）`success`。首跑里 `Build darwin-arm64` 因 runner 排队 15 分钟被取消、发布资产 job 随之跳过，重跑失败 job 后五个构建 job 与发布资产 job 全部 success，没有改动代码或 tag。
- 6 个资产齐全；5 个 target 的 sha256 / size 与 `release-candidates.json`（1836 字节）逐项一致；windows 包 1971028 字节、sha256 `cec2799f…d9c4e`，已留一份在 `dist/`。包内 25 个文件（比上一版只多 `ui/http-doc.js`）、`manifest.json` 报 1.2.13、`checksums.json` 24 项全部对上；包内 `ui/index.html` 带 `#exportDocBtn` 与 `http-doc.js`、`ui/app.js` 带 `doExportDoc`、`ui/http-doc.js` 带 `formatDoc`，全包没有渲染器、CDN 或 vendor 目录，验收脚本未打包。
- 仍是 misxzaiz/polaris-api v0.2.0 的派生（Apache-2.0），`LICENSE` / `NOTICE` 在包根，无新增依赖；版本只升 patch。
