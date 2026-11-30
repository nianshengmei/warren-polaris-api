# mock 服务设计（目标版本 1.1.0）

> 目标：让写好的 `.http.mock` 变成一个真的能被前端、同事、手机访问的接口服务。
> 定位：本地开发工具，不是部署方案，不是代理抓包工具。

## 1. 一句话口径

**一个 `.http.mock` 文件 = 一个 collection = 一组 mock 路由；文件里分隔线下面写的是「返回什么」，不是「请求什么」。**

这条决定了后面所有设计：文件即真源、复用 `.http` 语法、走同一处挂载、三层开关直接落成文件里的注释。

## 2. 文件形态

命名：`foo.http.mock`。双扩展名的用意是「一份 `.http` 的 mock 版」，在资源管理器和 IDE 里也一眼能看出从属关系。

```http
# @file_id mock0001
# 用户服务 mock —— 一个 .http.mock 就是一个 collection
# 每个 ### 段是一条 mock 路由；分隔线下面写的是「返回什么」

@defaultName = 张三

### 用户详情
# @interface_id u7x2k9ab
# @status 200
# @delay 120
# 路径里的 {{id}} 是路径参数，会回填到响应体
GET /v1/users/{{id}}
Content-Type: application/json

{"code":0,"data":{"id":"{{id}}","name":"{{defaultName}}"}}

### 创建用户
# @interface_id p3m8n2cd
# @status 201
POST /v1/users
Content-Type: application/json

{"code":0,"data":{"id":"{{$guid}}"}}

### 订单列表（暂时没实现，先关掉）
# @interface_id o9k1z4ef
# @disabled
GET /v1/users/{{id}}/orders
Content-Type: application/json

{"code":0,"data":[]}
```

与 `.http` 的差异只有三处，别的全部一样（`###` 分隔、`@变量`、`{{}}` 插值、`# @指令`、文件身份行）：

| 位置 | `.http` | `.http.mock` |
|---|---|---|
| 请求行 | `GET {{baseUrl}}/v1/users` | `GET /v1/users/{{id}}`（只写路径） |
| 头区 | 请求头 | **响应头** |
| 空行之后 | 请求体 | **响应体** |

### 2.1 指令表

| 指令 | 作用域 | 含义 | 默认 |
|---|---|---|---|
| `# @file_id` | 首段之前 | 文件身份，与 `.http` 同一套编号规则 | 新建时自动生成 |
| `@name = value` | 首段之前 | 文件级变量，响应体里 `{{name}}` 求值 | — |
| `# @interface_id` | 段内 | 接口身份，**进访问日志**，与真实请求共用一套 id 空间 | 新建段自动生成 |
| `# @status` | 段内 | 响应状态码 | `200` |
| `# @delay` | 段内 | 延迟毫秒，上限 30000 | `0` |
| `# @disabled` | 段内 | 关闭这条路由 | 启用 |
| `# @disabled` | **首段之前** | 关闭整个 collection | 启用 |

`# @disabled` 放在文件头就是 collection 级开关，放在段内就是接口级开关——**同一个指令两个作用域**，不用发明两套语法。UI 上的开关直接改这一行注释并写回文件，所以开关状态跟着仓库走，同事拉下来看到的是同一个状态。

`# @name` 在 mock 里忽略（mock 不涉及跨请求引用），保留只为兼容从 `.http` 拷过来的段落。

## 3. 解析

不能直接拿 `parseHttpFile` 用：它会把 header 当请求头、把 body 当请求体、把「方法 + URL」当成要发的请求。但骨架完全一样，所以加一个 mode：

```
parseHttpFile(text, { mode: 'mock' }) → {
  fileId, disabled, variables,
  routes: [{ title, method, path, status, delay, disabled,
             headers, body, interfaceId, line, warnings }],
  warnings
}
```

改动量约 40 行 + 若干 warning 分支，`segments()`、变量扫描、身份行校验、指令扫描全部复用。

### 3.1 路径规则

- 请求行必须是 `METHOD /path`，path 以 `/` 开头
- 写了完整 URL（`http://x/v1/y`）或带 `{{baseUrl}}` 前缀 → 剥掉 scheme+host（含首个 `{{...}}` 段），剩下的当路径
- `{{name}}` 出现在 path 里 = **路径参数**，匹配任意不含 `/` 的段，捕获值绑定到响应体求值上下文；`:name` 作为等价写法也接受
- 查询串不参与匹配（`?a=1` 与 `?a=2` 是同一条路由）
- 末尾 `/` 不敏感：`/v1/users` 与 `/v1/users/` 等价

### 3.2 冲突判定

冲突键 = `METHOD + 规范化后的 path`。

- **文件内重复**：保存时行内标红 + 浮层底部 `⚠ 冲突 1 条`，文件照常保存（用户可能正在编辑），但该 collection 不允许启用
- **跨文件重复**：启动 / 重载时弹窗，列出双方（文件名 + 行号 + 段标题），三个选项——改路径 / 给其中一个加 `# @disabled` / 取消启动
- **冲突时两边都不挂**，避免"打了半天打到别人文件的路由"

## 4. 路由表与三层开关

| 层 | 开关形态 | 行为 |
|---|---|---|
| 全局 | 管理页总开关 | **停监听**（端口释放），前端立刻知道服务没开 |
| collection | 文件头 `# @disabled` | 该文件所有路由不注册，返回 404 且 `reason:"disabled"` |
| 接口 | 段内 `# @disabled` | 该路由不注册，返回 404 且 `reason:"disabled"` |

`reason` 区分很重要：`no-route` 是"你路径写错了"，`disabled` 是"我故意关的"。混在一起会让前端白排查半天。

**路由表的来源**：解析在 JS 侧（现有 `parseHttpFile`），Rust 侧不认 `.http` 语法。所以是 UI 解析完把 `routes[]` 通过 `mock/reload` 下发给 sidecar，sidecar 只做"查表 + 回包"。Rust 里不重写解析器——这是本设计最重要的一个取舍，避免两套语法解析器互相漂移。

**数据来源同样是 `wpa-workspace.json`**：只对已挂载的 `.http.mock` 建路由，不扫目录。口径与侧栏完全一致。

**热重载**：文件保存 → 重新解析 → `mock/reload` → `Arc<RwLock<RouteTable>>` 换表。不重启服务，正在飞的请求不受影响。

## 5. 服务

- `tiny_http`（同步、约 100 KB）。**不能引 tokio**：现有 reqwest 是 `blocking` feature，混两种并发模型会很难看，包体积也涨
- 独立线程 + `Arc<RwLock<RouteTable>>`，**绝不阻塞 PluginServer 的 stdio 主循环**
- 默认 `127.0.0.1:8787`，占用则 +1 递增到 8797，UI 显示实际端口
- 「允许局域网访问」开关 → 绑 `0.0.0.0`，需一次确认，开启后 UI 常驻提示，并列出本机网卡 IP 供复制
- 生命周期跟工作台：关掉 DBX，服务就停。不做独立常驻进程（安装服务、单实例锁、开机自启是另一个量级的工程）

### 5.1 CORS（不做就等于不能用）

前端 dev server 在 `localhost:5173` 调 `localhost:8787` 是跨域。必须一次做全：

- `Access-Control-Allow-Origin: *`
- `OPTIONS` 预检直接 204，带 `allow-methods` / `allow-headers`
- `Access-Control-Expose-Headers: *`，否则前端读不到自定义响应头
- `Access-Control-Allow-Private-Network: true`（Chrome 对 localhost→localhost 的要求）

### 5.2 未命中

```json
{ "mock": "miss", "method": "GET", "path": "/v1/user",
  "reason": "no-route",
  "candidates": ["/v1/users/{{id}}", "/v1/users"] }
```

候选按路径编辑距离排序，取前 3 条。日志里同样记一条（未命中往往就是排查的起点）。

## 6. 访问日志

**只存六列，不存 body、不存 header**：

```json
{"at":1764550000123,"ip":"192.168.1.7","method":"GET","path":"/v1/users/u_1001","interfaceId":"u7x2k9ab","status":200,"ms":118}
```

比要求的四列多了 `status` 和 `ms`——少这两个字段，日志里"命中"和"404"长得一样，等于没用。仍然极简，一行不到 200 字节。

- 位置：映射文件同目录下 `_mock/history.jsonl`
- 裁剪：保留最近 200 行，超出时重写（`_results/` 刚因为无限增长改过，这里从一开始就设上限）
- 管理页可一键清空
- 这是「访问日志」，与 `_history/` 的「调用结果历史」是两回事：后者存响应体快照，前者只存谁在什么时候打了哪条

## 7. 界面

### 7.1 侧栏

- `.http.mock` 文件与 `.http` **走同一处挂载**（都进 `wpa-workspace.json`），节点上带 `MOCK` 徽标 + 紫色左边条
- 展开显示该文件的路由（`● GET /v1/users/{{id}}`，实心点=启用，空心=关闭）
- 点击 → 打开 mock 浮层（源码式）；点击里的某条路由 → 浮层滚到该段

### 7.2 tab 模型

两类 tab，**共用同一个浮层容器，只换模式**（不是两套编辑器）：

| | `.http` tab | `.http.mock` tab |
|---|---|---|
| 浮层工具栏 | 保存 / 另存为 / ▶▶ 全部运行 / 自动保存 / 收起 | 保存 / 自动保存 / ⟳ 重载路由 / **→ 生成 .http** / ⏻ 启停本 collection / 收起 |
| 行号槽 | `▶` 运行该请求、`▤` 转表单 | `●`/`○` 启停该路由、`▤` 跳到管理页对应行 |
| 底部状态 | 请求 N 个 · 环境 · ⚠ 提示 | 路由 N 条 / 启用 M 条 · 监听 `127.0.0.1:8787` · 冲突 0 |
| 高亮 | 现有 `hlLine` | 同一套，另加 `# @status`/`# @delay`/`# @disabled` 指令着色，body 按 `Content-Type` 着色 |

`file_id`、行号、折叠、自动保存、冲突提示、字号缩放、拖拽调尺寸全部原样继承——这套东西在 S2.5/0.9.x 已经磨了很久，不重写。

### 7.3 MOCK 管理页

入口：顶栏 tab（`MOCK`）+ 侧栏底部一项。**不要再往侧栏顶部加图标**（1.0.0 刚把那四个删掉）。

内容自上而下：

1. **服务状态条**：总开关、`127.0.0.1:8787`、绑定地址（本机 / 局域网）、状态灯、本机 IP 列表（点击复制）
2. **冲突横幅**（有才显示）：红条，列出冲突双方，点开定位到源文件行
3. **collection 表**：文件名 · 路由数 · 启用数 · 最近命中时间 · 总开关（写回 `# @disabled`）
4. **路由表**：方法 · 路径 · 状态码 · 延迟 · 接口 id · 命中次数 · 开关（写回段内 `# @disabled`）
5. **访问日志**：时间 · IP · 方法 · 路径 · 接口 id · 状态 · 耗时，1s 轮询刷新，可清空

### 7.4 一键生成 .http

在 mock 浮层工具栏，或 mock 文件节点右键。

- 目标：`foo.http.mock` → `foo.http`
- **不存在**：新建，带 `# @file_id <新生成>`，每个路由一段
- **已存在**：**追加**到文件末尾，段名 `[mock] 用户详情`，前面补一个空行；**绝不覆盖**
- 请求行写 `GET {{mockBase}}/v1/users/{{id}}`；文件头没有 `@mockBase` 就补一行 `@mockBase = http://127.0.0.1:8787`
- 头：`Accept: application/json`，`Content-Type` 取 mock 段的响应 Content-Type
- **不写请求体**——mock 的 body 是响应体，塞成请求体是错的
- 生成后自动打开新 tab 并挂载（沿用"打开即挂载"）

### 7.5 问号按钮与教程弹层

**位置**：浮层工具栏最右侧、管理页标题右侧，各放一个圆形 `?`。尺寸 18px、弱色（`--fg-dim`），不能和主按钮抢注意力。

**两处教程内容不同**，同一套弹层容器只换数据：

| 位置 | 标题 | 教什么 |
|---|---|---|
| `.http.mock` 浮层 | 怎么写出第一条 mock | 文件结构 → 指令表 → 路径参数 → 三层开关 → 一键生成 `.http` |
| MOCK 管理页 | 怎么让同事连上 | 启动/停监听、把地址发给同事、404 的两种 `reason` 怎么区分、`@disabled` 与总开关的区别 |

**关键设计：教程是「可执行」的，不是一段说明文。**

每个代码块右下角给两个动作：

- **复制** —— 拷到剪贴板
- **插入** —— 把这一段追加到当前 `.http.mock` 末尾（自动补空行、自动生成新的 `@interface_id`），插完光标停在段首、浮层滚过去

只给「复制」等于让新手自己贴、自己改 id、自己算空行，一步出错就卡住。既然解析器、身份生成、行号跳转全都现成，就没有理由不做「插入」。

弹层结构：

```
┌────────────────────────────────────────┐
│ 怎么写出第一条 mock               ? ✕ │
├──────────┬─────────────────────────────┤
│ ① 文件结构 │  说明文字 + 代码块 [复制][插入] │
│ ② 指令表   │                             │
│ ③ 路径参数 │                             │
│ ④ 三层开关 │                             │
│ ⑤ 生成 .http│                            │
└──────────┴─────────────────────────────┘
```

- 左侧是步骤目录，右侧滚动；宽 560px，高 `min(70vh, 520px)`
- `Esc` / 点遮罩 / `✕` 关闭；关闭状态记进 storage（`mock.tutorial.seen.<mode>`）
- **首次进入 mock 浮层自动弹一次**（只一次，之后靠 `?` 手动开）。不自动弹的话没人会去点那个问号

**防漂移**：教程里的示例必须能通过真实解析器。实现上把教程内容抽成 `ui/mock-tutorial.js` 导出纯数据（`steps[{title, html, code}]`），`tools/verify.mjs` 里加一条断言：

```
每个 step.code 都要 parseHttpFile(code, {mode:'mock'}) 成功且 routes.length > 0
```

这样以后谁改了语法而忘了改教程，测试就会红。**教程教错了比没有教程更糟**，这条断言值这几十行。

## 8. sidecar 新增命令

| 命令 | 入参 | 出参 |
|---|---|---|
| `mock/start` | `{host, port, routes[]}` | `{host, port, conflicts[]}` |
| `mock/stop` | — | `{ok}` |
| `mock/reload` | `{routes[]}` | `{count, conflicts[]}` |
| `mock/status` | `{since?}` | `{running, host, port, counters, log[]}` |
| `mock/clearLog` | — | `{ok}` |

`mock/status` 带 `since`（上次拿到的最大 seq）实现增量拉取，UI 1s 轮询。不上 SSE——服务虽然开着 HTTP，但让 UI 走另一条通道反而更绕。

## 9. 与既有口径的关系

| 口径 | 本设计如何遵守 |
|---|---|
| 只认映射，不扫目录 | mock 只对已挂载的 `.http.mock` 建路由 |
| 文件即真源 | 路由、开关、状态码全在文件里；storage 只存端口和绑定地址 |
| 打开即挂载 | 生成 `.http`、新建 mock 文件后都自动登记 |
| 不隐式覆盖 | 冲突两边都不挂；生成 `.http` 只追加不覆盖 |
| 身份体系 | `@file_id` / `@interface_id` 与 `.http` 共用一套，日志按 interfaceId 归档 |

## 10. 验收

`tools/mock.test.mjs`（spawn 真 sidecar，20 项）：命中 / 自定义状态码 / 延迟 / 路径参数回填 / 未命中 404 带候选 / 接口级 `@disabled` / collection 级 `@disabled` / OPTIONS 204 / 三个 CORS 头 / 跨文件冲突两边都不挂 / 冲突修正后重载成功 / 端口占用自动 +1 / stop 后端口释放 / 重启复用端口 / 日志超 200 行裁剪 / 日志只有 6 个字段 / `{{$guid}}` 求值 / 非 JSON body 原样返回 / 非法 `@status` 降级不崩。

`verify-ui/check-mock.mjs`：侧栏 MOCK 徽标、点开是 mock 模式浮层、行号槽是 `●/○`、切开关写回文件、生成 `.http` 后新 tab 且自动挂载、管理页三层开关、冲突弹窗、`?` 按钮弹出教程、教程「插入」后文件多出可解析的段落。

## 11. 风险与未决

1. **`.http.mock` 与旧版本插件**：老版本会把映射里的 `.http.mock` 当 `.http` 解析，显示成一个 0 请求的空 collection。1.1.0 起按扩展名分流；老版本无解，只能靠版本说明提示。
2. **UI 与 sidecar 版本错位**：路由表由 UI 下发，若 UI 是新的、sidecar 是旧的，`mock/start` 会报 unknown command——命令入口统一做能力探测，缺能力就禁用整个 mock 面板。
3. **局域网暴露**：手写返回没有真实凭据风险，但仍是明文 + 无鉴权。默认 `127.0.0.1`，开 LAN 需确认，公共网络下提示风险。
4. **1.1.0 排期**：1.0.0 发布说明写了"之后只做修复不加新面板"，本功能新增整块界面，属 1.1.0，需同步改 README 与 plan 里的那句话。
5. 待定：端口默认 8787 是否合适（与 dev-server 的 8899 不冲突）；日志是否默认写进 `.gitignore`。

## 12. 排期

| 块 | 天 |
|---|---|
| 解析器 mock 模式 + 指令 + 冲突检测 | 1 |
| sidecar：tiny_http + 路由表 + CORS + 日志 + 端口回退 | 1.5 |
| 浮层 mock 模式（工具栏、gutter、着色） | 1 |
| 管理页（状态 / collection / 路由 / 日志） | 1.5 |
| 侧栏 MOCK 节点 + 扩展名分流 + 同一挂载 | 0.5 |
| 一键生成 `.http` | 0.5 |
| 教程内容 + 弹层 + 插入 | 0.5 |
| 局域网开关 + IP 展示 | 0.5 |
| 测试 | 1 |

合计 **8 天**。可先交 4 天的「本机可调通」版本（解析 + 服务 + 浮层 + 侧栏），再补管理页、教程与局域网。
