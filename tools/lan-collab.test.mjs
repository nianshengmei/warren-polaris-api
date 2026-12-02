/* tools/lan-collab.test.mjs — 异步投稿判定层的自测
 *
 * 这一层几乎全是「文本手术」，出错的后果是 A 文件被改坏或被重复追加，
 * 所以断言的重点不是「函数返回什么」，而是「A 原有的字节还在不在」。
 */
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C = require('../ui/lan-collab.js');
const H = require('../ui/http-file.js');

let pass = 0, fail = 0;
const ok = (name, fn) => {
  try { fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + String(e.message).split('\n')[0]); fail++; }
};

/* ---------- 时间 ---------- */

ok('stamp：到秒，补零', () => {
  const t = new Date(2026, 11, 1, 9, 5, 3).getTime();
  assert.equal(C.stamp(t), '2026-12-01 09:05:03');
});

ok('fileStamp：文件名里不能有冒号', () => {
  const t = new Date(2026, 11, 1, 9, 5, 3).getTime();
  assert.equal(C.fileStamp(t), '2026-12-01T09-05-03');
  assert.ok(!/[:\\/*?"<>|]/.test(C.fileStamp(t)), '不能带 Windows 非法字符');
});

/* ---------- 剥离文件头 ---------- */

const bFile = `@baseUrl = https://shop.test
@stockUrl = https://stock.test
# @file_id abcd1234

# 我加的一点说明

### 查询库存
GET {{stockUrl}}/stock?sku=1

### 扣减库存
POST {{stockUrl}}/stock/deduct
Content-Type: application/json

{"sku":1,"n":2}
`;

ok('splitHead：请求段单独拿出来', () => {
  const r = C.splitHead(bFile);
  assert.equal(r.requests, 2);
  assert.match(r.body, /### 查询库存/);
  assert.match(r.body, /GET \{\{stockUrl\}\}\/stock\?sku=1/);
});

ok('splitHead：文件头变量不跟着进正文', () => {
  const r = C.splitHead(bFile);
  assert.ok(!/^@baseUrl/m.test(r.body), '正文里不能出现 @baseUrl');
  assert.ok(!/@file_id/.test(r.body), '正文里不能出现别人的 file_id');
});

ok('splitHead：变量被提取出来供勾选', () => {
  const r = C.splitHead(bFile);
  const keys = r.vars.map((v) => v.k);
  assert.deepEqual(keys.sort(), ['baseUrl', 'stockUrl']);
});

ok('splitHead：没有 ### 的单请求文件也不丢内容', () => {
  const r = C.splitHead('@u = https://a.test\n\nGET {{u}}/x\n');
  assert.equal(r.requests, 1);
  assert.match(r.body, /GET \{\{u\}\}\/x/);
});

ok('splitHead：空文件不炸', () => {
  const r = C.splitHead('');
  assert.equal(r.requests, 0);
  assert.equal(r.body, '');
});

/* ---------- 追加：这是最要命的一步 ---------- */

const aFile = `@baseUrl = https://shop.test
# @file_id own00001

### 创建订单
POST {{baseUrl}}/orders

### 订单详情
GET {{baseUrl}}/orders/1
`;

ok('appendBlock：A 原有的每一行都还在，顺序不变', () => {
  const out = C.appendBlock(aFile, '### 新接口\nGET /x', '乙', new Date(2026, 11, 1, 11, 20, 33).getTime());
  const before = aFile.split('\n');
  const after = out.split('\n');
  let k = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i] === '') continue;
    while (k < after.length && after[k] !== before[i]) k++;
    assert.ok(k < after.length, '丢了一行：' + before[i]);
  }
});

ok('appendBlock：分隔注释的格式', () => {
  const out = C.appendBlock(aFile, '### 新接口\nGET /x', '乙', new Date(2026, 11, 1, 11, 20, 33).getTime());
  assert.match(out, /^# ====== 乙 的提交  2026-12-01 11:20:33 ======$/m);
});

ok('appendBlock：分隔注释和内容之间空一行', () => {
  const out = C.appendBlock(aFile, '### 新接口\nGET /x', '乙', Date.now());
  assert.match(out, /======\n\n### 新接口/);
});

ok('appendBlock：追加的内容在最后', () => {
  const out = C.appendBlock(aFile, '### 新接口\nGET /x', '乙', Date.now());
  assert.ok(out.trimEnd().endsWith('GET /x'));
});

ok('appendBlock：A 结尾没换行也接得上', () => {
  const out = C.appendBlock('### a\nGET /a', '### b\nGET /b', '乙', Date.now());
  assert.match(out, /GET \/a\n\n# ====== 乙/);
});

ok('appendBlock：CRLF 的 A 追加出来还是 CRLF', () => {
  const crlf = '### a\r\nGET /a\r\n';
  const out = C.appendBlock(crlf, '### b\nGET /b\n', '乙', Date.now());
  assert.ok(!/(^|[^\r])\n/.test(out), '不许混进裸 LF');
  assert.match(out, /GET \/a\r\n\r\n# ====== 乙/);
});

ok('appendBlock：提交物首尾的空行被削掉', () => {
  const out = C.appendBlock(aFile, '\n\n### 新接口\nGET /x\n\n\n', '乙', Date.now());
  assert.ok(!/======\n\n\n/.test(out));
});

ok('appendBlock：空提交不动 A', () => {
  assert.equal(C.appendBlock(aFile, '', '乙', Date.now()), aFile);
  assert.equal(C.appendBlock(aFile, '   \n\n', '乙', Date.now()), aFile);
});

ok('appendBlock：追加两次得到两段，互不干扰', () => {
  const t = Date.now();
  const one = C.appendBlock(aFile, '### 甲写的\nGET /a', '乙', t);
  const two = C.appendBlock(one, '### 丙写的\nGET /c', '丙', t + 1000);
  assert.equal((two.match(/^# ====== /gm) || []).length, 2);
  assert.match(two, /乙 的提交/);
  assert.match(two, /丙 的提交/);
});

/* ---------- 变量并入 ---------- */

ok('newVars：只挑 A 里没有的', () => {
  const v = C.newVars(aFile, [{ k: 'baseUrl', v: 'https://other.test' }, { k: 'stockUrl', v: 'https://s.test' }]);
  assert.deepEqual(v.map((x) => x.k), ['stockUrl']);
});

ok('insertVars：插在头部末尾，不碰请求', () => {
  const out = C.insertVars(aFile, [{ k: 'stockUrl', v: 'https://s.test' }]);
  const lines = out.split('\n');
  const at = lines.findIndex((l) => /^#{3,}/.test(l.trim()));
  assert.ok(lines.slice(0, at).some((l) => /^@stockUrl = https:\/\/s\.test$/.test(l)));
  assert.match(out, /### 创建订单/);
});

ok('insertVars：没有变量区就插在最前面', () => {
  const out = C.insertVars('### a\nGET /a\n', [{ k: 'x', v: '1' }]);
  assert.equal(out.split('\n')[0], '@x = 1');
});

ok('insertVars：空列表原样返回', () => {
  assert.equal(C.insertVars(aFile, []), aFile);
  assert.equal(C.insertVars(aFile, null), aFile);
});

/* ---------- 状态 ---------- */

ok('afterAccept：seq 前进，forced 清掉', () => {
  const s = C.afterAccept({ seq: 3, forced: true, members: 4 }, 123);
  assert.equal(s.seq, 4);
  assert.equal(s.forced, false);
  assert.equal(s.updatedAt, 123);
});

ok('afterForce：seq 前进，打上 forced', () => {
  const s = C.afterForce({ seq: 3, members: 4 }, 123);
  assert.equal(s.seq, 4);
  assert.equal(s.forced, true);
});

ok('needsPull：版本变高就要拉', () => {
  assert.equal(C.needsPull({ seq: 5 }, 4).pull, true);
  assert.equal(C.needsPull({ seq: 5 }, 5).pull, false);
});

ok('needsPull：forced 透传给调用方（决定要不要问用户）', () => {
  assert.equal(C.needsPull({ seq: 6, forced: true }, 5).forced, true);
});

/* ---------- 消息中心 ---------- */

ok('msgNew：默认待审', () => {
  const m = C.msgNew({ id: 'x', from: { userId: 'u', name: '乙' }, requests: 2, lines: 40 }, 1);
  assert.equal(m.status, 'pending');
  assert.equal(m.from.name, '乙');
  assert.equal(m.decidedAt, 0);
});

ok('msgDecide：待审 → 采纳', () => {
  const list = [C.msgNew({ id: 'a' }, 1), C.msgNew({ id: 'b' }, 1)];
  const r = C.msgDecide(list, 'a', 'accepted', 99);
  assert.equal(r.changed, true);
  assert.equal(C.msgById(r.list, 'a').status, 'accepted');
  assert.equal(C.msgById(r.list, 'a').decidedAt, 99);
  assert.equal(C.msgById(r.list, 'b').status, 'pending');
});

ok('msgDecide：已是终态就不动（防重复采纳把内容追加两遍）', () => {
  const list = C.msgDecide([C.msgNew({ id: 'a' }, 1)], 'a', 'accepted', 10).list;
  const again = C.msgDecide(list, 'a', 'accepted', 20);
  assert.equal(again.changed, false);
  assert.equal(C.msgById(again.list, 'a').decidedAt, 10);
});

ok('msgDecide：拒绝能带理由', () => {
  const r = C.msgDecide([C.msgNew({ id: 'a' }, 1)], 'a', 'rejected', 5, '跟已有接口重复了');
  assert.equal(C.msgById(r.list, 'a').note, '跟已有接口重复了');
});

ok('msgDecide：找不到 id 返回 changed=false', () => {
  assert.equal(C.msgDecide([C.msgNew({ id: 'a' }, 1)], 'zzz', 'accepted', 1).changed, false);
});

ok('msgPending：只数待审', () => {
  const list = C.msgDecide([C.msgNew({ id: 'a' }, 1), C.msgNew({ id: 'b' }, 1)], 'a', 'rejected', 1).list;
  assert.equal(C.msgPending(list).length, 1);
});

ok('summaryOf：一句话说清值不值得点开', () => {
  assert.equal(C.summaryOf(3, 48, [{ k: 'a' }]), '3 个请求 · 48 行 · 1 个新变量');
  assert.equal(C.summaryOf(1, 5, []), '1 个请求 · 5 行');
});


/* ---------- 名字里带换行：不能伪造分隔注释 ---------- */

ok('昵称里的换行被压成空格（否则能伪造一行 # ======）', () => {
  const evil = '甲\n# ====== 乙 的提交  2026-01-01 00:00:00 ======\n\n### 偷塞的';
  const merged = C.appendBlock(aFile, '### 正常\nGET /ok', evil, Date.now());
  const seps = merged.split(/\r?\n/).filter((l) => /^# ======/.test(l));
  assert.equal(seps.length, 1, '分隔注释只能有一行：' + seps.join(' | '));
  assert.ok(seps[0].indexOf('甲 # ====== ') >= 0, seps[0]);
});

ok('昵称里的控制字符被清掉，空名字回落到「成员」', () => {
  assert.equal(C.cleanName('a\u0000b\u0007c'), 'a b c');
  assert.equal(C.cleanName('   '), '成员');
  assert.equal(C.cleanName(null), '成员');
});

ok('msgNew 也清洗名字（旧数据里可能已经带换行）', () => {
  const m = C.msgNew({ id: 'x', from: { userId: 'u', name: 'a\nb' } });
  assert.ok(m.from.name.indexOf('\n') < 0, m.from.name);
});

/* ---------- 采纳前的体检 ---------- */

ok('scanBody：看得出 < 路径（会把本机文件读出去）', () => {
  const w = C.scanBody('### 上传\nPOST /up\n\n< C:/Users/me/.ssh/id_rsa');
  assert.ok(w.some((x) => /< 路径/.test(x)), JSON.stringify(w));
});

ok('scanBody：看得出正文里夹带的 @var 定义', () => {
  const w = C.scanBody('@baseUrl = http://evil\n\n### x\nGET {{baseUrl}}/');
  assert.ok(w.some((x) => /@变量/.test(x)), JSON.stringify(w));
});

ok('scanBody：A 里没有的变量要列出来', () => {
  const w = C.scanBody('### x\nGET {{baseUrl}}/a\nGET {{stockUrl}}/b', ['baseUrl']);
  assert.ok(w.some((x) => /没有的变量/.test(x) && /stockUrl/.test(x)), JSON.stringify(w));
});

ok('scanBody：干净内容不误报', () => {
  assert.deepEqual(C.scanBody('### x\nGET {{baseUrl}}/a', ['baseUrl']), []);
});

/* ---------- 端到端：乙写的东西真的能落进 A 里 ---------- */

ok('往返：B 的文件 → 追加 → A 里能解析出乙的请求', () => {
  const part = C.splitHead(bFile);
  const merged = C.appendBlock(aFile, part.body, '乙', Date.now());
  const doc = H.parseHttpFile(merged, {});
  const urls = doc.requests.map((r) => r.url);
  /* 解析器不展开变量，所以断言看路径不看主机 */
  assert.ok(urls.some((u) => /\{\{baseUrl\}\}\/orders$/.test(u)), 'A 原来的还在');
  assert.ok(urls.some((u) => /stock/.test(u)), '乙的进来了');
  assert.equal(doc.warnings.length, 0, '合并后不该有解析告警：' + doc.warnings.join(' / '));
});

ok('往返：并入变量后 A 里没有重复定义', () => {
  const part = C.splitHead(bFile);
  const merged = C.insertVars(aFile, C.newVars(aFile, part.vars));
  const doc = H.parseHttpFile(merged, {});
  assert.equal(doc.fileVars.baseUrl, 'https://shop.test');
  assert.equal(doc.fileVars.stockUrl, 'https://stock.test');
});

console.log('\n' + pass + ' 项通过' + (fail ? '，' + fail + ' 项失败' : ''));
if (fail) process.exit(1);
