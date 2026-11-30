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
// 一旦 share 起来就重绑到 0.0.0.0。反过来不缩：缩会断掉正在连的同事。
// 两个开关都关了才真正关监听、还端口。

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

struct State {
    running: AtomicBool,
    /// accept 线程是否还活着。stop 时要等它真的退出，否则紧接着 bind 同一个端口会撞车。
    alive: AtomicBool,
    host: Mutex<String>,
    port: AtomicU64,
    stop: Mutex<Option<Arc<AtomicBool>>>,
    conns: AtomicU64,
    last_peer: Mutex<String>,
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
    if mock::is_running() || share::is_running() {
        return;
    }
    shutdown();
}

pub fn status() -> Value {
    json!({
        "running": is_running(),
        "host": host(),
        "port": port(),
        "conns": state().conns.load(Ordering::SeqCst),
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
                        let _ = thread::Builder::new()
                            .name("wpa-conn".to_string())
                            .spawn(move || dispatch(stream, peer));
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
    let req = match wire::read_request(&stream) {
        Some(r) => r,
        None => return,
    };
    if is_share_path(&req.path) {
        share::handle(stream, req, peer);
    } else {
        mock::handle(stream, req, peer);
    }
}

fn is_share_path(p: &str) -> bool {
    p == "/_wpa" || p.starts_with("/_wpa/")
}
