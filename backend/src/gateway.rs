// backend/src/gateway.rs — 一个监听，两条路由。
//
// 1.2.0 里 mock 和 share 各自 bind 一个端口（8787 / 17878）。实际用起来是这样：
// 想给同事分享一个 collection，得先记 17878、再记 8787，防火墙弹两次；两个服务
// 都得先启动、都占一个端口。所以 1.2.1 起合并成一个监听：
//
//   端口收到请求 → 读一次 → 路径是 /_wpa/* ? share::handle : mock::handle
//
// **关键：共用监听不等于共用开关。** 端口开着只代表「有人在听」，不代表 mock 能用：
//   · mock 没启动            → 404 {"mock":"off"}，并说明「端口在监听，但 mock 没开」
//   · mock 没开局域网、对端又不是本机 → 403 {"mock":"local-only"}
//   · 路由表里没有这条路径    → 404 {"mock":"miss"}（原有行为，带孩子气提示）
// 这两道门禁都在 mock::handle 里，不在这里——gateway 只管分派，不替任何一边做决定。
//
// 绑定地址由「当前需要的最大暴露面」决定：只有 mock 时绑 127.0.0.1（不惊动防火墙），
// share 起来时按**用户在下拉里选的那个地址**重绑（默认仍是 127.0.0.1，选了「所有网卡」
// 才到 0.0.0.0）。反过来会缩：share 停了、只剩 mock 时收回回环——以前只增不减，
// 开过一次分享端口就永远对外。两个开关都关了才真正关监听、还端口。

use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::mock;
use crate::share;
use crate::wire;

const ACCEPT_POLL: Duration = Duration::from_millis(50);
/// 端口回退跨度：从想要的端口往后试这么多个，全占就让系统分配。
const PORT_SPAN: u16 = 20;
/// 同时在处理的连接数上限。以前是「来一个开一个线程、永不设限」：
/// 一个慢速连接就能占住一个线程，几百个连接就能把进程拖死。
const CONN_MAX: u64 = 128;

/// 实际生效的连接上限。
///
/// 默认就是 128；`WPA_CONN_MAX` 只给测试与诊断用 —— 想在 mac / windows 上验证
/// 「第 N+1 个连接被拒绝」，把上限压到 8 比在 CI 里压满 128 个真连接稳得多
/// （那两个平台的 loopback 建连速度撑不住，压不上去就测不到）。夹在 1..4096，
/// 免得一个手滑的 0 让服务彻底不可用。
fn conn_max() -> u64 {
    static M: OnceLock<u64> = OnceLock::new();
    *M.get_or_init(|| {
        std::env::var("WPA_CONN_MAX")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|n| *n >= 1 && *n <= 4096)
            .unwrap_or(CONN_MAX)
    })
}
/// 单连接的读写超时。必须在**读请求之前**设上，否则慢速攻击可以一直挂在读上。
const IO_TIMEOUT: Duration = Duration::from_secs(10);
/// 分享端点只收小 JSON（投稿正文加密后也就几百 KB）。
const SHARE_BODY_MAX: usize = 8 * 1024 * 1024;

struct State {
    running: AtomicBool,
    /// accept 线程是否还活着。stop 时要等它真的退出，否则紧接着 bind 同一个端口会撞车。
    alive: AtomicBool,
    host: Mutex<String>,
    port: AtomicU64,
    stop: Mutex<Option<Arc<AtomicBool>>>,
    conns: AtomicU64,
    /// 正在处理的连接数（并发门禁用）。conns 是累计值，给界面看的。
    active: AtomicU64,
    last_peer: Mutex<String>,
}

/// 连接线程的计数守护。
///
/// 以前是在 `dispatch(stream, peer)` 之后手写一行 `active.fetch_sub`：一旦 dispatch
/// 里 panic（解析越界、unwrap 遇上坏数据），那一行永远执行不到，`active` 只增不减，
/// 128 次之后所有新连接都被 503 —— 而且不重启进程恢复不了。用 Drop 兜住所有退出路径。
struct ConnSlot;
impl Drop for ConnSlot {
    fn drop(&mut self) {
        state().active.fetch_sub(1, Ordering::SeqCst);
    }
}

fn state() -> &'static State {
    static S: OnceLock<State> = OnceLock::new();
    S.get_or_init(|| State {
        running: AtomicBool::new(false),
        alive: AtomicBool::new(false),
        host: Mutex::new("127.0.0.1".to_string()),
        port: AtomicU64::new(0),
        stop: Mutex::new(None),
        conns: AtomicU64::new(0),
        active: AtomicU64::new(0),
        last_peer: Mutex::new(String::new()),
    })
}

pub fn is_running() -> bool {
    state().running.load(Ordering::SeqCst)
}

pub fn port() -> u16 {
    state().port.load(Ordering::SeqCst) as u16
}

pub fn host() -> String {
    state().host.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/* ===================== 对外 ===================== */

/// 保证监听在跑。已经在跑就复用（端口以先起的为准），只在「暴露面需要变大」时重绑。
/// 返回值里的 `port` 是**实际**端口——UI 必须用它，不能用用户填的那个。
pub fn ensure(want_host: &str, want_port: u16) -> Result<Value, String> {
    let want_host = if want_host.trim().is_empty() {
        "127.0.0.1"
    } else {
        want_host.trim()
    };
    let st = state();

    if st.running.load(Ordering::SeqCst) {
        let cur_host = self::host();
        let cur_port = port();
        if needs_wider(want_host, &cur_host) {
            let p = rebind(want_host, cur_port)?;
            return Ok(json!({
                "host": want_host,
                "port": p,
                "reused": true,
                "widened": true,
            }));
        }
        return Ok(json!({
            "host": cur_host,
            "port": cur_port,
            "reused": true,
            "widened": false,
        }));
    }

    let p = spawn(want_host, want_port)?;
    Ok(json!({
        "host": want_host,
        "port": p,
        "reused": false,
        "widened": false,
    }))
}

/// mock 和 share 都关掉之后才真正停监听。由两个模块 stop() 调用。
pub fn release_if_idle() {
    if share::is_running() {
        return;
    }
    if mock::is_running() {
        /* 分享停了、只剩 mock：绑定地址要缩回去。
           以前的注释写着「反过来不缩」，理由是怕断掉正在连的同事 —— 但那一刻
           分享已经关了，0.0.0.0 上就只剩 mock 在对外，那才是真正该收回的暴露面。 */
        narrow_to_mock();
        return;
    }
    shutdown();
}

fn narrow_to_mock() {
    let cur = host();
    if cur != "0.0.0.0" && cur != "::" {
        return;
    }
    let want = mock::want_host();
    if want == "0.0.0.0" || want == "::" {
        return; // mock 自己也要对外开放
    }
    let p = port();
    let _ = rebind(&want, p);
}

/// 实际生效的连接上限（`WPA_CONN_MAX` 覆盖后的值）。报给 status，
/// 免得「为什么 9 个连接就没满」这种问题只能靠猜。
pub fn conn_max_value() -> u64 {
    conn_max()
}

/// 正在处理的连接数（并发门禁用的那个）。`conns` 是累计值，说明不了「现在挤不挤」；
/// 这个才是「为什么新连接被拒」的答案，所以 status 也把它报出来。
pub fn active() -> u64 {
    state().active.load(Ordering::SeqCst)
}

pub fn status() -> Value {
    json!({
        "running": is_running(),
        "host": host(),
        "port": port(),
        "conns": state().conns.load(Ordering::SeqCst),
        "active": active(),
        "lastPeer": state().last_peer.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        "mockOn": mock::is_running(),
        "shareOn": share::is_running(),
    })
}

pub fn shutdown() {
    let st = state();
    let flag = st.stop.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(f) = flag {
        f.store(true, Ordering::SeqCst);
    }
    /* 等 accept 线程把 listener drop 掉。有上限：宁可端口晚一点释放，
       也不能让 UI 卡在一个永不返回的命令上（mock 原来就是这么做的）。 */
    let deadline = Instant::now() + Duration::from_millis(600);
    while st.alive.load(Ordering::SeqCst) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    st.running.store(false, Ordering::SeqCst);
    st.port.store(0, Ordering::SeqCst);
}

/* ===================== 内部 ===================== */

/// 现在绑的是回环（或某个具体网卡），而新来的要求 0.0.0.0 —— 必须重绑。
fn needs_wider(want: &str, cur: &str) -> bool {
    (want == "0.0.0.0" || want == "::") && cur != want
}

fn rebind(host: &str, same_port: u16) -> Result<u16, String> {
    shutdown();
    // 端口通常能立刻拿回来（Windows 允许重启监听同一个端口）；万一真被别的进程抢了，
    // 走 PORT_SPAN 回退，反正返回值会带回实际端口。
    spawn(host, same_port)
}

fn spawn(host: &str, want_port: u16) -> Result<u16, String> {
    let listener = bind_with_span(host, want_port)?;
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    if listener.set_nonblocking(true).is_err() {
        return Err("无法把监听器设为非阻塞，服务未启动".to_string());
    }

    let stop_flag = Arc::new(AtomicBool::new(false));
    let st = state();
    {
        *st.host.lock().unwrap_or_else(|e| e.into_inner()) = host.to_string();
        st.port.store(port as u64, Ordering::SeqCst);
        st.running.store(true, Ordering::SeqCst);
        st.alive.store(true, Ordering::SeqCst);
        *st.stop.lock().unwrap_or_else(|e| e.into_inner()) = Some(stop_flag.clone());
    }

    let flag = stop_flag.clone();
    thread::Builder::new()
        .name("wpa-gateway".to_string())
        .spawn(move || {
            // listener 归本线程所有：循环一退出就 drop，端口立刻释放。
            while !flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, addr)) => {
                        let peer = addr.ip().to_string();
                        let st = state();
                        st.conns.fetch_add(1, Ordering::SeqCst);
                        *st.last_peer.lock().unwrap_or_else(|e| e.into_inner()) = peer.clone();
                        /* 并发门禁：超了就回一个 503 再关，别让 129 个慢速连接
                           各占一个线程把进程拖死。 */
                        if st.active.fetch_add(1, Ordering::SeqCst) >= conn_max() {
                            st.active.fetch_sub(1, Ordering::SeqCst);
                            reject_busy(stream);
                            continue;
                        }
                        let _ = thread::Builder::new()
                            .name("wpa-conn".to_string())
                            .spawn(move || {
                                // 进线程就拿到槽位，函数怎么退出（正常返回 / panic）都会还回去。
                                let _slot = ConnSlot;
                                dispatch(stream, peer);
                            });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(ACCEPT_POLL);
                    }
                    Err(_) => thread::sleep(ACCEPT_POLL),
                }
            }
            drop(listener);
            let st = state();
            st.alive.store(false, Ordering::SeqCst);
            st.running.store(false, Ordering::SeqCst);
        })
        .map_err(|e| format!("启动监听线程失败：{}", e))?;

    Ok(port)
}

fn bind_with_span(host: &str, want: u16) -> Result<TcpListener, String> {
    let first = if want == 0 { 8787 } else { want };
    let mut p = first;
    loop {
        if let Ok(l) = TcpListener::bind((host, p)) {
            return Ok(l);
        }
        if p >= first.saturating_add(PORT_SPAN) {
            break;
        }
        p += 1;
    }
    // 都被占：让系统分配一个，至少服务能起来（端口会写回 UI）。
    TcpListener::bind((host, 0u16))
        .map_err(|e| format!("端口 {}–{} 都被占用，且系统分配也失败：{}", first, p, e))
}

fn dispatch(stream: TcpStream, peer: String) {
    /* 超时必须在读之前设：read_request 里所有读都在这个 stream 上，
       慢速连接（先声明 Content-Length、再一字节一字节拖）会一直挂到超时为止。 */
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let req = match wire::read_request(&stream, max_body_for) {
        Some(r) => r,
        None => return,
    };
    if is_share_path(&req.path) {
        share::handle(stream, req, peer);
    } else {
        mock::handle(stream, req, peer);
    }
}

/// 分享端点的 body 都是小 JSON；mock 保留原来的 16 MiB（它本来就要收各种上传）。
fn max_body_for(path: &str) -> usize {
    if is_share_path(path) {
        SHARE_BODY_MAX
    } else {
        wire::MAX_BODY_BYTES
    }
}

fn reject_busy(mut stream: TcpStream) {
    use std::io::Write;
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let body = b"{\"error\":\"E_BUSY\",\"message\":\"too many connections\"}";
    let head = format!(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\n\
         Cache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn is_share_path(p: &str) -> bool {
    p == "/_wpa" || p.starts_with("/_wpa/")
}
