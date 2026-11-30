/* share 服务的 HTTP 线格式 + 门禁（真二进制，不是 dev 里的 Node 模拟）。
 *
 * 跑：WP_BIN=<解包后的 exe> node tools/share-wire.test.mjs
 *     或不设 WP_BIN，自动找 backend/target/release/…（本地没 cargo 就跳过）。
 *
 * 为什么必须有这一条：UI 的端到端跑在 dev/share-svc.mjs（Node 的 http 模块）上，
 * 它拼出来的响应天生合法、CORS 天生齐全、路径解析天生正确。真 sidecar 是手写的
 * TcpStream + 自己的 query 解析，1.1.0 起就漏过 head/body 之间的空行整整四个版本，
 * 而所有 e2e 都发现不了。所以这里用原始 socket 验字节，不信任何库。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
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
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
};

const exe = path.resolve(bin);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wpa-wire-'));
const SID = 'shr_wiretest';
const TOKEN = 'wire-token-0123456789abcdefghijklmnopqrstuv';

function seed() {
  const dir = path.join(root, SID);
  fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({
    name: '线格式测试', shares: [{ shareId: SID, collection: 'wire.http', seq: 3, needPass: true, readonly: false, members: 1 }],
  }));
  fs.writeFileSync(path.join(dir, 'share.json'), JSON.stringify({
    shareId: SID, collection: 'wire.http', token: TOKEN, ownerName: '测试', stopped: false,
  }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ seq: 3, lock: null, members: 1 }));
  fs.writeFileSync(path.join(dir, 'versions', '000003.meta.json'), JSON.stringify({ seq: 3, author: '测试', sig: 'x'.repeat(342) }));
  fs.writeFileSync(path.join(dir, 'versions', '000003.body.enc'), JSON.stringify({ iv: 'AAAA', ct: 'BBBB' }));
  fs.writeFileSync(path.join(dir, 'versions', 'index.json'), JSON.stringify([{ seq: 3, author: '测试' }]));
}
seed();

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

/* 原始字节收发：不解码、不让任何库帮忙纠正 */
function raw(port, request) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    sock.setTimeout(6000, () => { sock.destroy(); reject(new Error('tcp 超时')); });
    sock.on('error', reject);
    sock.on('data', (d) => { buf = Buffer.concat([buf, d]); });
    sock.on('close', () => resolve(buf.toString('utf8')));
    sock.write(request);
  });
}

function parse(text) {
  const i = text.indexOf('\r\n\r\n');
  if (i < 0) return { head: text, body: '', status: 0 };
  const head = text.slice(0, i);
  const body = text.slice(i + 4);
  const status = Number((/^HTTP\/1\.1 (\d{3})/.exec(head) || [])[1] || 0);
  return { head, body, status };
}

let started;
try {
  const r = await call('share/start', { host: '127.0.0.1', port: 0, root });
  if (r && r.error) throw new Error(JSON.stringify(r.error));
  started = r && (r.result || r);
} catch (e) {
  console.log('✗ 起分享服务失败：' + e.message);
  console.log(stderr.slice(0, 600));
  child.kill();
  process.exit(1);
}

const port = started && started.port;
check('share/start 拿到端口', !!port, started);

/* ---------- 1. ping：公开端点，head/body 必须有空行 ---------- */
console.log('\n[ping]');
const pingText = await raw(port, 'GET /_wpa/ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
check('响应里有 head/body 分界（\\r\\n\\r\\n）', pingText.indexOf('\r\n\r\n') > 0, pingText.slice(0, 100));
const ping = parse(pingText);
check('状态行 200', ping.status === 200, ping.status);
const cl = Number((/^content-length:\s*(\d+)$/im.exec(ping.head) || [])[1]);
check('Content-Length 等于 body 字节数', cl === Buffer.byteLength(ping.body), { declared: cl, actual: Buffer.byteLength(ping.body) });
let pj = null;
try { pj = JSON.parse(ping.body); } catch (e) { }
check('body 是合法 JSON', !!pj, ping.body.slice(0, 80));
check('ping 报的是 wpa-share', pj && pj.app === 'wpa-share', pj && pj.app);
check('ping 列出了这条分享', pj && (pj.shares || []).some((x) => x.shareId === SID));

/* ---------- 2. token 门禁 ---------- */
console.log('\n[门禁]');
const noTok = parse(await raw(port, `GET /_wpa/state?shareId=${SID} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
check('不带 token → 401', noTok.status === 401, noTok.status);
check('401 的 body 是 JSON 错误码', /E_NO_TOKEN/.test(noTok.body), noTok.body.slice(0, 80));

const badTok = parse(await raw(port, `GET /_wpa/state?shareId=${SID} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: nope\r\nConnection: close\r\n\r\n`));
check('错 token → 401', badTok.status === 401, badTok.status);

const okTok = parse(await raw(port, `GET /_wpa/state?shareId=${SID} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\nConnection: close\r\n\r\n`));
check('对 token → 200', okTok.status === 200, okTok.status);
check('拿到了 state.json 的内容', /"seq"\s*:\s*3/.test(okTok.body), okTok.body.slice(0, 80));

/* 未知分享：404，不是 500 */
const unknown = parse(await raw(port, 'GET /_wpa/state?shareId=shr_nothere HTTP/1.1\r\nHost: x\r\nX-WPA-Token: x\r\nConnection: close\r\n\r\n'));
check('不存在的分享 → 404', unknown.status === 404, unknown.status);

/* 路径穿越必须被挡在 400，绝不能落到文件系统 */
const evil = parse(await raw(port, 'GET /_wpa/state?shareId=..%2F..%2Fetc HTTP/1.1\r\nHost: x\r\nX-WPA-Token: x\r\nConnection: close\r\n\r\n'));
check('shareId 里塞 ../ → 400', evil.status === 400, evil.status);

/* ---------- 3. 快照 ---------- */
console.log('\n[快照]');
const snap = parse(await raw(port, `GET /_wpa/snapshot?shareId=${SID}&seq=3 HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\nConnection: close\r\n\r\n`));
check('拿到 v3 快照', snap.status === 200, snap.status);
const sj = (() => { try { return JSON.parse(snap.body); } catch (e) { return null; } })();
check('快照带 meta 与密文 body', !!(sj && sj.meta && sj.body && sj.body.ct), sj && Object.keys(sj));
check('快照里没有明文 collection', snap.body.indexOf('###') < 0);

const missing = parse(await raw(port, `GET /_wpa/snapshot?shareId=${SID}&seq=99 HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\nConnection: close\r\n\r\n`));
check('不存在的版本 → 404', missing.status === 404, missing.status);

const badSeq = parse(await raw(port, `GET /_wpa/snapshot?shareId=${SID}&seq=abc HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\nConnection: close\r\n\r\n`));
check('seq 不是数字 → 400', badSeq.status === 400, badSeq.status);

/* ---------- 4. 写请求落 inbox ---------- */
console.log('\n[写请求]');
const bodyText = JSON.stringify({ baseSeq: 3, body: { iv: 'x', ct: 'y' } });
const post = parse(await raw(port,
  `POST /_wpa/commit?shareId=${SID} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\n` +
  `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(bodyText)}\r\nConnection: close\r\n\r\n${bodyText}`));
check('POST /commit → 202', post.status === 202, post.status);
const pj2 = (() => { try { return JSON.parse(post.body); } catch (e) { return null; } })();
check('202 里带 commitId', !!(pj2 && pj2.commitId && pj2.accepted), pj2);

/* GET /commit（查结果）不能被 POST 分支的 405 吃掉 —— 这是实现里踩过的顺序坑 */
const getCommit = parse(await raw(port, `GET /_wpa/commit?shareId=${SID}&id=${pj2 && pj2.commitId} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\nConnection: close\r\n\r\n`));
check('GET /commit 查结果 → 200 pending', getCommit.status === 200 && /pending/.test(getCommit.body), { s: getCommit.status, b: getCommit.body.slice(0, 60) });

/* 落盘的文件确实在，且 body 原样带了过来 */
const inboxFiles = fs.readdirSync(path.join(root, SID, 'inbox'));
check('inbox 里真的多了一个文件', inboxFiles.length === 1, inboxFiles);
const item = JSON.parse(fs.readFileSync(path.join(root, SID, 'inbox', inboxFiles[0]), 'utf8'));
check('inbox 记录了 kind=commit', item.kind === 'commit', item.kind);
check('inbox 原样带上了 body', item.body === bodyText);
check('inbox 记了来源 IP', item.peerIp === '127.0.0.1', item.peerIp);

/* share/inbox 能把它读出来 */
const listed = await call('share/inbox', {});
const items = (listed && (listed.result || listed).items) || [];
check('share/inbox 能列出待处理请求', items.length === 1 && items[0].id === item.id, items.length);

/* share/resolve 写结果并清 inbox */
const res = await call('share/resolve', { id: item.id, shareId: SID, result: { status: 200, seq: 4 } });
check('share/resolve 返回 ok', !!(res && (res.result || res).ok), res);
check('resolve 之后 inbox 空了', fs.readdirSync(path.join(root, SID, 'inbox')).length === 0);
const after = parse(await raw(port, `GET /_wpa/commit?shareId=${SID}&id=${item.id} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\nConnection: close\r\n\r\n`));
check('查结果拿到 200 而不是 pending', after.status === 200 && /"status"\s*:\s*200/.test(after.body), after.body.slice(0, 80));

/* GET 一个只接受 POST 的端点：405 */
const wrongMethod = parse(await raw(port, `GET /_wpa/lock?shareId=${SID} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\nConnection: close\r\n\r\n`));
check('GET /lock → 405', wrongMethod.status === 405, wrongMethod.status);

/* ---------- 5. 一个监听两条路由：端口在听 ≠ mock 能用 ---------- */
console.log('\n[共用监听]');

/* 5.1 分享开着、mock 没开：非 /_wpa 路径必须是明确的 mock:off。
       这是这次合并监听最容易做错的地方——端口开着就把请求当 mock 处理，
       用户会看到「路径写错了」的 404，而不是「mock 没启动」。 */
const mockOff = parse(await raw(port, 'GET /api/user HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
check('mock 没启动 → 404 且 reason=mock off',
  mockOff.status === 404 && /"mock"\s*:\s*"off"/.test(mockOff.body),
  { s: mockOff.status, b: mockOff.body.slice(0, 100) });
check('mock 关着时分享端点照旧可用',
  parse(await raw(port, 'GET /_wpa/ping HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')).status === 200);

/* 5.2 起 mock：必须复用同一个端口，而不是再 bind 一个 */
const mStart = await call('mock/start', {
  host: '127.0.0.1', port,
  routes: [{ method: 'GET', path: '/api/user', status: 200, body: '{"ok":true}', interfaceId: 'wire' }],
});
const mres = (mStart && (mStart.result || mStart)) || {};
check('mock/start 成功', !!mres.running, mres);
check('mock 复用了分享的端口', mres.port === port, { mock: mres.port, share: port });
check('mock/start 明确报 reused', mres.reused === true, mres.reused);
check('mock/start 明确报 shared', mres.shared === true, mres.shared);

const hit = parse(await raw(port, 'GET /api/user HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
check('同端口上 mock 路由命中 200', hit.status === 200, hit.status);
check('mock body 原样返回', /"ok":true/.test(hit.body), hit.body.slice(0, 60));

/* 5.3 mock/status 要能看出「端口是共用的」 */
const mStatus = await call('mock/status', { since: 0 });
const mst = (mStatus && (mStatus.result || mStatus)) || {};
check('mock/status 报 shared=true', mst.shared === true, mst.shared);
check('mock/status 报 listenHost', typeof mst.listenHost === 'string', mst.listenHost);

/* 5.4 关 mock、分享还在：端口继续监听，但 mock 路径立刻回到 mock:off */
await call('mock/stop', {});
const afterStop = parse(await raw(port, 'GET /api/user HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
check('停 mock 后端口没关（分享还在用）', afterStop.status === 404, afterStop.status);
check('停 mock 后回的是 mock off，不是「路径没匹配」', /"mock"\s*:\s*"off"/.test(afterStop.body), afterStop.body.slice(0, 100));
check('停 mock 后分享端点仍然 200',
  parse(await raw(port, 'GET /_wpa/ping HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')).status === 200);

/* ---------- 6. 停止 ---------- */
console.log('\n[停止]');
const sres = await call('share/stop', {});
check('share/stop 返回 ok', !!(sres && (sres.result || sres).ok), sres);
let refused = false;
try { await raw(port, 'GET /_wpa/ping HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); }
catch (e) { refused = true; }
check('停止后端口不再接受连接', refused);

child.kill();
try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { }

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
