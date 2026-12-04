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
use std::io::Write;
use std::net::{TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::wire::Request as Req;

/// 默认端口跟 mock 一致：一个监听同时服务两边，端口只有一个。
const PORT_DEFAULT: u16 = 8787;
const IO_TIMEOUT: Duration = Duration::from_secs(10);
const EVENTS_MAX_WAIT_MS: u64 = 30_000;
const EVENTS_POLL: Duration = Duration::from_millis(200);
/// 每个分享待处理的写请求上限。inbox 是「对方提交、我方异步处理」的队列，
/// 没人处理时它会一直涨 —— 而写它不需要通过认证（有 token 就能写）。
const INBOX_MAX: usize = 200;
/// 处理结果保留条数（对方靠 GET /commit?id= 轮询，太久远的没人会要）。
const COMMITS_KEEP: usize = 500;
/// 公开端点的每 IP 限速（每分钟次数）。
///   pair-info 是口令封装的密文，拿它离线穷举口令是唯一可行的爆破路径：
///   不限速的话同网段任何人可以每秒试几百次。20 次/分钟配合 100 bit 口令毫无意义。
const RATE_PAIR: u32 = 20;
const RATE_PING: u32 = 120;
/// whoami 也是免 token 的公开端点（客户端靠它认自己的对外 IP）。它比 ping 便宜，
/// 但一样是「谁都能打、没有认证」的口子，跟着 ping 一起限速。
const RATE_WHOAMI: u32 = 120;

/* ===================== 状态 ===================== */

struct State {
    running: AtomicBool,
    host: Mutex<String>,
    port: AtomicU64,
    root: Mutex<PathBuf>,
}

fn state() -> &'static State {
    static S: OnceLock<State> = OnceLock::new();
    S.get_or_init(|| State {
        running: AtomicBool::new(false),
        host: Mutex::new("127.0.0.1".to_string()),
        port: AtomicU64::new(0),
        root: Mutex::new(PathBuf::new()),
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
    let bind_host = if host.trim().is_empty() { "127.0.0.1" } else { host.trim() };
    let root_path = PathBuf::from(root);
    if root.is_empty() {
        return Err("没有指定分享数据目录".to_string());
    }
    fs::create_dir_all(&root_path).map_err(|e| format!("建分享目录失败：{}", e))?;

    /* 监听由 gateway 统一持有：一个端口同时服务分享和 mock。
       fallback 只影响「这个端口第一次被占用时」的行为，由 gateway 统一决定
       （它总是往后试 20 个，再做系统分配），所以这里不再自己 bind。 */
    let want = if want_port == 0 { PORT_DEFAULT } else { want_port };
    let _ = fallback;
    let info = crate::gateway::ensure(bind_host, want)?;
    let port = info.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;

    {
        let st = state();
        *st.host.lock().unwrap_or_else(|e| e.into_inner()) = bind_host.to_string();
        *st.root.lock().unwrap_or_else(|e| e.into_inner()) = root_path.clone();
        st.port.store(port as u64, Ordering::SeqCst);
        st.running.store(true, Ordering::SeqCst);
    }

    Ok(json!({
        "running": true,
        "host": bind_host,
        "port": port,
        "ip": local_ip(),
        "root": root_path.display().to_string(),
        "reused": info.get("reused").cloned().unwrap_or(json!(false)),
        "shared": crate::mock::is_running(),
    }))
}

pub fn is_running() -> bool {
    state().running.load(Ordering::SeqCst)
}

pub fn stop() -> Value {
    /* 只关自己的开关；监听是共用的，得等 mock 也停了才还端口。 */
    mark_stopped();
    crate::gateway::release_if_idle();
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
        /* 监听是共用的：listenHost 是端口真正的暴露面，host 是分享自己的意图。 */
        "listenHost": crate::gateway::host(),
        /* 正在处理的连接数。门禁是 128，被拒时这个值就是 128 ——
           排查「为什么连不上」只看 conns（累计）是看不出来的。 */
        "active": crate::gateway::active(),
        /* 生效的门禁上限（默认 128，测试可用 WPA_CONN_MAX 压低）——
           有它才能一眼分清「没占满」和「门禁没拦住」。 */
        "connMax": crate::gateway::conn_max_value(),
        "shared": crate::mock::is_running(),
        "port": st.port.load(Ordering::SeqCst),
        "ip": local_ip(),
        "root": root.display().to_string(),
        "inbox": count_inbox(&root),
    })
}

/* ===================== 请求模型 ===================== */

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

/// 连接处理。
///
/// 第一件事是看分享开关：分享停了就什么都不回。以前 stopped 只在 check_token 里检查，
/// 而 ping / whoami / pair-info 走的是「不需要 token」的分支，于是关掉分享之后
/// 这三个端点还在对外应声，照样泄露昵称、集合名和配对密文。
pub fn handle(mut stream: TcpStream, req: Req, peer_ip: String) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let st = state();
    if !st.running.load(Ordering::SeqCst) {
        send_json_code(&mut stream, 410, "E_ENDED", "分享已停止");
        return;
    }

    if req.method == "OPTIONS" {
        send(&mut stream, 204, b"", &[]);
        return;
    }

    let root = st.root.lock().unwrap_or_else(|e| e.into_inner()).clone();

    /* ---------- 公开端点（不需要 token，但要限速） ---------- */

    if req.path == "/_wpa/ping" {
        if !rate_ok(&peer_ip, "ping", RATE_PING) {
            send_json_code(&mut stream, 429, "E_RATE", "请求太频繁，稍后再试");
            return;
        }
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
        if !rate_ok(&peer_ip, "whoami", RATE_WHOAMI) {
            send_json_code(&mut stream, 429, "E_RATE", "请求太频繁，稍后再试");
            return;
        }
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
        if !rate_ok(&peer_ip, "pair", RATE_PAIR) {
            send_json_code(&mut stream, 429, "E_RATE", "尝试次数太多，等一会儿再试");
            return;
        }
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
        /* 队列有上限：写 inbox 只需要 token（不需要签名），一个人猛发就能把磁盘和
           内存写满。到顶了就回 429，让对方等所有者处理完再来。 */
        if count_files(&sdir.join("inbox")) >= INBOX_MAX {
            send_json_code(&mut stream, 429, "E_BUSY", "待处理请求太多，等对方处理完再提交");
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

/// 极简每 IP 限速：60 秒窗口内的计数。只用于挡住「同一台机器猛刷公开端点」。
/// 不做全局精确限流 —— 这个服务的对手是同网段的人，不是公网 Bot。
static RATE: OnceLock<Mutex<std::collections::HashMap<String, (u64, u32)>>> = OnceLock::new();

fn rate_ok(peer: &str, bucket: &str, max: u32) -> bool {
    let now = now_millis();
    let map = RATE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let mut m = map.lock().unwrap_or_else(|e| e.into_inner());
    if m.len() > 4096 {
        m.retain(|_, v| now.saturating_sub(v.0) < 60_000);
    }
    let key = format!("{}|{}", bucket, peer);
    let e = m.entry(key).or_insert((now, 0));
    if now.saturating_sub(e.0) >= 60_000 {
        *e = (now, 0);
    }
    e.1 = e.1.saturating_add(1);
    e.1 <= max
}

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

fn count_files(dir: &Path) -> usize {
    fs::read_dir(dir)
        .map(|it| it.flatten().filter(|f| f.path().is_file()).count())
        .unwrap_or(0)
}

/// commits/ 只涨不消：每处理一条写一个结果文件，一年后就是几万个。
/// 名字是「毫秒时间戳 + 计数器」的十六进制，字典序就是时间序，删最前面的即可。
fn prune_commits(dir: &Path) {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|it| {
            it.flatten()
                .filter_map(|f| f.file_name().to_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    if names.len() <= COMMITS_KEEP {
        return;
    }
    names.sort();
    let drop_n = names.len() - COMMITS_KEEP;
    for n in names.into_iter().take(drop_n) {
        let _ = fs::remove_file(dir.join(n));
    }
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
    prune_commits(&cdir);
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

/* ===================== HTTP 写 ===================== */

/// 写响应头，末尾补空行。
/// mock.rs 里为这个坑写过一大段注释：`join("\r\n")` 只在行间插 CRLF，凑不出 head 与
/// body 之间的空行，少一个客户端就会把 body 第一行当响应头解析。这里同样只走这一个函数。
fn send(stream: &mut TcpStream, status: u16, body: &[u8], extra: &[(String, String)]) {
    let mut head: Vec<String> = Vec::new();
    head.push(format!("HTTP/1.1 {} {}", status, status_text(status)));
    head.push("Content-Type: application/json; charset=utf-8".to_string());
    head.push("Cache-Control: no-store".to_string());
    /* 这里**故意不发 Access-Control-Allow-Origin**。分享端点只有本插件的 UI 会调，
       而 UI 走的是 Rust 的 reqwest（不受 CORS 约束）。给了 CORS 反而让浏览器里
       任何一个网页都能读到 pair.json 密文和版本列表，方便他们离线爆破口令。 */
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
