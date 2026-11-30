// backend/src/mock.rs — 把 .http.mock 里的路由变成真能被访问的 HTTP 接口。
//
// 设计取舍（见 docs/design-mock.md）：
//   · 零新依赖：用 std::net::TcpListener 手写极小 HTTP/1.1，**不引 tiny_http/axum**。
//     CI 是 `cargo build --locked`，加依赖就要动 Cargo.lock，而本地没有 cargo 能验证；
//     另外现有 reqwest 是 blocking feature，混进 tokio 会让两种并发模型打架。
//   · 每连接 `Connection: close`：不实现 keep-alive/chunked，换来实现足够小、不会有半包问题。
//   · 路由表由 UI 下发（UI 侧才有 .http 解析器），这里只负责「查表 + 回包」。
//     两套语法解析器会漂移，这是本文件最重要的一条边界。
//   · 独立线程 + 非阻塞 accept 轮询：绝不阻塞 PluginServer 的 stdio 主循环（一卡整个工作台假死）。

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

/// 访问日志上限。`_results/` 刚因为无限增长改过，这里从一开始就设死。
const LOG_CAP: usize = 200;
const PORT_MIN: u16 = 8787;
const PORT_MAX: u16 = 8797;
/// accept 轮询间隔：停止监听最多等这么久，不会被一个阻塞的 accept 卡住。
const ACCEPT_POLL: Duration = Duration::from_millis(50);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HEAD_BYTES: usize = 32 * 1024;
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
    stop: Mutex<Option<Arc<AtomicBool>>>,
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
        stop: Mutex::new(None),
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
    stop();

    let bind_host = if host.trim().is_empty() { "127.0.0.1" } else { host.trim() };
    let table = routes_from_json(&routes);
    {
        let st = state();
        *st.table.write().unwrap_or_else(|e| e.into_inner()) = table.clone();
        *st.host.lock().unwrap_or_else(|e| e.into_inner()) = bind_host.to_string();
    }

    // 端口回退：从 wish（缺省 8787）往后试到 8797，都占用就让系统分配一个。
    let mut picked: Option<(TcpListener, u16)> = None;
    let first = if want_port >= PORT_MIN && want_port <= PORT_MAX { want_port } else { PORT_MIN };
    let mut p = first;
    while p <= PORT_MAX {
        if let Ok(l) = TcpListener::bind((bind_host, p)) {
            picked = Some((l, p));
            break;
        }
        p += 1;
    }
    let (listener, port) = match picked {
        Some(x) => x,
        None => {
            let l = TcpListener::bind((bind_host, 0u16)).map_err(|e| {
                format!("端口 {}–{} 都被占用，且系统分配也失败：{}", PORT_MIN, PORT_MAX, e)
            })?;
            let actual = l.local_addr().map(|a| a.port()).unwrap_or(0);
            (l, actual)
        }
    };

    if listener.set_nonblocking(true).is_err() {
        return Err("无法把监听器设为非阻塞，mock 服务未启动".to_string());
    }

    let stop_flag = Arc::new(AtomicBool::new(false));
    {
        let st = state();
        st.port.store(port as u64, Ordering::SeqCst);
        st.running.store(true, Ordering::SeqCst);
        *st.stop.lock().unwrap_or_else(|e| e.into_inner()) = Some(stop_flag.clone());
        st.hits.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    let flag = stop_flag.clone();
    thread::Builder::new()
        .name("wpa-mock".to_string())
        .spawn(move || {
            // listener 归本线程所有：循环一退出就 drop，端口立刻释放。
            while !flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, addr)) => {
                        let peer = addr.ip().to_string();
                        // 每个连接一个线程；mock 是低并发场景，够用且实现最简单
                        let _ = thread::Builder::new()
                            .name("wpa-mock-conn".to_string())
                            .spawn(move || serve(stream, peer));
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(ACCEPT_POLL);
                    }
                    Err(_) => thread::sleep(ACCEPT_POLL),
                }
            }
            // 显式 drop 再置 stopped：这样 stop() 一看到 running=false 就知道端口已经还回去了，
            // 紧接着的 start 才能拿到同一个端口号。
            drop(listener);
            mark_stopped();
        })
        .map_err(|e| format!("启动 mock 线程失败：{}", e))?;

    Ok(json!({
        "running": true,
        "host": bind_host,
        "port": port,
        "routes": count_enabled(&table),
    }))
}

fn count_enabled(t: &[Route]) -> usize {
    t.iter().filter(|r| r.enabled).count()
}

pub fn stop() -> Value {
    let st = state();
    let flag = st.stop.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(f) = flag {
        f.store(true, Ordering::SeqCst);
        // 等 accept 轮询收尾，确保端口真的释放（否则紧接着 start 会 bind 到下一个端口）。
        // 有上限：宁可端口晚一点释放，也不能让 UI 卡在一个永不返回的命令上。
        let deadline = Instant::now() + Duration::from_millis(500);
        while st.running.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
    }
    mark_stopped();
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
        "seq": st.seq.load(Ordering::SeqCst),
        "log": log,
        "hits": hits,
    })
}

/* ===================== 请求处理 ===================== */

struct Req {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
}

fn serve(mut stream: TcpStream, peer: String) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let req = match read_request(&stream) {
        Some(r) => r,
        None => return,
    };

    let started = Instant::now();

    // 预检：一次给全，省得前端一个个试
    if req.method == "OPTIONS" {
        let mut head = Vec::new();
        head.push("HTTP/1.1 204 No Content".to_string());
        head.extend(cors_headers(&req));
        head.push("Content-Length: 0".to_string());
        head.push("Connection: close".to_string());
        write_head(&mut stream, &head);
        return;
    }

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

fn cors_headers(req: &Req) -> Vec<String> {
    // 回显请求的 Access-Control-Request-Headers 比写死更宽容：
    // 前端带 Authorization / X-Whatever 时不会被预检拦下。
    let asked = req
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("access-control-request-headers"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| "*".to_string());
    vec![
        "Access-Control-Allow-Origin: *".to_string(),
        "Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS".to_string(),
        format!("Access-Control-Allow-Headers: {}", asked),
        "Access-Control-Expose-Headers: *".to_string(),
        "Access-Control-Allow-Private-Network: true".to_string(),
        "Access-Control-Max-Age: 86400".to_string(),
    ]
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

fn read_request(stream: &TcpStream) -> Option<Req> {
    let reader_stream = stream.try_clone().ok()?;
    let mut reader = BufReader::new(reader_stream);

    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let mut it = line.trim_end().split_whitespace();
    let method = it.next()?.to_uppercase();
    let target = it.next()?.to_string();

    let mut headers = Vec::new();
    let mut used = line.len();
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).ok()? == 0 {
            break;
        }
        used += h.len();
        if used > MAX_HEAD_BYTES {
            return None; // 头过大：直接断开，不做长度攻击面
        }
        let t = h.trim_end_matches(&['\r', '\n'][..]);
        if t.is_empty() {
            break;
        }
        if let Some(ci) = t.find(':') {
            headers.push((t[..ci].trim().to_string(), t[ci + 1..].trim().to_string()));
        }
    }

    // 请求行里的查询串不参与路由匹配（?a=1 与 ?a=2 是同一条路由），直接丢弃
    let raw_path = match target.find('?') {
        Some(i) => &target[..i],
        None => target.as_str(),
    };
    // 完整 URL 形式的请求行（代理风格）也要能认：http://host/v1/x
    let mut path = raw_path.to_string();
    if let Some(rest) = path.strip_prefix("http://").or_else(|| path.strip_prefix("https://")) {
        path = match rest.find('/') {
            Some(i) => rest[i..].to_string(),
            None => "/".to_string(),
        };
    }
    let path = percent_decode(&path);
    let path = if path.len() > 1 { path.trim_end_matches('/').to_string() } else { path };
    let path = if path.is_empty() { "/".to_string() } else { path };

    Some(Req { method, path, headers })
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
