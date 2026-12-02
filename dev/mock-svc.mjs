/* dev/mock-svc.mjs — dev-server 用的内存版 mock 服务。
 *
 * 只给本地调试 / 端到端脚本用：接口形状、CORS、日志字段、端口回退都对齐
 * backend/src/mock.rs，这样浏览器里能跑通的，装到真插件里也一模一样。
 * 真实现是零依赖的 Rust（std::net），这里用 node:http —— 两者都刻意不引框架。
 */

import http from 'node:http';

const PORT_MIN = 8787;
const PORT_MAX = 8797;
const LOG_CAP = 200;
const DELAY_MAX = 30000;

let srv = null;
let routes = [];
let log = [];
let seq = 0;
let hits = {};
let bound = { host: '127.0.0.1', port: 0 };

function splitPath(p) {
  return String(p || '/').split('/').filter(Boolean);
}

function segOf(part) {
  let m = /^\{\{\s*([\w.-]+)\s*\}\}$/.exec(part);
  if (m && !m[1].startsWith('$')) return { param: m[1] };
  m = /^:([A-Za-z_][\w-]*)$/.exec(part);
  if (m) return { param: m[1] };
  return { lit: part };
}

function normalize(r) {
  const path = String(r.path || '/').replace(/[?#].*$/, '') || '/';
  return {
    method: String(r.method || 'GET').toUpperCase(),
    path: path.length > 1 ? path.replace(/\/+$/, '') || '/' : path,
    status: Number(r.status) >= 100 && Number(r.status) <= 599 ? Number(r.status) : 200,
    delay: Math.min(DELAY_MAX, Math.max(0, Number(r.delay) || 0)),
    headers: Array.isArray(r.headers) ? r.headers : [],
    body: String(r.body == null ? '' : r.body),
    vars: r.vars && typeof r.vars === 'object' ? r.vars : {},
    interfaceId: r.interfaceId || '',
    disabled: !!r.disabled,
    source: r.source || ''
  };
}

/* 与 Rust 侧 render() 同语义：路径参数 > 文件变量 > 内置变量 > 原样保留 */
function render(text, params, vars) {
  return String(text).replace(/\{\{\s*([^}]+?)\s*\}\}/g, (m, name) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) return params[name];
    if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];
    if (name === '$guid' || name === '$uuid') {
      const h = () => Math.random().toString(16).slice(2, 6);
      return h() + h() + '-' + h() + '-' + h() + '-' + h() + '-' + h() + h() + h();
    }
    if (name === '$timestamp') return String(Math.floor(Date.now() / 1000));
    if (name === '$randomInt') return String(Math.floor(Math.random() * 1000));
    if (name === '$datetimeIso') return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    return m;
  });
}

function match(method, path) {
  const want = splitPath(path);
  let disabledHit = null;
  for (const r of routes) {
    if (r.method !== method) continue;
    const have = splitPath(r.path);
    if (have.length !== want.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < have.length; i++) {
      const seg = segOf(have[i]);
      if (seg.param) {
        if (!want[i]) { ok = false; break; }
        params[seg.param] = decodeURIComponent(want[i]);
      } else if (seg.lit !== want[i]) { ok = false; break; }
    }
    if (!ok) continue;
    if (!r.disabled) return { hit: r, params };
    if (!disabledHit) disabledHit = r;
  }
  return disabledHit ? { disabled: disabledHit } : { miss: true };
}

/* 和 backend/src/mock.rs 的 origin_allowed() 逐条对齐：
 * 只认 localhost / *.local / 回环 / 私网 / 链路本地。
 * 别人机器上的网页（公网 origin）连本机 mock 时一个 CORS 头都拿不到。 */
function originAllowed(origin) {
  const m = /^[a-z]+:\/\/([^/]+)/i.exec(String(origin || ''));
  if (!m) return false;
  let host = m[1];
  const br = host.lastIndexOf(']');
  /* IPv6 字面量：[::1]:8787 的冒号不能当端口分隔符 */
  host = br >= 0 ? host.slice(0, br + 1) : host.split(':')[0];
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const o = h.split('.').map(Number);
    if (o[0] === 127 || o[0] === 10) return true;                       /* 回环 / 10/8 */
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;          /* 172.16/12 */
    if (o[0] === 192 && o[1] === 168) return true;                      /* 192.168/16 */
    if (o[0] === 169 && o[1] === 254) return true;                      /* 链路本地 */
    return false;
  }
  return h === '::1';
}

function corsHeaders(req) {
  const asked = req.headers['access-control-request-headers'] || '*';
  const origin = req.headers.origin || '';
  const out = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': asked,
    'Access-Control-Expose-Headers': '*',
    'Access-Control-Max-Age': '86400'
  };
  if (!origin) {
    /* 非浏览器（curl / Postman）：CORS 对它没意义，给 * 只是不让人困惑 */
    out['Access-Control-Allow-Origin'] = '*';
  } else if (originAllowed(origin)) {
    out['Access-Control-Allow-Origin'] = origin;
    out.Vary = 'Origin';
    /* PNA 解决的是「内网页面访问内网服务」，不是「公网页面访问本机」 */
    out['Access-Control-Allow-Private-Network'] = 'true';
  }
  return out;
}

function pushLog(entry) {
  seq += 1;
  log.push(Object.assign({ seq: seq }, entry));
  while (log.length > LOG_CAP) log.shift();
}

function handler(req, res) {
  const started = Date.now();
  const url = String(req.url || '/');
  const qi = url.indexOf('?');
  const path = (qi >= 0 ? url.slice(0, qi) : url) || '/';
  const clean = path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
  const method = String(req.method || 'GET').toUpperCase();
  const cors = corsHeaders(req);
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');

  if (method === 'OPTIONS') {
    res.writeHead(204, Object.assign({ 'Content-Length': 0 }, cors));
    res.end();
    return;
  }

  const m = match(method, clean);

  const sendJson = (status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    }, cors));
    res.end(body);
  };

  if (m.miss) {
    const cands = routes
      .map(r => ({ d: lev(clean, r.path), s: r.method + ' ' + r.path }))
      .sort((a, b) => a.d - b.d).slice(0, 3).filter(x => x.d <= Math.max(clean.length, 6))
      .map(x => x.s);
    pushLog({ at: Date.now(), ip, method, path: clean, interfaceId: '', status: 404, ms: Date.now() - started });
    sendJson(404, { mock: 'miss', method, path: clean, reason: 'no-route', candidates: cands });
    return;
  }

  if (m.disabled) {
    pushLog({ at: Date.now(), ip, method, path: clean, interfaceId: m.disabled.interfaceId, status: 404, ms: Date.now() - started });
    sendJson(404, {
      mock: 'miss', method, path: clean, reason: 'disabled',
      hint: '这条路由被 # @disabled 关掉了（不是路径写错）',
      route: m.disabled.path, source: m.disabled.source
    });
    return;
  }

  const r = m.hit;
  const finish = () => {
    const body = render(r.body, m.params, r.vars);
    const headers = Object.assign({}, cors);
    let hasType = false;
    for (const h of r.headers) {
      if (!h || !h.k) continue;
      if (/^content-length$/i.test(h.k)) continue;
      if (/^content-type$/i.test(h.k)) hasType = true;
      if (/^connection$/i.test(h.k) || /^access-control-allow-origin$/i.test(h.k)) continue;
      headers[h.k] = h.v;
    }
    if (!hasType) headers['Content-Type'] = 'application/json; charset=utf-8';
    headers['Content-Length'] = Buffer.byteLength(body);
    headers['X-Mock-Route'] = r.path;
    const key = r.method + ' ' + r.path;
    hits[key] = (hits[key] || 0) + 1;
    pushLog({ at: Date.now(), ip, method, path: clean, interfaceId: r.interfaceId, status: r.status, ms: Date.now() - started });
    res.writeHead(r.status, headers);
    res.end(body);
  };

  if (r.delay > 0) setTimeout(finish, r.delay);
  else finish();
}

function lev(a, b) {
  const x = String(a), y = String(b);
  const dp = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (x[i - 1] === y[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[y.length];
}

/* ---------------- 对外 ---------------- */

export async function start(host, wantPort, incoming) {
  await stop();
  routes = (incoming || []).map(normalize);
  const want = Number(wantPort) >= PORT_MIN && Number(wantPort) <= PORT_MAX ? Number(wantPort) : PORT_MIN;
  const bindHost = host && String(host).trim() ? String(host).trim() : '127.0.0.1';

  let port = 0;
  let lastErr = null;
  for (let p = want; p <= PORT_MAX; p++) {
    try {
      srv = await listen(bindHost, p);
      port = p;
      break;
    } catch (e) { lastErr = e; }
  }
  if (!srv) {
    try { srv = await listen(bindHost, 0); port = srv.address().port; } catch (e) {
      throw new Error('端口 ' + PORT_MIN + '–' + PORT_MAX + ' 都被占用：' + (lastErr ? lastErr.message : e.message));
    }
  }
  srv.on('request', handler);
  bound = { host: bindHost, port };
  log = []; seq = 0; hits = {};
  return { running: true, host: bindHost, port, routes: routes.filter(r => !r.disabled).length };
}

function listen(host, port) {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(port, host, () => {
      s.removeListener('error', reject);
      resolve(s);
    });
  });
}

export async function stop() {
  const s = srv;
  srv = null;
  bound = { host: '127.0.0.1', port: 0 };
  if (s) await new Promise(r => s.close(() => r()));
  return { ok: true };
}

export function reload(incoming) {
  routes = (incoming || []).map(normalize);
  return { count: routes.filter(r => !r.disabled).length, total: routes.length };
}

export function status(since) {
  return {
    running: !!srv,
    host: bound.host,
    port: bound.port,
    seq,
    hits,
    log: log.filter(e => e.seq > (Number(since) || 0))
  };
}

export function clearLog() {
  log = []; seq = 0; hits = {};
  return { ok: true };
}
