// backend/src/wire.rs — mock 与 share 共用的 HTTP/1.1 读取层。
//
// 为什么要有这个文件：1.2.0 里 mock.rs 和 share.rs 各写了一份「读一行、读头、读 body」，
// 两份实现漂移过一次（mock 那份根本不读 body，share 那份读）。合成一个监听之后，
// 请求只能被读一次——所以读取逻辑必须只有一个实现，把 request 交给上层分派。
//
// 只做读和解析，不决定成败：拦不拦、回什么都在调用方（gateway / mock / share）。

use std::io::{BufRead, BufReader, Read};
use std::net::TcpStream;

pub const MAX_HEAD_BYTES: usize = 32 * 1024;
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

pub struct Request {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

pub fn hget(h: &[(String, String)], k: &str) -> String {
    h.iter()
        .find(|(kk, _)| kk.eq_ignore_ascii_case(k))
        .map(|(_, v)| v.clone())
        .unwrap_or_default()
}

pub fn qget(q: &[(String, String)], k: &str) -> String {
    q.iter()
        .find(|(kk, _)| kk == k)
        .map(|(_, v)| v.clone())
        .unwrap_or_default()
}

pub fn read_request(stream: &TcpStream) -> Option<Request> {
    // try_clone 而不是 &mut：请求读完之后原 stream 还要用来写响应。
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

    let (raw_path, raw_query) = match target.find('?') {
        Some(i) => (target[..i].to_string(), target[i + 1..].to_string()),
        None => (target.clone(), String::new()),
    };

    // 代理风格的请求行也要能认：GET http://host:port/v1/x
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

    let len = hget(&headers, "content-length")
        .trim()
        .parse::<usize>()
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

    Some(Request {
        method,
        path,
        query: parse_query(&raw_query),
        headers,
        body,
    })
}

fn parse_query(s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if s.is_empty() {
        return out;
    }
    for part in s.split('&') {
        if part.is_empty() {
            continue;
        }
        match part.find('=') {
            Some(i) => out.push((percent_decode(&part[..i]), percent_decode(&part[i + 1..]))),
            None => out.push((percent_decode(part), String::new())),
        }
    }
    out
}

pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let h = (b[i + 1] as char).to_digit(16);
            let l = (b[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (h, l) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        if b[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(b[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}
