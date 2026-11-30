/* 共用监听的两条门禁（真二进制）。
 *
 * 跑：WP_BIN=<解包后的 exe> node tools/lan-gate.test.mjs
 *
 * 为什么单独一条：share-wire.test.mjs 从 127.0.0.1 发请求，`peer_addr` 永远是回环，
 * 所以「非本机来源要挡住 mock」这条分支在那边永远走不到。这条用**本机的局域网 IP**
 * 去连（本机也能连自己的网卡地址），peer 就变成了非回环地址，正好验证：
 *   · 端口从回环重绑到 0.0.0.0 之后，mock 仍然只对本机开放（403 local-only）
 *   · 同一个端口上的分享对局域网是通的
 *   · 显式打开「允许局域网」之后 mock 才放行
 * 没有非回环网卡的机器（容器）直接 skip。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const CANDIDATES = [
  process.env.WP_BIN,
  'backend/target/release/dbx-plugin-warren-polaris-api',
  'backend/target/release/dbx-plugin-warren-polaris-api.exe',
  'target/release/dbx-plugin-warren-polaris-api',
  'target/release/dbx-plugin-warren-polaris-api.exe',
].filter(Boolean);

const bin = CANDIDATES.find((p) => {
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
});
if (!bin) {
  console.log('skip: 没找到 sidecar 二进制（先 cargo build --release，或设 WP_BIN）');
  process.exit(0);
}

const lan = Object.values(os.networkInterfaces())
  .flat()
  .filter((x) => x && (x.family === 'IPv4' || x.family === 4) && !x.internal)
  .map((x) => x.address)[0];
if (!lan) {
  console.log('skip: 这台机器没有非回环 IPv4，验证不了「非本机来源」');
  process.exit(0);
}

let pass = 0, fail = 0;
const ck = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wpa-langate-'));
const child = spawn(path.resolve(bin), [], { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (d) => { stderr += d.toString(); });

let outBuf = '';
const pending = new Map();
child.stdout.on('data', (d) => {
  outBuf += d.toString();
  let i;
  while ((i = outBuf.indexOf('\n')) >= 0) {
    const line = outBuf.slice(0, i).trim();
    outBuf = outBuf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch (e) { continue; }
    if (m && m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});

let seq = 0;
function call(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(method + ' 超时')), 8000);
    pending.set(id, (m) => { clearTimeout(t); resolve(m.result || m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  });
}

function get(host, port, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: p, method: 'GET', timeout: 4000 }, (r) => {
      let b = '';
      r.on('data', (d) => { b += d; });
      r.on('end', () => resolve({ s: r.statusCode, b }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

const ROUTES = [{ method: 'GET', path: '/api/user', status: 200, body: '{"ok":true}' }];

try {
  console.log('本机局域网 IP：' + lan + '（用它连自己，peer 就不是回环了）');

  const m1 = await call('mock/start', { host: '127.0.0.1', port: 8787, routes: ROUTES });
  const port = m1.port;
  ck('mock 先起，拿到端口 ' + port, !!m1.running && !!port);
  ck('本机打 mock → 200', (await get('127.0.0.1', port, '/api/user')).s === 200);

  const s1 = await call('share/start', { host: '0.0.0.0', port, root });
  ck('share 复用同一个端口', s1.port === port, { share: s1.port, mock: port });
  ck('share/start 报 shared=true', s1.shared === true, s1.shared);

  const st = await call('mock/status', { since: 0 });
  ck('重绑后 listenHost = 0.0.0.0', st.listenHost === '0.0.0.0', st.listenHost);
  ck('重绑之后本机打 mock 仍然 200', (await get('127.0.0.1', port, '/api/user')).s === 200);

  const viaLan = await get(lan, port, '/api/user');
  ck('从局域网地址打 mock → 403 local-only',
    viaLan.s === 403 && /local-only/.test(viaLan.b), { s: viaLan.s, b: viaLan.b.slice(0, 90) });
  ck('同一端口上的分享对局域网可达', (await get(lan, port, '/_wpa/ping')).s === 200);

  await call('mock/start', { host: '0.0.0.0', port, routes: ROUTES });
  ck('显式打开局域网后 mock 才放行', (await get(lan, port, '/api/user')).s === 200);

  await call('mock/stop', {});
  ck('停 mock 后分享仍可达', (await get(lan, port, '/_wpa/ping')).s === 200);
  const off = await get('127.0.0.1', port, '/api/user');
  ck('停 mock 后 mock 路径回 404 mock:off', off.s === 404 && /"mock":"off"/.test(off.b), off.s);

  await call('share/stop', {});
  let closed = false;
  try { await get('127.0.0.1', port, '/_wpa/ping'); } catch (e) { closed = true; }
  ck('两边都停 → 端口关闭', closed);
} catch (e) {
  fail++;
  console.log('✗ 异常：' + e.message);
  console.log(stderr.slice(0, 400));
} finally {
  child.kill();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
