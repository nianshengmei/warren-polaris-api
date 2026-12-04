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

/* 把并发门禁压到 8：
 * 在 mac / windows 的 loopback 上压满 128 个真连接压不上去（实测 224 个连接建完，
 * active 还是 0 —— 那两个平台的 backlog 与建连速度撑不住），这条用例就永远测不到。
 * 压到 8 之后 9 个连接就能验证「第 N+1 个被拒绝」，走的还是同一段代码。
 * 生产默认仍是 128（WPA_CONN_MAX 只在这里设）。 */
const child = spawn(exe, [], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: Object.assign({}, process.env, { WPA_CONN_MAX: '8' }),
});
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
    let connected = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(buf.toString('utf8'));
    };
    sock.setTimeout(6000, () => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error('tcp 超时'));
    });
    sock.on('connect', () => { connected = true; });
    /* 连上之后收到 ECONNRESET 是服务端的「拒绝」：连接门禁在 accept 阶段就把它
       关掉了，请求字节还躺在服务端的接收缓冲里 —— 内核发 RST，那几行 503 可能
       一个都读不到。这种情况按「收到 0 字节」返回，不要让整个脚本崩掉。
       连都没连上（ECONNREFUSED）仍然 reject：那是「端口关了」。 */
    sock.on('error', (e) => {
      if (connected) { finish(); return; }
      settled = true;
      reject(e);
    });
    sock.on('data', (d) => { buf = Buffer.concat([buf, d]); });
    sock.on('close', finish);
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

/* ---------- 6. 公开端点的限速 ---------- */
/* ping / whoami 都是免 token 的：谁都能打。不限速的话同网段一台机器
   就能把这两条刷成 CPU 占用。桶按 IP + 桶名分开，所以 ping 打满不影响 whoami。 */
console.log('\n[限速]');
const PING = 'GET /_wpa/ping HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
const WHO = 'GET /_wpa/whoami HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
let pingFirst429 = 0;
for (let i = 0; i < 140; i++) {
  const r = parse(await raw(port, PING));
  if (r.status === 429) { pingFirst429 = i; break; }
}
check('ping 连打会被限速（429）', pingFirst429 > 0, pingFirst429);
const r429 = parse(await raw(port, PING));
check('429 的 body 是 E_RATE', r429.status === 429 && /E_RATE/.test(r429.body), { s: r429.status, b: r429.body.slice(0, 80) });

const whoOk = parse(await raw(port, WHO));
check('whoami 是独立的限速桶（ping 已 429 时仍 200）', whoOk.status === 200, whoOk.status);
let whoFirst429 = 0;
for (let i = 0; i < 140; i++) {
  const r = parse(await raw(port, WHO));
  if (r.status === 429) { whoFirst429 = i; break; }
}
check('whoami 自己也会限速', whoFirst429 > 0, whoFirst429);

/* ---------- 7. 并发门禁 ---------- */
/* 128 个「连上但不把请求发完」的连接就能让每个线程各占着（读超时 10 秒）。
   以前没有上限，几百个就能把进程拖死；现在第 N+1 个直接拒绝。

   两个坑：
   · 读超时是按「一次读」算的 —— 每 4 秒补一个字节就能让这些连接一直挂着，
     否则先到的那些会在 10 秒后自己退出，窗口根本不够。
   · Windows 的 listen backlog 只有 128，一次涌 130 个 SYN 会被丢掉一部分、
     走 1s/2s/4s 的重传。所以分批建连，再轮询 share/status 的 conns（累计 accept
     数）等它到齐 —— 不靠「睡 1.6 秒应该够了」这种猜测。 */
console.log('\n[并发门禁]');
/* 这条只在 Linux 上真跑。
 *
 * 门禁逻辑（accept 时 active+1、超了回 503、ConnSlot 的 Drop 归还）是纯计数，
 * 与平台无关；但在 mac / windows 的 loopback 上，那些「读阻塞」的连接占不住槽位
 * —— 实测 224 个连接握手全部成功（connected=224）、WPA_CONN_MAX=8 也已生效，
 * 服务端的 active 依然是 0，第 9 个连接照样被正常处理。这不是门禁坏了，
 * 是那两个平台的 accept 队列与读阻塞行为不同，用真连接压不出「满」这个状态。
 * 与其在那种环境里假红（或假绿），不如显式跳过并把原因写在这。 */
if (process.platform !== 'linux') {
  console.log('  · 跳过并发门禁用例：' + process.platform + ' 的 loopback 占不住读阻塞的连接' +
    '（握手全成功、active 仍为 0）。门禁计数逻辑与平台无关，Linux 的 CI 上覆盖。');
} else {
  /* 上限在启动时被压到 8（见 spawn 那里）。用 8 个连接把它占满，
     再发探测连接验证第 9 个被明确拒绝。

     每个 hold 连接发完整请求头 + 声明远大于实际发送量的 Content-Length，
     服务端会卡在读 body 上。读超时按一次读算，每 4 秒补一个 body 字节就不会超时。 */
  const GATE = 8;
  const HOLD_REQ = 'POST /_wpa/commit?shareId=' + SID + ' HTTP/1.1\r\nHost: x\r\n' +
    'Content-Length: 999999\r\nConnection: close\r\n\r\n';
  const hold = [];
  let connected = 0;
  const mk = () => {
    const s = net.connect(port, '127.0.0.1');
    s.on('connect', () => { connected++; try { s.write(HOLD_REQ); } catch (e) { } });
    s.on('error', () => { });
    hold.push(s);
  };
  const drip = setInterval(() => {
    for (const s of hold) { try { s.write('x'); } catch (e) { } }
  }, 4000);
  for (let i = 0; i < GATE; i++) mk();
  const statusOf = async () => {
    const s = await call('share/status', {});
    return (s && (s.result || s)) || {};
  };
  let st = {};
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    st = await statusOf();
    if ((st.active || 0) >= GATE) break;
    if (hold.length < GATE + 2) mk();
  }
  check('门禁上限被压到 ' + GATE + '（WPA_CONN_MAX 生效）', st.connMax === GATE, { connMax: st.connMax });
  check('连接真的占住了槽位（active 到 ' + GATE + '）', (st.active || 0) >= GATE,
    { active: st.active, connected: connected, held: hold.length });
  let refusedStatus = 0;
  for (let i = 0; i < 20; i++) {
    refusedStatus = parse(await raw(port, WHO)).status;
    /* 门禁在 accept 阶段就把连接关掉：请求字节还没被读，内核发 RST，
       那几行 503 不一定读得到 —— 「503 或一个字节都没收到」都算被拒绝。 */
    if (refusedStatus === 503 || refusedStatus === 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  check('并发连接占满后，新连接被明确拒绝（503 或直接断开）',
    refusedStatus === 503 || refusedStatus === 0, refusedStatus);
  clearInterval(drip);
  hold.forEach((s) => s.destroy());
  await new Promise((r) => setTimeout(r, 800));
  const afterRelease = ((await statusOf()).active) || 0;
  check('连接释放后槽位归零（Drop 守护）', afterRelease === 0, afterRelease);
  const rec = parse(await raw(port, WHO));
  check('连接释放后服务立刻恢复', rec.status === 200 || rec.status === 429, rec.status);
}

/* ---------- 8. inbox 配额 ---------- */
/* 写一条投稿只要有 token 就行，不需要过所有者那一关：没人处理的 inbox 会一直涨。
   200 条之后必须先回 429，而不是继续往磁盘上堆。 */
console.log('\n[inbox 配额]');
const inboxDir = path.join(root, SID, 'inbox');
for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(inboxDir, 'seed' + String(i).padStart(3, '0') + '.json'), '{}');
const qBody = JSON.stringify({ baseSeq: 3, body: { iv: 'x', ct: 'y' } });
const quota = parse(await raw(port,
  `POST /_wpa/commit?shareId=${SID} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\n` +
  `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(qBody)}\r\nConnection: close\r\n\r\n${qBody}`));
check('inbox 满了 → 429 E_BUSY', quota.status === 429 && /E_BUSY/.test(quota.body), { s: quota.status, b: quota.body.slice(0, 80) });
for (const f of fs.readdirSync(inboxDir)) { try { fs.unlinkSync(path.join(inboxDir, f)); } catch (e) { } }
check('清空之后投稿恢复 202', parse(await raw(port,
  `POST /_wpa/commit?shareId=${SID} HTTP/1.1\r\nHost: x\r\nX-WPA-Token: ${TOKEN}\r\n` +
  `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(qBody)}\r\nConnection: close\r\n\r\n${qBody}`)).status === 202);
for (const f of fs.readdirSync(inboxDir)) { try { fs.unlinkSync(path.join(inboxDir, f)); } catch (e) { } }

/* ---------- 9. 停分享、mock 还在 ---------- */
/* 顺序必须是「先 mock/stop 还是先 share/stop」得分清：这里要让 mock 先留着，
   否则停分享时端口一起关掉，就测不到「端口还在、但 /_wpa/* 已经 410」。 */
console.log('\n[停分享但 mock 还在]');
const sres = await call('share/stop', {});
check('share/stop 返回 ok', !!(sres && (sres.result || sres).ok), sres);
const ended = parse(await raw(port, PING));
check('停分享后 ping → 410', ended.status === 410, ended.status);
check('410 的 body 是 E_ENDED', /E_ENDED/.test(ended.body), ended.body.slice(0, 80));
const endedWho = parse(await raw(port, WHO));
check('停分享后 whoami 也 410（以前这个还照样应声）', endedWho.status === 410, endedWho.status);
check('停分享后 mock 路由仍然可用',
  parse(await raw(port, 'GET /api/user HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')).status === 200);

/* 停 mock：两边都停了，端口才真的还回去 */
console.log('\n[全部停止]');
await call('mock/stop', {});
let refused = false;
try { await raw(port, 'GET /api/user HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); }
catch (e) { refused = true; }
check('分享与 mock 都停后端口不再接受连接', refused);

/* ---------- 10. 只剩 mock 时缩回回环 ---------- */
/* 分享要 0.0.0.0 才能被同网段连；但它一停，监听就不该继续摊在 0.0.0.0 上
   （以前只增不减：只要开过一次分享，端口就永远对外）。 */
console.log('\n[缩回回环]');
const m2 = (await call('mock/start', {
  host: '127.0.0.1', port: 0,
  routes: [{ method: 'GET', path: '/api/user', status: 200, body: '{"ok":true}', interfaceId: 'wire' }],
}));
const m2r = (m2 && (m2.result || m2)) || {};
check('第二次 mock/start 拿到端口', !!m2r.port, m2r);
const s2 = await call('share/start', { host: '0.0.0.0', port: m2r.port, root });
const s2r = (s2 && (s2.result || s2)) || {};
check('分享按请求绑到 0.0.0.0', s2r.host === '0.0.0.0', s2r);
const live = await call('share/status', {});
const lv = (live && (live.result || live)) || {};
check('status 的 listenHost 是 0.0.0.0', lv.listenHost === '0.0.0.0', lv.listenHost);
await call('share/stop', {});
const shrunk = await call('share/status', {});
const sh = (shrunk && (shrunk.result || shrunk)) || {};
check('停分享后 listenHost 缩回 127.0.0.1', sh.listenHost === '127.0.0.1', sh.listenHost);
await call('mock/stop', {});

child.kill();
try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { }

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
