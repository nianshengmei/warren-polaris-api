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
/// 单行上限。`read_line` 在没有换行符时会一直往 String 里追加 —— 一个只发
/// "GET /aaaa…" 的连接就能把进程内存吃干。所以每一行都必须带着上限去读。
pub const MAX_LINE_BYTES: usize = 8 * 1024;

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

/// 读一行，最多 max 字节。返回 Some(字节数)，行没有在 max 之内结束、或流结束都返回 None。
fn read_line_capped<R: BufRead>(r: &mut R, max: usize, out: &mut String) -> Option<usize> {
    out.clear();
    let n = r.by_ref().take(max as u64).read_line(out).ok()?;
    if n == 0 {
        return None;
    }
    if !out.ends_with('\n') && out.len() >= max {
        return None; // 超长且没有换行：直接当坏请求
    }
    Some(n)
}

/// 读请求头 + 正文。
///
/// `max_body_for(path)` 在**解析出路径之后、读正文之前**决定这条路径允许多大 body：
/// 分享端点（/_wpa/*）都是小 JSON，不需要跟着 mock 一起开 16 MiB 的口子。
///
/// 正文按块累积，不按 Content-Length 一次性 `vec![0; len]` —— 后者在认证之前就
/// 能让人用一个先声明 16 MiB、然后一个字节都不发的连接把内存占住。
pub fn read_request<F>(stream: &TcpStream, max_body_for: F) -> Option<Request>
where
    F: Fn(&str) -> usize,
{
    // try_clone 而不是 &mut：请求读完之后原 stream 还要用来写响应。
    let rs = stream.try_clone().ok()?;
    let mut reader = BufReader::new(rs);

    let mut line = String::new();
    read_line_capped(&mut reader, MAX_LINE_BYTES, &mut line)?;
    let mut it = line.split_whitespace();
    let method = it.next()?.to_uppercase();
    let target = it.next()?.to_string();

    let mut headers: Vec<(String, String)> = Vec::new();
    let mut used = line.len();
    loop {
        let mut h = String::new();
        if read_line_capped(&mut reader, MAX_LINE_BYTES, &mut h).is_none() {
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

    let cap = max_body_for(&path).min(MAX_BODY_BYTES);
    let mut body: Vec<u8> = Vec::new();
    if len > 0 {
        if len > cap {
            return None;
        }
        let mut chunk = [0u8; 16 * 1024];
        let mut src = reader.by_ref().take(len as u64);
        loop {
            match src.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    body.extend_from_slice(&chunk[..n]);
                    if body.len() > cap {
                        return None;
                    }
                }
                Err(_) => return None,
            }
        }
        if body.len() != len {
            return None; // 早退：对方说有多少字节，实际没发全
        }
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
