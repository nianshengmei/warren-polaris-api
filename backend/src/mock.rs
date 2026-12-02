// backend/src/mock.rs — 把 .http.mock 里的路由变成真能被访问的 HTTP 接口。
//
// 设计取舍（见 docs/design-mock.md）：
//   · 零新依赖：手写极小 HTTP/1.1，**不引 tiny_http/axum**。
//     CI 是 `cargo build --locked`，加依赖就要动 Cargo.lock，而本地没有 cargo 能验证；
//     另外现有 reqwest 是 blocking feature，混进 tokio 会让两种并发模型打架。
//   · 每连接 `Connection: close`：不实现 keep-alive/chunked，换来实现足够小、不会有半包问题。
//   · 路由表由 UI 下发（UI 侧才有 .http 解析器），这里只负责「查表 + 回包」。
//     两套语法解析器会漂移，这是本文件最重要的一条边界。
//   · 监听不在这里：1.2.1 起 mock 和局域网分享共用一个 TcpListener（gateway.rs），
//     请求由 gateway 读好再交给 handle()。本文件因此**不知道端口号怎么来的**，
//     只负责「这个请求要不要给它 mock 的响应」。
//   · 共用端口的代价是要自己把门：mock 没启动 → 404 mock:off；没开局域网 → 403。

use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::net::{IpAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::wire::Request as Req;

/// 访问日志上限。`_results/` 刚因为无限增长改过，这里从一开始就设死。
const LOG_CAP: usize = 200;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const DELAY_MAX_MS: u64 = 30_000;

/* ===================== 路由 ===================== */

#[derive(Clone, Debug)]
enum Seg {
    Lit(String),
    Param(String),
}

#[derive(Clone, Debug)]
pub struct Route {
    pub method: String,
    pub path: String,
    pub segments: Vec<Seg>,
    pub status: u16,
    pub delay_ms: u64,
    pub headers: Vec<(String, String)>,
    pub body: String,
    pub vars: Vec<(String, String)>,
    pub interface_id: String,
    pub enabled: bool,
    pub source: String,
}

fn split_segments(path: &str) -> Vec<Seg> {
    let mut out = Vec::new();
    for part in path.split('/') {
        if part.is_empty() {
            continue;
        }
        // {{name}} 与 :name 都是路径参数（前者是主写法，后者兼容 Express 习惯）
        let mut is_param = false;
        let mut name = String::new();
        if let Some(rest) = part.strip_prefix("{{") {
            if let Some(end) = rest.find("}}") {
                let inner = &rest[..end];
                // 只认整段就是 {{name}} 的写法；{{baseUrl}}/v1 这种已由 UI 从路径里剥掉
                if !inner.is_empty() && !inner.starts_with('$') && end + 4 == part.len() {
                    is_param = true;
                    name = inner.trim().to_string();
                }
            }
        } else if let Some(rest) = part.strip_prefix(':') {
            if !rest.is_empty() && rest.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-') {
                is_param = true;
                name = rest.to_string();
            }
        }
        if is_param {
            out.push(Seg::Param(name));
        } else {
            out.push(Seg::Lit(part.to_string()));
        }
    }
    out
}

fn str_of(v: &Value, k: &str) -> String {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

/// UI 下发的一条路由 JSON → Route。
/// 约定（与 docs/design-mock.md 第 8 节一致）：
///   { method, path, status, delay, headers:[{k,v}], body, vars:{k:v},
///     interfaceId, disabled, source }
pub fn route_from_json(v: &Value) -> Option<Route> {
    let method = str_of(v, "method").to_uppercase();
    let mut path = str_of(v, "path");
    if method.is_empty() || path.is_empty() {
        return None;
    }
    if !path.starts_with('/') {
        path.insert(0, '/');
    }
    if path.len() > 1 {
        path = path.trim_end_matches('/').to_string();
        if path.is_empty() {
            path = "/".to_string();
        }
    }

    let status = v.get("status").and_then(|x| x.as_u64()).unwrap_or(200);
    let status = if (100..=599).contains(&status) { status as u16 } else { 200 };
    let delay_ms = v.get("delay").and_then(|x| x.as_u64()).unwrap_or(0).min(DELAY_MAX_MS);

    let mut headers = Vec::new();
    if let Some(arr) = v.get("headers").and_then(|x| x.as_array()) {
        for h in arr {
            let k = str_of(h, "k");
            if k.is_empty() {
                continue;
            }
            headers.push((k, str_of(h, "v")));
        }
    }

    let mut vars = Vec::new();
    if let Some(obj) = v.get("vars").and_then(|x| x.as_object()) {
        for (k, val) in obj {
            vars.push((k.clone(), val.as_str().unwrap_or("").to_string()));
        }
    }

    Some(Route {
        segments: split_segments(&path),
        method,
        path,
        status,
        delay_ms,
        headers,
        body: str_of(v, "body"),
        vars,
        interface_id: str_of(v, "interfaceId"),
        // 缺省视为启用：UI 只下发 disabled 的才置 false
        enabled: !v.get("disabled").and_then(|x| x.as_bool()).unwrap_or(false),
        source: str_of(v, "source"),
    })
}

pub fn routes_from_json(v: &Value) -> Vec<Route> {
    v.as_array()
        .map(|arr| arr.iter().filter_map(route_from_json).collect())
        .unwrap_or_default()
}

/* ===================== 状态 ===================== */

struct State {
    running: AtomicBool,
    host: Mutex<String>,
    port: AtomicU64,
    table: RwLock<Vec<Route>>,
    log: Mutex<VecDeque<Value>>,
    seq: AtomicU64,
    hits: Mutex<HashMap<String, u64>>,
}

fn state() -> &'static State {
    static S: OnceLock<State> = OnceLock::new();
    S.get_or_init(|| State {
        running: AtomicBool::new(false),
        host: Mutex::new("127.0.0.1".to_string()),
        port: AtomicU64::new(0),
        table: RwLock::new(Vec::new()),
        log: Mutex::new(VecDeque::new()),
        seq: AtomicU64::new(0),
        hits: Mutex::new(HashMap::new()),
    })
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/* ===================== 启动 / 停止 ===================== */

pub fn start(host: &str, want_port: u16, routes: Value) -> Result<Value, String> {
    let bind_host = if host.trim().is_empty() { "127.0.0.1" } else { host.trim() };
    let table = routes_from_json(&routes);

    /* 监听由 gateway 统一持有（一个端口同时服务 mock 和分享）。这里只声明：
       「我要的这个暴露面能覆盖到吗」，端口以实际返回的为准。
       不调 stop()：已经起来就复用，省掉一次关端口/抢端口的抖动。 */
    let info = crate::gateway::ensure(bind_host, want_port)?;
    let port = info.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;

    {
        let st = state();
        *st.table.write().unwrap_or_else(|e| e.into_inner()) = table.clone();
        *st.host.lock().unwrap_or_else(|e| e.into_inner()) = bind_host.to_string();
        st.port.store(port as u64, Ordering::SeqCst);
        st.running.store(true, Ordering::SeqCst);
        st.hits.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    Ok(json!({
        "running": true,
        "host": bind_host,
        "port": port,
        "routes": count_enabled(&table),
        "reused": info.get("reused").cloned().unwrap_or(json!(false)),
        "shared": crate::share::is_running(),
    }))
}

fn count_enabled(t: &[Route]) -> usize {
    t.iter().filter(|r| r.enabled).count()
}

pub fn is_running() -> bool {
    state().running.load(Ordering::SeqCst)
}

/// mock 自己希望的绑定地址（start 时声明的那个）。
/// gateway 在分享停掉、只剩 mock 时用它决定要不要把 0.0.0.0 缩回回环。
pub fn want_host() -> String {
    state().host.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn stop() -> Value {
    /* 只关自己的开关；监听是共用的，得等分享也停了才还端口。 */
    mark_stopped();
    crate::gateway::release_if_idle();
    json!({ "ok": true })
}

fn mark_stopped() {
    let st = state();
    st.running.store(false, Ordering::SeqCst);
    st.port.store(0, Ordering::SeqCst);
}

pub fn reload(routes: Value) -> Value {
    let table = routes_from_json(&routes);
    {
        let st = state();
        *st.table.write().unwrap_or_else(|e| e.into_inner()) = table.clone();
    }
    json!({ "count": count_enabled(&table), "total": table.len() })
}

pub fn clear_log() -> Value {
    state().log.lock().unwrap_or_else(|e| e.into_inner()).clear();
    json!({ "ok": true })
}

/// since 是上次拿到的最大 seq，用来做增量拉取（UI 每秒轮询一次）。
pub fn status(since: u64) -> Value {
    let st = state();
    let host = st.host.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let port = st.port.load(Ordering::SeqCst) as u16;
    let log: Vec<Value> = st
        .log
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|e| e.get("seq").and_then(|x| x.as_u64()).unwrap_or(0) > since)
        .cloned()
        .collect();
    let hits = st.hits.lock().unwrap_or_else(|e| e.into_inner()).clone();
    json!({
        "running": st.running.load(Ordering::SeqCst),
        "host": host,
        "port": port,
        /* 监听是共用的：actualHost 才是端口真正的暴露面（分享开着时是 0.0.0.0），
           host 是 mock 自己的意图（决定要不要放行局域网来源）。 */
        "listenHost": crate::gateway::host(),
        "shared": crate::share::is_running(),
        "lan": is_lan(),
        "seq": st.seq.load(Ordering::SeqCst),
        "log": log,
        "hits": hits,
    })
}

/* ===================== 请求处理 ===================== */

pub fn handle(mut stream: TcpStream, req: Req, peer: String) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    /* 预检放在所有门禁之前：预检只回答"许不许发"，真正的判定在它后面那个请求上。
       如果预检就回 404/403，浏览器只会显示一句 CORS 错误，用户看不到
       「mock 没启动」这种人话。所以预检一次给全，让真实请求去拿可读的错误。 */
    if req.method == "OPTIONS" {
        let mut head = Vec::new();
        head.push("HTTP/1.1 204 No Content".to_string());
        head.extend(cors_headers(&req));
        head.push("Content-Length: 0".to_string());
        head.push("Connection: close".to_string());
        write_head(&mut stream, &head);
        return;
    }

    /* 门禁一：开关。端口在听，只说明有人在听（可能是分享，也可能两者都在），
       不代表 mock 能用。这里必须明确回「没启动」，不能当成 404 路径没匹配。 */
    if !is_running() {
        let body = json!({
            "mock": "off",
            "method": &req.method,
            "path": &req.path,
            "hint": "端口在监听，但 mock 服务没启动。点顶栏 ◎ MOCK → 启动服务。",
        })
        .to_string();
        respond_json(&mut stream, 404, &body, &req, None);
        return;
    }

    /* 门禁二：来源。共用监听之后端口可能是 0.0.0.0（因为同时在分享），
       不挡的话整层楼都能打你本机的 mock（里面有假数据和 token）。
       只有 mock 自己显式开了「局域网」才放行非本机来源。 */
    if !is_lan() && !is_loopback(&peer) {
        let body = json!({
            "mock": "local-only",
            "peer": peer,
            "hint": "mock 默认只对本机开放。要发给同事，在 MOCK 面板里打开「局域网」。",
        })
        .to_string();
        respond_json(&mut stream, 403, &body, &req, None);
        return;
    }

    let started = Instant::now();

    let st = state();
    let table = st.table.read().unwrap_or_else(|e| e.into_inner()).clone();
    let found = match_route(&table, &req.method, &req.path);

    match found {
        Hit::Found(route, params) => {
            if route.delay_ms > 0 {
                thread::sleep(Duration::from_millis(route.delay_ms));
            }
            let body = render(&route.body, &params, &route.vars);
            bump_hit(&route);
            let ms = started.elapsed().as_millis() as u64;
            log_push(&req, &route.interface_id, route.status, ms, &peer);

            let mut head = Vec::new();
            head.push(format!("HTTP/1.1 {} {}", route.status, status_text(route.status)));
            let mut has_type = false;
            for (k, v) in &route.headers {
                if k.eq_ignore_ascii_case("content-length") {
                    continue; // 由我们自己写，避免用户写错导致截断
                }
                if k.eq_ignore_ascii_case("content-type") {
                    has_type = true;
                }
                if k.eq_ignore_ascii_case("connection") || k.eq_ignore_ascii_case("access-control-allow-origin") {
                    continue;
                }
                head.push(format!("{}: {}", k, v));
            }
            if !has_type {
                head.push("Content-Type: application/json; charset=utf-8".to_string());
            }
            head.extend(cors_headers(&req));
            head.push(format!("Content-Length: {}", body.as_bytes().len()));
            head.push("Connection: close".to_string());
            head.push(format!("X-Mock-Route: {}", route.path));
            write_head(&mut stream, &head);
            write_all(&mut stream, body.as_bytes());
        }
        Hit::Disabled(route) => {
            log_push(&req, &route.interface_id, 404, started.elapsed().as_millis() as u64, &peer);
            let body = json!({
                "mock": "miss",
                "method": req.method,
                "path": req.path,
                "reason": "disabled",
                "hint": "这条路由被 # @disabled 关掉了（不是路径写错）",
                "route": route.path,
                "source": route.source,
            })
            .to_string();
            respond_json(&mut stream, 404, &body, &req, None);
        }
        Hit::Miss => {
            let cands = candidates(&table, &req.path);
            log_push(&req, "", 404, started.elapsed().as_millis() as u64, &peer);
            let body = json!({
                "mock": "miss",
                "method": req.method,
                "path": req.path,
                "reason": "no-route",
                "candidates": cands,
            })
            .to_string();
            respond_json(&mut stream, 404, &body, &req, None);
        }
    }
}

fn write_all(stream: &mut TcpStream, bytes: &[u8]) {
    let _ = stream.write_all(bytes);
    let _ = stream.flush();
}

fn respond_json(stream: &mut TcpStream, status: u16, body: &str, req: &Req, extra: Option<(&str, &str)>) {
    let mut head = Vec::new();
    head.push(format!("HTTP/1.1 {} {}", status, status_text(status)));
    head.push("Content-Type: application/json; charset=utf-8".to_string());
    head.extend(cors_headers(req));
    if let Some((k, v)) = extra {
        head.push(format!("{}: {}", k, v));
    }
    head.push(format!("Content-Length: {}", body.as_bytes().len()));
    head.push("Connection: close".to_string());
    write_head(stream, &head);
    write_all(stream, body.as_bytes());
}

/// 写响应头，并在末尾补上「空行」。
///
/// 这里踩过一次：`head.join("\r\n")` 只会在**行与行之间**插 CRLF，最后一行后面
/// 什么都没有；再补一个 `\r\n` 只是把这行结束掉，凑不出 head 与 body 之间的那个
/// 空行。HTTP/1.1 要求的是 `...\r\n\r\n`，少一个，客户端就会接着把 body 的第一行
/// 当响应头解析 —— curl 报 `transfer closed with N bytes remaining to read`，
/// Hoppscotch 报 `invalid character in response header key`，Postman 报解析失败。
/// 所以统一只走这一个函数，别再手写 `join` + `\r\n`。
fn write_head(stream: &mut TcpStream, head: &[String]) {
    let mut buf = head.join("\r\n");
    buf.push_str("\r\n\r\n");
    write_all(stream, buf.as_bytes());
}

/// 浏览器页面的来源是否「跟这台机器同处内网」。
///
/// 以前一律 `Allow-Origin: *` + `Allow-Private-Network: true`：互联网上任何一个
/// 网页都能 fetch `http://127.0.0.1:8787/...`（PNA 就是干这个的），读走 mock 的响应，
/// 还能用 404 提示把本机 mock 有哪些路由探出来。mock 是给开发者自测用的，
/// 没有理由对公网页面开放。
fn origin_allowed(origin: &str) -> bool {
    let rest = match origin.split_once("://") {
        Some((_, r)) => r,
        None => return false,
    };
    let host = rest.split('/').next().unwrap_or("");
    // 去掉端口；IPv6 的 [::1]:8787 也要能处理
    let host = if let Some(end) = host.rfind(']') {
        &host[..=end]
    } else {
        host.split(':').next().unwrap_or("")
    };
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".local") {
        return true;
    }
    match h.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(v4)) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        Ok(std::net::IpAddr::V6(v6)) => v6.is_loopback(),
        Err(_) => false,
    }
}

fn cors_headers(req: &Req) -> Vec<String> {
    let origin = req
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("origin"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    // 回显请求的 Access-Control-Request-Headers 比写死更宽容：
    // 前端带 Authorization / X-Whatever 时不会被预检拦下。
    let asked = req
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("access-control-request-headers"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| "*".to_string());
    let mut out: Vec<String> = vec![
        "Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS".to_string(),
        format!("Access-Control-Allow-Headers: {}", asked),
        "Access-Control-Expose-Headers: *".to_string(),
        "Access-Control-Max-Age: 86400".to_string(),
    ];
    if origin.is_empty() {
        /* 非浏览器（curl / Postman / 另一个进程）：CORS 对它没有意义，
           给 * 只是为了让习惯性检查的人不困惑。 */
        out.insert(0, "Access-Control-Allow-Origin: *".to_string());
    } else if origin_allowed(&origin) {
        out.insert(0, format!("Access-Control-Allow-Origin: {}", origin));
        out.push("Vary: Origin".to_string());
        /* PNA 只在来源本身就在内网时才给：它解决的是「内网页面访问内网服务」，
           不是「公网页面访问本机」。 */
        out.push("Access-Control-Allow-Private-Network: true".to_string());
    }
    out
}

fn status_text(code: u16) -> &'static str {
    match code {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        422 => "Unprocessable Entity",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "OK",
    }
}

fn is_loopback(peer: &str) -> bool {
    peer.parse::<IpAddr>().map(|a| a.is_loopback()).unwrap_or(false)
}

/// mock 自己的暴露意图（不是端口实际的绑定地址）。决定要不要放行局域网来源。
fn is_lan() -> bool {
    let h = state().host.lock().unwrap_or_else(|e| e.into_inner()).clone();
    !(h == "127.0.0.1" || h == "::1" || h.eq_ignore_ascii_case("localhost"))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(h) = hex {
                if let Ok(v) = u8::from_str_radix(h, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/* ===================== 路由匹配 ===================== */

enum Hit {
    Found(Route, Vec<(String, String)>),
    Disabled(Route),
    Miss,
}

fn match_route(table: &[Route], method: &str, path: &str) -> Hit {
    let want: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let mut disabled_hit: Option<Route> = None;

    for r in table {
        if r.method != method {
            continue;
        }
        if r.segments.len() != want.len() {
            continue;
        }
        let mut params = Vec::new();
        let mut ok = true;
        for (seg, got) in r.segments.iter().zip(want.iter()) {
            match seg {
                Seg::Lit(l) => {
                    if l != got {
                        ok = false;
                        break;
                    }
                }
                Seg::Param(n) => {
                    if got.is_empty() {
                        ok = false;
                        break;
                    }
                    params.push((n.clone(), percent_decode(got)));
                }
            }
        }
        if !ok {
            continue;
        }
        if r.enabled {
            return Hit::Found(r.clone(), params);
        }
        if disabled_hit.is_none() {
            disabled_hit = Some(r.clone());
        }
    }

    match disabled_hit {
        Some(r) => Hit::Disabled(r),
        None => Hit::Miss,
    }
}

/// 未命中时给候选：按路径编辑距离取前 3，帮用户认出自己写错在哪。
fn candidates(table: &[Route], path: &str) -> Vec<String> {
    let mut scored: Vec<(usize, String, String)> = table
        .iter()
        .map(|r| (levenshtein(path, &r.path), r.method.clone(), r.path.clone()))
        .collect();
    scored.sort_by(|a, b| a.0.cmp(&b.0));
    scored
        .into_iter()
        .take(3)
        .filter(|(d, _, _)| *d <= path.len().max(6))
        .map(|(_, m, p)| format!("{} {}", m, p))
        .collect()
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.is_empty() {
        return b.len();
    }
    if b.is_empty() {
        return a.len();
    }
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0usize; b.len() + 1];
    for i in 1..=a.len() {
        cur[0] = i;
        for j in 1..=b.len() {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

/* ===================== 日志与计数 ===================== */

fn bump_hit(r: &Route) {
    let st = state();
    let key = format!("{} {}", r.method, r.path);
    let mut hits = st.hits.lock().unwrap_or_else(|e| e.into_inner());
    *hits.entry(key).or_insert(0) += 1;
}

fn log_push(req: &Req, interface_id: &str, status: u16, ms: u64, peer: &str) {
    let st = state();
    let seq = st.seq.fetch_add(1, Ordering::SeqCst) + 1;
    // 只记六列，不存 body / header：这是「谁在什么时候打了哪条」，不是抓包。
    let entry = json!({
        "seq": seq,
        "at": now_millis(),
        "ip": peer,
        "method": req.method,
        "path": req.path,
        "interfaceId": interface_id,
        "status": status,
        "ms": ms,
    });
    let mut log = st.log.lock().unwrap_or_else(|e| e.into_inner());
    log.push_back(entry);
    while log.len() > LOG_CAP {
        log.pop_front();
    }
}

/* ===================== 变量求值 ===================== */

/// 响应体里的 {{...}} 求值：路径参数优先，其次文件级变量，最后内置动态变量。
/// 认不出来的原样保留 —— 和 UI 侧 resolveVars 的性格一致（不静默吃掉用户的字）。
fn render(body: &str, params: &[(String, String)], vars: &[(String, String)]) -> String {
    if !body.contains("{{") {
        return body.to_string();
    }
    let bytes: Vec<char> = body.chars().collect();
    let mut out = String::with_capacity(body.len() + 16);
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == '{' && bytes[i + 1] == '{' {
            if let Some(rel_end) = bytes[i + 2..].windows(2).position(|w| w[0] == '}' && w[1] == '}') {
                let inner: String = bytes[i + 2..i + 2 + rel_end].iter().collect();
                let name = inner.trim();
                if !name.is_empty() {
                    if let Some(v) = lookup(name, params, vars) {
                        out.push_str(&v);
                        i = i + 2 + rel_end + 2;
                        continue;
                    }
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn lookup(name: &str, params: &[(String, String)], vars: &[(String, String)]) -> Option<String> {
    if let Some(v) = params.iter().find(|(k, _)| k == name) {
        return Some(v.1.clone());
    }
    if let Some(v) = vars.iter().find(|(k, _)| k == name) {
        return Some(v.1.clone());
    }
    match name {
        "$guid" | "$uuid" => Some(uuid_v4()),
        "$timestamp" => Some(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs().to_string())
                .unwrap_or_else(|_| "0".to_string()),
        ),
        "$randomInt" => Some(((now_millis() % 1000) as u32).to_string()),
        "$datetimeIso" => Some(iso_now()),
        _ => None,
    }
}

fn uuid_v4() -> String {
    static N: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut s = nanos ^ N.fetch_add(1, Ordering::Relaxed).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    if s == 0 {
        s = 0x2545_F491_4F6C_DD1D;
    }
    let mut b = [0u8; 16];
    for slot in b.iter_mut() {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        *slot = (s & 0xff) as u8;
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: Vec<String> = b.iter().map(|x| format!("{:02x}", x)).collect();
    format!(
        "{}{}{}{}-{}{}-{}{}-{}{}-{}{}{}{}{}{}",
        h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], h[8], h[9], h[10], h[11], h[12], h[13], h[14], h[15]
    )
}

fn iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Howard Hinnant 的 days→(y,m,d)，无外部依赖。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    // 括号不能省：if 是块表达式，写成 `if .. {} else {} as u32` 会被解析到 else 分支上。
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/* ===================== 自测用的入口（tools 里 spawn 真进程时用不上，但单元测试能直接调） ===================== */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segments_static_and_param() {
        let segs = split_segments("/v1/users/{{id}}/:oid");
        assert_eq!(segs.len(), 4);
        assert!(matches!(segs[0], Seg::Lit(ref s) if s == "v1"));
        assert!(matches!(segs[2], Seg::Param(ref s) if s == "id"));
        assert!(matches!(segs[3], Seg::Param(ref s) if s == "oid"));
    }

    #[test]
    fn render_params_and_builtins() {
        let params = vec![("id".to_string(), "u_1".to_string())];
        let vars = vec![("name".to_string(), "张三".to_string())];
        let out = render(r#"{"id":"{{id}}","n":"{{name}}","keep":"{{nope}}"}"#, &params, &vars);
        assert!(out.contains("\"u_1\""));
        assert!(out.contains("张三"));
        assert!(out.contains("{{nope}}"), "认不出的变量原样留着");
    }

    #[test]
    fn uuid_shape() {
        let u = uuid_v4();
        assert_eq!(u.len(), 36);
        assert_eq!(u.chars().filter(|c| *c == '-').count(), 4);
    }

    #[test]
    fn iso_shape() {
        let s = iso_now();
        assert_eq!(s.len(), 20);
        assert!(s.ends_with('Z'));
        assert_eq!(&s[4..5], "-");
    }

    #[test]
    fn levenshtein_basic() {
        assert_eq!(levenshtein("kitten", "sitting"), 3);
        assert_eq!(levenshtein("/v1/users", "/v1/user"), 1);
    }

    #[test]
    fn route_from_json_defaults() {
        let r = route_from_json(&json!({ "method": "get", "path": "v1/x/" })).unwrap();
        assert_eq!(r.method, "GET");
        assert_eq!(r.path, "/v1/x");
        assert_eq!(r.status, 200);
        assert_eq!(r.delay_ms, 0);
        assert!(r.enabled);
    }
}
