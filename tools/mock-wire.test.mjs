/* sidecar 的 HTTP 线格式（真二进制，不是 dev 里的 Node 模拟）。
 *
 * 跑：node tools/mock-wire.test.mjs
 *     二进制默认找 backend/target/release/dbx-plugin-warren-polaris-api[.exe]，
 *     也可以用 WP_BIN 指定。找不到就跳过（本地没 cargo 是常态）。
 *
 * 为什么要有这一条：mock 的端到端全跑在 dev/mock-svc.mjs（Node 的等价实现）上，
 * 而它由 Node 的 http 模块拼响应，天生就是合法的。真 sidecar 是手写的 TcpStream，
 * 1.1.0 起一直少写 head 与 body 之间那个空行 —— 客户端把 body 当响应头解析：
 * curl 报 `transfer closed with N bytes remaining`，Hoppscotch 报
 * `invalid character in response header key`。Node 那侧永远发现不了这个。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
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

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const exe = path.resolve(bin);
const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (d) => { stderr += d.toString(); });

const pending = new Map();
let outBuf = '';
child.stdout.on('data', (d) => {
  outBuf += d.toString();
  let i;
  while ((i = outBuf.indexOf('\n')) >= 0) {
    const line = outBuf.slice(0, i).trim();
    outBuf = outBuf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { continue; }
    if (msg && msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

let seq = 0;
function call(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(method + ' 超时')), 8000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
  });
}

/* 发一个请求，把收到的字节原样拿回来（不解码、不让库帮忙纠正） */
function raw(port, request) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    sock.setTimeout(6000, () => { sock.destroy(); reject(new Error('tcp 超时')); });
    sock.on('error', reject);
    sock.on('data', (d) => { buf = Buffer.concat([buf, d]); });
    sock.on('close', () => resolve(buf));
    sock.write(request);
  });
}

const routes = [
  { method: 'GET', path: '/ping', status: 200, headers: {}, body: '{"ok":true}', interfaceId: 'wire01', source: 'wire.http.mock' },
  { method: 'GET', path: '/off', status: 200, headers: {}, body: '{"ok":false}', interfaceId: 'wire02', source: 'wire.http.mock', disabled: true },
];

let started;
try {
  const r = await call('mock/start', { host: '127.0.0.1', port: 8787, routes });
  started = r && (r.result || r);
  if (r && r.error) throw new Error(JSON.stringify(r.error));
} catch (e) {
  console.log('✗ 起服务失败：' + e.message);
  console.log(stderr.slice(0, 400));
  child.kill();
  process.exit(1);
}

const port = started && started.port;
check('mock/start 拿到端口', !!port, started);

/* 1. 正常命中：head 与 body 之间必须有空行，Content-Length 必须是字节数 */
const ok = await raw(port, 'GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: */*\r\nConnection: close\r\n\r\n');
const okText = ok.toString('utf8');
const okHeadEnd = okText.indexOf('\r\n\r\n');
check('200 响应里有 head/body 分界（\\r\\n\\r\\n）', okHeadEnd > 0, okText.slice(0, 120));
const okHead = okText.slice(0, okHeadEnd);
const okBody = okText.slice(okHeadEnd + 4);
check('状态行是 200', /^HTTP\/1\.1 200 OK$/.test(okHead.split('\r\n')[0]), okHead.split('\r\n')[0]);
const cl = Number((/^content-length:\s*(\d+)$/im.exec(okHead) || [])[1]);
check('Content-Length 等于 body 的字节数', cl === Buffer.byteLength(okBody), { declared: cl, actual: Buffer.byteLength(okBody) });
check('body 就是文件里写的那份', okBody === '{"ok":true}', okBody);

/* 2. 被 # @disabled 关掉的那条：404 + reason，而不是「没有这条路由」 */
const off = (await raw(port, 'GET /off HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')).toString('utf8');
const offHeadEnd = off.indexOf('\r\n\r\n');
check('404 响应也有空行分界', offHeadEnd > 0, off.slice(0, 120));
const offBody = offHeadEnd > 0 ? off.slice(offHeadEnd + 4) : '';
check('状态行是 404', /^HTTP\/1\.1 404 /.test(off), off.split('\r\n')[0]);
check('说清是 disabled（不是路径写错）', /"reason":"disabled"/.test(offBody), offBody.slice(0, 160));

/* 3. 预检也一样（浏览器只认这一条）。
   1.2.5 起 CORS 不再是「一律 * + Allow-Private-Network」：
   来源在 localhost / .local / 回环 / 私网 / 链路本地 才回显它，公网页面一个头都不给。
   这条是复审第 6 条之外的加严项，退回去就等于把任何网页都能读本机 mock 的口子重新开了。 */
const pre = (await raw(port, 'OPTIONS /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost\r\nAccess-Control-Request-Method: GET\r\nConnection: close\r\n\r\n')).toString('utf8');
check('OPTIONS 回 204 且有空行', /^HTTP\/1\.1 204 /.test(pre) && pre.indexOf('\r\n\r\n') > 0, pre.slice(0, 160));
check('内网来源回显自己（不是 *）', /^access-control-allow-origin:\s*http:\/\/localhost$/im.test(pre), pre.slice(0, 200));
check('内网来源带 Vary: Origin', /^vary:\s*origin$/im.test(pre), pre.slice(0, 240));
check('内网来源才给 PNA', /^access-control-allow-private-network:\s*true$/im.test(pre), pre.slice(0, 240));

const pub = (await raw(port, 'OPTIONS /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example.com\r\nAccess-Control-Request-Method: GET\r\nConnection: close\r\n\r\n')).toString('utf8');
check('公网来源的预检仍回 204（不给浏览器看 CORS 错误）', /^HTTP\/1\.1 204 /.test(pub), pub.slice(0, 120));
check('公网来源拿不到 Allow-Origin', !/access-control-allow-origin/i.test(pub), pub.slice(0, 240));
check('公网来源拿不到 PNA', !/access-control-allow-private-network/i.test(pub), pub.slice(0, 240));

const bare = (await raw(port, 'OPTIONS /ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')).toString('utf8');
check('没有 Origin（curl/Postman）才给 *', /^access-control-allow-origin:\s*\*$/im.test(bare), bare.slice(0, 200));

await call('mock/stop', {});
child.kill();

console.log('\n' + pass + ' 项通过' + (fail ? '，' + fail + ' 项失败' : ''));
if (fail && stderr) console.log(stderr.slice(0, 400));
process.exit(fail ? 1 : 0);
