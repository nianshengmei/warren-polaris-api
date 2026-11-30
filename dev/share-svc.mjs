/* dev/share-svc.mjs — dev-server 用的内存版分享服务。
 *
 * 只给本地调试 / 端到端脚本用：端点表、token 门禁、202+inbox、CORS 全部对齐
 * backend/src/share.rs。**改任何一边的协议都必须同步改另一边**，否则 e2e 会假绿
 * （1.1.4 就是这么漏掉了 Rust 响应缺空行的 bug，所以真机还要跑 wire 测试）。
 *
 * 真实现是零依赖的 Rust（std::net 手写 HTTP/1.1），这里用 node:http —— 都不引框架。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT_DEFAULT = 17878;
const EVENTS_MAX_WAIT = 30000;
const EVENTS_POLL = 200;

let srv = null;
let bound = { host: '0.0.0.0', port: 0 };
let root = '';
let inboxSeq = 0;

function nowMs() { return Date.now(); }

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v));
}

/* 与 share.rs 的 safe_id 完全一致：shareId / commitId 只能这些字符，
 * 否则 `../../x` 能读写任意路径。两边必须同步。 */
function safeId(s) {
  return typeof s === 'string' && s.length >= 4 && s.length <= 64 && /^[A-Za-z0-9_-]+$/.test(s);
}

function newId() {
  // 与 Rust 的 {:x}{:04x} 形状一致：时间戳 + 序号
  return Date.now().toString(16) + (inboxSeq++ & 0xffff).toString(16).padStart(4, '0');
}

function send(res, status, body, extra) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': '*',
    'Content-Length': Buffer.byteLength(text),
  };
  if (extra) Object.assign(headers, extra);
  res.writeHead(status, headers);
  res.end(text);
}

function sendCode(res, status, code, message) {
  send(res, status, { error: code, message });
}

function checkToken(sid, req) {
  if (!safeId(sid)) return { status: 400, code: 'E_BAD_SHARE', message: '缺少或非法的 shareId' };
  const meta = readJson(path.join(root, sid, 'share.json'));
  if (!meta) return { status: 404, code: 'E_NOT_FOUND', message: '这个分享不存在' };
  if (meta.stopped) return { status: 410, code: 'E_ENDED', message: '分享已结束' };
  const want = String(meta.token || '');
  if (!want) return { status: 503, code: 'E_NO_TOKEN', message: '分享还没准备好' };
  const got = String(req.headers['x-wpa-token'] || '');
  if (got !== want) return { status: 401, code: 'E_NO_TOKEN', message: '口令不对，或需要重新配对' };
  return null;
}

function peerIp(req) {
  const a = req.socket.remoteAddress || '';
  return a.replace(/^::ffff:/, '');
}

function stateSeq(sid) {
  const s = readJson(path.join(root, sid, 'state.json'));
  return s && Number.isFinite(s.seq) ? s.seq : 0;
}

function collectBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > 16 * 1024 * 1024) { req.destroy(); resolve(''); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

async function handle(req, res) {
  const url = new URL(req.url || '/', 'http://x');
  const p = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  const q = (k) => url.searchParams.get(k) || '';

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
      'Access-Control-Max-Age': '86400',
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  /* ---------- 公开端点 ---------- */

  if (p === '/_wpa/ping') {
    const idx = readJson(path.join(root, 'index.json')) || {};
    send(res, 200, {
      app: 'wpa-share',
      api: 1,
      name: idx.name || '',
      shares: idx.shares || [],
      reachableAt: { ip: peerIp(req) },
    });
    return;
  }

  if (p === '/_wpa/whoami') {
    send(res, 200, {
      yourIp: peerIp(req),
      myPort: bound.port,
      myIp: bound.ip === '0.0.0.0' ? '127.0.0.1' : bound.ip,
      claimedPort: String(req.headers['x-wpa-my-port'] || ''),
    });
    return;
  }

  if (p === '/_wpa/pair-info') {
    const sid = q('shareId');
    if (!safeId(sid)) { sendCode(res, 400, 'E_BAD_SHARE', 'shareId 不合法'); return; }
    const box = readJson(path.join(root, sid, 'pair.json'));
    if (!box) { sendCode(res, 404, 'E_NOT_FOUND', '这个分享不存在，或已停止分享'); return; }
    send(res, 200, box);
    return;
  }

  /* ---------- 需要 token ---------- */

  const sid = q('shareId') || String(req.headers['x-wpa-share'] || '');
  const bad = checkToken(sid, req);
  if (bad) { sendCode(res, bad.status, bad.code, bad.message); return; }

  const sdir = path.join(root, sid);

  if (p === '/_wpa/state') {
    const v = readJson(path.join(sdir, 'state.json'));
    if (!v) { sendCode(res, 404, 'E_NOT_FOUND', '分享状态还没生成'); return; }
    send(res, 200, v);
    return;
  }

  if (p === '/_wpa/versions') {
    const v = readJson(path.join(sdir, 'versions', 'index.json'));
    send(res, 200, v || []);
    return;
  }

  if (p === '/_wpa/snapshot') {
    const n = Number(q('seq'));
    if (!Number.isFinite(n) || n <= 0) { sendCode(res, 400, 'E_BAD_SEQ', 'seq 必须是数字'); return; }
    const name = String(n).padStart(6, '0');
    const meta = readJson(path.join(sdir, 'versions', name + '.meta.json'));
    const body = readJson(path.join(sdir, 'versions', name + '.body.enc'));
    if (!meta || !body) { sendCode(res, 404, 'E_NO_VERSION', '没有这个版本'); return; }
    send(res, 200, { seq: n, meta, body });
    return;
  }

  if (p === '/_wpa/commit' && req.method === 'GET') {
    const id = q('id');
    if (!safeId(id)) { sendCode(res, 400, 'E_BAD_ID', '缺少 id'); return; }
    const v = readJson(path.join(sdir, 'commits', id + '.result.json'));
    send(res, 200, v || { status: 'pending' });
    return;
  }

  if (p === '/_wpa/commit' || p === '/_wpa/lock' || p === '/_wpa/members') {
    if (req.method !== 'POST') { sendCode(res, 405, 'E_METHOD', '这个端点只接受 POST'); return; }
    const body = await collectBody(req);
    const id = newId();
    const item = {
      id,
      shareId: sid,
      kind: p.replace('/_wpa/', ''),
      method: req.method,
      path: p,
      query: Array.from(url.searchParams.entries()).map(([k, v]) => ({ k, v })),
      headers: Object.entries(req.headers).map(([k, v]) => ({ k, v: String(v) })),
      body,
      peerIp: peerIp(req),
      at: nowMs(),
    };
    writeJson(path.join(sdir, 'inbox', id + '.req.json'), item);
    send(res, 202, { accepted: true, commitId: id });
    return;
  }

  if (p === '/_wpa/events') {
    const since = Number(q('since')) || 0;
    const wait = Math.min(Number(q('timeout')) || 20000, EVENTS_MAX_WAIT);
    const t0 = Date.now();
    let latest = readJson(path.join(sdir, 'state.json')) || { seq: since };
    while (Date.now() - t0 < wait) {
      if (stateSeq(sid) > since) {
        latest = readJson(path.join(sdir, 'state.json')) || latest;
        break;
      }
      await new Promise((r) => setTimeout(r, EVENTS_POLL));
    }
    send(res, 200, latest);
    return;
  }

  sendCode(res, 404, 'E_NOT_FOUND', '没有这个端点');
}

/* ===================== 生命周期 ===================== */

export async function start(host, wantPort, rootDir, fallback) {
  /* 必须等旧的 close 回调跑完：node:http 的 close 是异步的，不 await 就 listen
     同一个端口会 EADDRINUSE，看起来像「端口被占用」其实是自己没退干净。 */
  await stop();
  return new Promise((resolve, reject) => {
    root = rootDir || '';
    if (!root) { reject(new Error('没有指定分享数据目录')); return; }
    fs.mkdirSync(root, { recursive: true });

    const want = Number(wantPort) || PORT_DEFAULT;
    const bindHost = !host || !String(host).trim() ? '0.0.0.0' : String(host).trim();

    const attempt = (port, left) => {
      const s = http.createServer((req, res) => {
        handle(req, res).catch((e) => {
          try { sendCode(res, 500, 'E_INTERNAL', String(e && e.message || e)); } catch (x) { }
        });
      });
      s.on('error', (e) => {
        if (e && e.code === 'EADDRINUSE' && left > 0) { attempt(port + 1, left - 1); return; }
        reject(new Error(e && e.code === 'EADDRINUSE'
          ? '端口 ' + port + ' 被占用。换一个端口再试。'
          : String(e && e.message || e)));
      });
      s.listen(port, bindHost, () => {
        srv = s;
        bound = { host: bindHost, port: s.address().port };
        resolve({ running: true, host: bindHost, port: bound.port, root });
      });
    };

    attempt(want, fallback ? 20 : 0);
  });
}

export function stop() {
  return new Promise((resolve) => {
    if (!srv) { resolve({ ok: true }); return; }
    const s = srv;
    srv = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      bound = { host: '0.0.0.0', port: 0 };
      resolve({ ok: true });
    };
    s.close(finish);
    /* 长轮询会拖住 close，e2e 里不能干等；500ms 后强制算退干净 */
    setTimeout(finish, 500);
  });
}

export function status() {
  let n = 0;
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      try { n += fs.readdirSync(path.join(root, d.name, 'inbox')).length; } catch (e) { }
    }
  } catch (e) { }
  return { running: !!srv, host: bound.host, port: bound.port, root, inbox: n };
}

export function listInbox() {
  const items = [];
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(root, d.name, 'inbox');
      let files = [];
      try { files = fs.readdirSync(dir); } catch (e) { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const v = readJson(path.join(dir, f));
        if (v) items.push(v);
      }
    }
  } catch (e) { }
  items.sort((a, b) => (a.at || 0) - (b.at || 0));
  return { items };
}

export function resolveCommit(id, shareId, result) {
  if (!safeId(id) || !safeId(shareId)) return { ok: false, error: 'E_BAD_ID' };
  const sdir = path.join(root, shareId);
  const out = Object.assign({ at: nowMs() }, result || {});
  writeJson(path.join(sdir, 'commits', id + '.result.json'), out);
  try { fs.unlinkSync(path.join(sdir, 'inbox', id + '.req.json')); } catch (e) { }
  return { ok: true };
}
