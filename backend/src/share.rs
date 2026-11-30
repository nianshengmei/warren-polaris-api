/* share.rs — 局域网分享的 HTTP 服务端。
 *
 * **定位：哑管道。** 它只做四件事：
 *   1. 监听、解析 HTTP/1.1（照抄 mock.rs 那套，连 `write_head` 的空行坑一起抄过来）
 *   2. token 门禁（字符串比较）
 *   3. 把 UI 预先生成好的静态制品原样返回（pair.json、state.json、versions 下的文件）
 *   4. 把写请求落进 `inbox/<id>.req.json`，由 UI 异步取走处理
 *
 * **这里绝对不做的事**：不验 RSA、不判锁、不分配版本号、不做哈希、不做加解密。
 * 理由见 docs/design-lan-share.md §3：本机没有 cargo，任何新依赖都会让 Cargo.lock 变、
 * CI 的 `--locked` 全红；而手写 SHA-256/AES 没有本地编译验证，错了就是「全配对成功但全请求被拒」。
 * 所以密码学全部在 UI 层用 WebCrypto 做，这里只搬运字节。
 *
 * 目录约定（root 由 UI 传进来，一般是 <dataDir>/com.warren.polaris.api/shares）：
 *   root/index.json            { name, shares:[{shareId,collection,seq,needPass,readonly}] }  UI 写
 *   root/<sid>/share.json      { shareId, collection, token, ownerName, readonly }            UI 写
 *   root/<sid>/pair.json       { salt, iv, ct, iterations }   口令封装的「名单 + token」       UI 写
 *   root/<sid>/state.json      { seq, lock, members, updatedAt }                              UI 写
 *   root/<sid>/members.json    签名名单（明文，供自检）                                        UI 写
 *   root/<sid>/versions/index.json                                                            UI 写
 *   root/<sid>/versions/000012.meta.json  { seq, author, ts, summary, sig }                   UI 写
 *   root/<sid>/versions/000012.body.enc   { iv, ct }            正文密文                       UI 写
 *   root/<sid>/inbox/<id>.req.json                                                            Rust 写
 *   root/<sid>/commits/<id>.result.json   { status, code, seq, body }                         UI 写
 */

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

const PORT_DEFAULT: u16 = 17878;
const ACCEPT_POLL: Duration = Duration::from_millis(50);
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEAD_BYTES: usize = 32 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const EVENTS_MAX_WAIT_MS: u64 = 30_000;
const EVENTS_POLL: Duration = Duration::from_millis(200);
const PORT_FALLBACK_SPAN: u16 = 20;

/* ===================== 状态 ===================== */

struct State {
    running: AtomicBool,
    host: Mutex<String>,
    port: AtomicU64,
    root: Mutex<PathBuf>,
    stop: Mutex<Option<Arc<AtomicBool>>>,
}

fn state() -> &'static State {
    static S: OnceLock<State> = OnceLock::new();
    S.get_or_init(|| State {
        running: AtomicBool::new(false),
        host: Mutex::new("0.0.0.0".to_string()),
        port: AtomicU64::new(0),
        root: Mutex::new(PathBuf::new()),
        stop: Mutex::new(None),
    })
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 本机局域网 IP。用 UDP connect 让内核挑出口网卡——不发包，只查路由。
/// 完全离线（没有默认路由）时返回 127.0.0.1，UI 会提示手填。
fn local_ip() -> String {
    if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
        if s.connect("8.8.8.8:80").is_ok() {
            if let Ok(a) = s.local_addr() {
                let ip = a.ip().to_string();
                if ip != "0.0.0.0" {
                    return ip;
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

/* ===================== 启动 / 停止 ===================== */

pub fn start(host: &str, want_port: u16, root: &str, fallback: bool) -> Result<Value, String> {
    stop();

    let bind_host = if host.trim().is_empty() { "0.0.0.0" } else { host.trim() };
    let root_path = PathBuf::from(root);
    if root.is_empty() {
        return Err("没有指定分享数据目录".to_string());
    }
    fs::create_dir_all(&root_path).map_err(|e| format!("建分享目录失败：{}", e))?;

    let want = if want_port == 0 { PORT_DEFAULT } else { want_port };
    let listener = match TcpListener::bind((bind_host, want)) {
        Ok(l) => l,
        Err(e) => {
            if !fallback {
                return Err(format!("端口 {} 被占用（{}）。换一个端口再试。", want, e));
            }
            let mut got: Option<TcpListener> = None;
            let mut p = want.saturating_add(1);
            let end = want.saturating_add(PORT_FALLBACK_SPAN);
            /* 不要写成 `while p <= end { ...; p = p.saturating_add(1) }`：
               p 涨到 65535 之后 saturating_add 就停住了，条件仍成立 → 死循环。 */
            loop {
                if p > end {
                    break;
                }
                if let Ok(l) = TcpListener::bind((bind_host, p)) {
                    got = Some(l);
                    break;
                }
                if p == end {
                    break;
                }
                p += 1;
            }
            match got {
                Some(l) => l,
                None => {
                    return Err(format!(
                        "端口 {}–{} 都被占用，分享服务没起来。请在设置里换一个端口。",
                        want, end
                    ))
                }
            }
        }
    };

    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);

    if listener.set_nonblocking(true).is_err() {
        return Err("无法把监听器设为非阻塞，分享服务未启动".to_string());
    }

    let flag = Arc::new(AtomicBool::new(false));
    {
        let st = state();
        *st.host.lock().unwrap_or_else(|e| e.into_inner()) = bind_host.to_string();
        *st.root.lock().unwrap_or_else(|e| e.into_inner()) = root_path.clone();
        st.port.store(port as u64, Ordering::SeqCst);
        st.running.store(true, Ordering::SeqCst);
        *st.stop.lock().unwrap_or_else(|e| e.into_inner()) = Some(flag.clone());
    }

    let f = flag.clone();
    thread::Builder::new()
        .name("wpa-share".to_string())
        .spawn(move || {
            // listener 归本线程所有：循环一退出就 drop，端口立刻还回去。
            while !f.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, addr)) => {
                        let peer_ip = addr.ip().to_string();
                        let _ = thread::Builder::new()
                            .name("wpa-share-conn".to_string())
                            .spawn(move || serve(stream, peer_ip));
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(ACCEPT_POLL);
                    }
                    Err(_) => thread::sleep(ACCEPT_POLL),
                }
            }
            drop(listener);
            mark_stopped();
        })
        .map_err(|e| format!("启动分享线程失败：{}", e))?;

    Ok(json!({
        "running": true,
        "host": bind_host,
        "port": port,
        "ip": local_ip(),
        "root": root_path.display().to_string(),
    }))
}

pub fn stop() -> Value {
    let st = state();
    let flag = st.stop.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(f) = flag {
        f.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_millis(800);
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

pub fn status() -> Value {
    let st = state();
    let root = st.root.lock().unwrap_or_else(|e| e.into_inner()).clone();
    json!({
        "running": st.running.load(Ordering::SeqCst),
        "host": st.host.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        "port": st.port.load(Ordering::SeqCst),
        "ip": local_ip(),
        "root": root.display().to_string(),
        "inbox": count_inbox(&root),
    })
}

/* ===================== 请求模型 ===================== */

struct Req {
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn hget(h: &[(String, String)], k: &str) -> String {
    h.iter()
        .find(|(kk, _)| kk.eq_ignore_ascii_case(k))
        .map(|(_, v)| v.clone())
        .unwrap_or_default()
}

fn qget(q: &[(String, String)], k: &str) -> String {
    q.iter()
        .find(|(kk, _)| kk == k)
        .map(|(_, v)| v.clone())
        .unwrap_or_default()
}

/* ===================== 连接处理 ===================== */

fn serve(mut stream: TcpStream, peer_ip: String) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let req = match read_http(&stream) {
        Some(r) => r,
        None => return,
    };

    if req.method == "OPTIONS" {
        send(&mut stream, 204, b"", &[]);
        return;
    }

    let st = state();
    let root = st.root.lock().unwrap_or_else(|e| e.into_inner()).clone();

    /* ---------- 公开端点（不需要 token） ---------- */

    if req.path == "/_wpa/ping" {
        let idx = read_json(&root.join("index.json")).unwrap_or_else(|| json!({}));
        let shares = idx.get("shares").cloned().unwrap_or_else(|| json!([]));
        let body = json!({
            "app": "wpa-share",
            "api": 1,
            "name": idx.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            "shares": shares,
            "reachableAt": { "ip": peer_ip },
        })
        .to_string();
        send(&mut stream, 200, body.as_bytes(), &[]);
        return;
    }

    if req.path == "/_wpa/whoami" {
        /* 只回 IP，不回端口：TCP 源端口是临时端口，拿它当对方监听端口会把地址簿写成死地址。
           端口由客户端用 X-WPA-My-Port 自报（见 docs §6.2）。 */
        let body = json!({
            "yourIp": peer_ip,
            "myPort": st.port.load(Ordering::SeqCst),
            "myIp": local_ip(),
            "claimedPort": hget(&req.headers, "x-wpa-my-port"),
        })
        .to_string();
        send(&mut stream, 200, body.as_bytes(), &[]);
        return;
    }

    if req.path == "/_wpa/pair-info" {
        let sid = qget(&req.query, "shareId");
        if !safe_id(&sid) {
            send_json_code(&mut stream, 400, "E_BAD_SHARE", "shareId 不合法");
            return;
        }
        match read_json(&root.join(&sid).join("pair.json")) {
            Some(box_) => send(&mut stream, 200, box_.to_string().as_bytes(), &[]),
            None => send_json_code(&mut stream, 404, "E_NOT_FOUND", "这个分享不存在，或已停止分享"),
        }
        return;
    }

    /* ---------- 需要 token ---------- */

    let sid = qget(&req.query, "shareId");
    let header_sid = hget(&req.headers, "x-wpa-share");
    let sid = if sid.is_empty() { header_sid } else { sid };
    if !safe_id(&sid) {
        send_json_code(&mut stream, 400, "E_BAD_SHARE", "缺少或非法的 shareId");
        return;
    }
    if let Err((code, msg)) = check_token(&root, &sid, &req) {
        send_json_code(&mut stream, code, msg, "口令不对，或需要重新配对");
        return;
    }

    let sdir = root.join(&sid);

    if req.path == "/_wpa/state" {
        match read_json(&sdir.join("state.json")) {
            Some(v) => send(&mut stream, 200, v.to_string().as_bytes(), &[]),
            None => send_json_code(&mut stream, 404, "E_NOT_FOUND", "分享状态还没生成"),
        }
        return;
    }

    if req.path == "/_wpa/versions" {
        match read_json(&sdir.join("versions").join("index.json")) {
            Some(v) => send(&mut stream, 200, v.to_string().as_bytes(), &[]),
            None => send(&mut stream, 200, b"[]", &[]),
        }
        return;
    }

    if req.path == "/_wpa/snapshot" {
        let seq = qget(&req.query, "seq");
        let n = match seq.parse::<u64>() {
            Ok(v) => v,
            Err(_) => {
                send_json_code(&mut stream, 400, "E_BAD_SEQ", "seq 必须是数字");
                return;
            }
        };
        let vs = sdir.join("versions");
        let name = format!("{:06}", n);
        let meta = read_json(&vs.join(format!("{}.meta.json", name)));
        let body = read_json(&vs.join(format!("{}.body.enc", name)));
        match (meta, body) {
            (Some(m), Some(b)) => {
                let out = json!({ "seq": n, "meta": m, "body": b }).to_string();
                send(&mut stream, 200, out.as_bytes(), &[]);
            }
            _ => send_json_code(&mut stream, 404, "E_NO_VERSION", "没有这个版本"),
        }
        return;
    }

    /* 写操作：落 inbox，立即 202，由 UI 异步处理（§7.5）。
       注意 GET /commit 必须排在 POST 分支**之前**，否则查结果会被 405 吃掉。 */
    if req.path == "/_wpa/commit" && req.method == "GET" {
        let id = qget(&req.query, "id");
        if !safe_id(&id) {
            send_json_code(&mut stream, 400, "E_BAD_ID", "缺少 id");
            return;
        }
        match read_json(&sdir.join("commits").join(format!("{}.result.json", id))) {
            Some(v) => send(&mut stream, 200, v.to_string().as_bytes(), &[]),
            None => {
                let out = json!({ "status": "pending" }).to_string();
                send(&mut stream, 200, out.as_bytes(), &[]);
            }
        }
        return;
    }

    if req.path == "/_wpa/commit" || req.path == "/_wpa/lock" || req.path == "/_wpa/members" {
        if req.method != "POST" {
            send_json_code(&mut stream, 405, "E_METHOD", "这个端点只接受 POST");
            return;
        }
        let kind = req.path.trim_start_matches("/_wpa/").to_string();
        match push_inbox(&root, &sid, &kind, &req, &peer_ip) {
            Ok(id) => {
                let out = json!({ "accepted": true, "commitId": id }).to_string();
                send(&mut stream, 202, out.as_bytes(), &[]);
            }
            Err(e) => send_json_code(&mut stream, 500, "E_INBOX", &e),
        }
        return;
    }

    if req.path == "/_wpa/events" {
        /* 长轮询：seq 变了就立刻回，否则等到 deadline 再回当前状态。
           用 while 而不是 loop，避免 loop 类型为 ! 导致后面的 404 分支被判 unreachable。 */
        let since: u64 = qget(&req.query, "since").parse().unwrap_or(0);
        let mut wait: u64 = qget(&req.query, "timeout").parse().unwrap_or(20_000);
        if wait > EVENTS_MAX_WAIT_MS {
            wait = EVENTS_MAX_WAIT_MS;
        }
        let deadline = Instant::now() + Duration::from_millis(wait);
        let mut latest = read_json(&sdir.join("state.json")).unwrap_or_else(|| json!({ "seq": since }));
        while Instant::now() < deadline {
            if read_state_seq(&sdir) > since {
                latest = read_json(&sdir.join("state.json"))
                    .unwrap_or_else(|| json!({ "seq": since }));
                break;
            }
            thread::sleep(EVENTS_POLL);
        }
        send(&mut stream, 200, latest.to_string().as_bytes(), &[]);
        return;
    }

    send_json_code(&mut stream, 404, "E_NOT_FOUND", "没有这个端点");
}

/* ===================== 门禁 ===================== */

/// shareId / commitId 只允许这些字符。**必须校验**：否则 `../../x` 能读写任意路径。
fn safe_id(s: &str) -> bool {
    if s.len() < 4 || s.len() > 64 {
        return false;
    }
    s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// token 门禁：纯字符串比较，零密码学（见 docs §7.3.1）。
fn check_token(root: &Path, sid: &str, req: &Req) -> Result<(), (u16, &'static str)> {
    let s = match read_json(&root.join(sid).join("share.json")) {
        Some(v) => v,
        None => return Err((404, "E_NOT_FOUND")),
    };
    let want = s.get("token").and_then(|v| v.as_str()).unwrap_or("");
    let stopped = s.get("stopped").and_then(|v| v.as_bool()).unwrap_or(false);
    if stopped {
        return Err((410, "E_ENDED"));
    }
    if want.is_empty() {
        return Err((503, "E_NO_TOKEN"));
    }
    let got = hget(&req.headers, "x-wpa-token");
    if got != want {
        return Err((401, "E_NO_TOKEN"));
    }
    Ok(())
}

/* ===================== inbox ===================== */

static INBOX_SEQ: AtomicU64 = AtomicU64::new(0);

fn new_id() -> String {
    format!("{:x}{:04x}", now_millis(), INBOX_SEQ.fetch_add(1, Ordering::SeqCst) as u16)
}

fn push_inbox(root: &Path, sid: &str, kind: &str, req: &Req, peer_ip: &str) -> Result<String, String> {
    let dir = root.join(sid).join("inbox");
    fs::create_dir_all(&dir).map_err(|e| format!("建 inbox 失败：{}", e))?;
    let id = new_id();
    let q: Vec<Value> = req
        .query
        .iter()
        .map(|(k, v)| json!({ "k": k, "v": v }))
        .collect();
    let h: Vec<Value> = req
        .headers
        .iter()
        .map(|(k, v)| json!({ "k": k, "v": v }))
        .collect();
    let item = json!({
        "id": &id,
        "shareId": sid,
        "kind": kind,
        "method": req.method,
        "path": req.path,
        "query": q,
        "headers": h,
        "body": String::from_utf8_lossy(&req.body).to_string(),
        "peerIp": peer_ip,
        "at": now_millis(),
    });
    fs::write(dir.join(format!("{}.req.json", id)), item.to_string())
        .map_err(|e| format!("写 inbox 失败：{}", e))?;
    Ok(id)
}

fn count_inbox(root: &Path) -> usize {
    let mut n = 0;
    if let Ok(dirs) = fs::read_dir(root) {
        for d in dirs.flatten() {
            if let Ok(files) = fs::read_dir(d.path().join("inbox")) {
                n += files.flatten().count();
            }
        }
    }
    n
}

/// UI 每 ~800ms 拉一次待处理请求（有分享时才轮询）。返回按时间升序。
pub fn list_inbox() -> Value {
    let root = state().root.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let mut items: Vec<Value> = Vec::new();
    if let Ok(dirs) = fs::read_dir(&root) {
        for d in dirs.flatten() {
            let inbox = d.path().join("inbox");
            if let Ok(files) = fs::read_dir(&inbox) {
                for f in files.flatten() {
                    let p = f.path();
                    if p.extension().and_then(|e| e.to_str()) != Some("json") {
                        continue;
                    }
                    if let Ok(t) = fs::read_to_string(&p) {
                        if let Ok(v) = serde_json::from_str::<Value>(&t) {
                            items.push(v);
                        }
                    }
                }
            }
        }
    }
    items.sort_by_key(|v| v.get("at").and_then(|x| x.as_u64()).unwrap_or(0));
    json!({ "items": items })
}

/// UI 处理完一条写请求：写结果、删 inbox 文件。
/// 结果里 status=200 表示采纳；其它（409 E_STALE / 423 E_LOCKED …）由客户端 GET 读到。
pub fn resolve(id: &str, share_id: &str, result: Value) -> Value {
    if !safe_id(id) || !safe_id(share_id) {
        return json!({ "ok": false, "error": "E_BAD_ID" });
    }
    let root = state().root.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let sdir = root.join(share_id);
    let cdir = sdir.join("commits");
    if let Err(e) = fs::create_dir_all(&cdir) {
        return json!({ "ok": false, "error": format!("建 commits 失败：{}", e) });
    }
    let mut out = result;
    /* Value 的 IndexMut 对非 object 会 panic，所以先兜一下 —— 结果是我们自己写的，
       但坏输入不应该让整个 sidecar 崩掉。 */
    if !out.is_object() {
        out = json!({ "value": out });
    }
    if out.get("at").is_none() {
        out["at"] = json!(now_millis());
    }
    if fs::write(cdir.join(format!("{}.result.json", id)), out.to_string()).is_err() {
        return json!({ "ok": false, "error": "写结果失败" });
    }
    let _ = fs::remove_file(sdir.join("inbox").join(format!("{}.req.json", id)));
    json!({ "ok": true })
}

/* ===================== 文件小工具 ===================== */

fn read_json(p: &Path) -> Option<Value> {
    let t = fs::read_to_string(p).ok()?;
    serde_json::from_str::<Value>(&t).ok()
}

fn read_state_seq(sdir: &Path) -> u64 {
    read_json(&sdir.join("state.json"))
        .and_then(|v| v.get("seq").and_then(|x| x.as_u64()))
        .unwrap_or(0)
}

/* ===================== HTTP 读写 ===================== */

fn read_http(stream: &TcpStream) -> Option<Req> {
    let rs = stream.try_clone().ok()?;
    let mut reader = BufReader::new(rs);

    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let mut it = line.split_whitespace();
    let method = it.next()?.to_uppercase();
    let target = it.next()?.to_string();

    let mut headers: Vec<(String, String)> = Vec::new();
    let mut used = line.len();
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).ok()? == 0 {
            break;
        }
        used += h.len();
        if used > MAX_HEAD_BYTES {
            return None;
        }
        let t = h.trim_end_matches(&['\r', '\n'][..]);
        if t.is_empty() {
            break;
        }
        if let Some(ci) = t.find(':') {
            headers.push((t[..ci].trim().to_string(), t[ci + 1..].trim().to_string()));
        }
    }

    let (raw_path, raw_query) = match target.find('?') {
        Some(i) => (target[..i].to_string(), target[i + 1..].to_string()),
        None => (target.clone(), String::new()),
    };
    let mut path = raw_path;
    if let Some(rest) = path
        .strip_prefix("http://")
        .or_else(|| path.strip_prefix("https://"))
    {
        path = match rest.find('/') {
            Some(i) => rest[i..].to_string(),
            None => "/".to_string(),
        };
    }
    let path = percent_decode(&path);
    let path = if path.len() > 1 {
        path.trim_end_matches('/').to_string()
    } else {
        path
    };
    let path = if path.is_empty() { "/".to_string() } else { path };

    let len = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<usize>().ok())
        .unwrap_or(0);

    let mut body: Vec<u8> = Vec::new();
    if len > 0 {
        if len > MAX_BODY_BYTES {
            return None;
        }
        let mut buf = vec![0u8; len];
        if reader.read_exact(&mut buf).is_err() {
            return None;
        }
        body = buf;
    }

    Some(Req {
        method,
        path,
        query: parse_query(&raw_query),
        headers,
        body,
    })
}

fn parse_query(s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for part in s.split('&') {
        if part.is_empty() {
            continue;
        }
        let (k, v) = match part.find('=') {
            Some(i) => (&part[..i], &part[i + 1..]),
            None => (part, ""),
        };
        out.push((percent_decode(k), percent_decode(v)));
    }
    out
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
        if b[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 写响应头，末尾补空行。
/// mock.rs 里为这个坑写过一大段注释：`join("\r\n")` 只在行间插 CRLF，凑不出 head 与
/// body 之间的空行，少一个客户端就会把 body 第一行当响应头解析。这里同样只走这一个函数。
fn send(stream: &mut TcpStream, status: u16, body: &[u8], extra: &[(String, String)]) {
    let mut head: Vec<String> = Vec::new();
    head.push(format!("HTTP/1.1 {} {}", status, status_text(status)));
    head.push("Content-Type: application/json; charset=utf-8".to_string());
    head.push("Cache-Control: no-store".to_string());
    head.push("Access-Control-Allow-Origin: *".to_string());
    for (k, v) in extra {
        head.push(format!("{}: {}", k, v));
    }
    head.push(format!("Content-Length: {}", body.len()));
    head.push("Connection: close".to_string());
    let mut buf = head.join("\r\n");
    buf.push_str("\r\n\r\n");
    let _ = stream.write_all(buf.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn send_json_code(stream: &mut TcpStream, status: u16, code: &str, msg: &str) {
    let body = json!({ "error": code, "message": msg }).to_string();
    send(stream, status, body.as_bytes(), &[]);
}

fn status_text(code: u16) -> &'static str {
    match code {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        410 => "Gone",
        423 => "Locked",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "OK",
    }
}
