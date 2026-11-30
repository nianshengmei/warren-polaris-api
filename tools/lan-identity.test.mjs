/* lan-identity.js 自测。运行：node tools/lan-identity.test.mjs
 *
 * Node 22 自带 webcrypto（globalThis.crypto），可直接跑，不需要浏览器。
 * 但真实宿主是 Chromium，所以另有一份浏览器侧验收（verify-ui/check-lan-*.mjs），
 * 这里只管「密码学行为对不对」，不碰 DOM。
 */
'use strict';

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const I = require('../ui/lan-identity.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + extra)); }
}
async function rejects(name, fn, re) {
  try { await fn(); ok(name, false, '没有抛异常'); }
  catch (e) {
    ok(name, re ? re.test(String(e.message)) : true, String(e.message));
  }
}

(async function main() {
  const C = globalThis.crypto;
  if (!C || !C.subtle) {
    console.log('当前 Node 没有 webcrypto，跳过（需要 Node 20+）');
    return;
  }

  /* ---------- 建身份 ---------- */
  console.log('\n[建身份]');
  const t0 = Date.now();
  const me = await I.create({ name: '张伟', pass: 'p@ssw0rd-1', host: 'ZHANGWEI-PC' });
  const genMs = Date.now() - t0;

  ok('生成了合法身份', I.validate(me).ok, I.validate(me).problems.join('; '));
  ok('userId 是 uuid v4 形状', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(me.userId), me.userId);
  ok('指纹是 32 hex', /^[0-9a-f]{32}$/.test(me.fingerprint), me.fingerprint);
  ok('生成在 3 秒内（实测 ' + genMs + 'ms）', genMs < 3000, genMs);

  const text = I.serialize(me);
  ok('序列化里没有明文口令字段', !I.leaksPlainPass(text));
  ok('序列化里搜不到口令原文', text.indexOf('p@ssw0rd-1') < 0);

  /* 私钥真的被加密了：privEnc.ct 解 base64 后不能是可读 JSON */
  const ctRaw = Buffer.from(me.key.privEnc.ct, 'base64').toString('utf8');
  ok('privEnc 不是明文 JWK', ctRaw.indexOf('"d"') < 0 && ctRaw.indexOf('kty') < 0);

  /* ---------- 解锁 ---------- */
  console.log('\n[解锁]');
  const opened = await I.unlock(me, 'p@ssw0rd-1', C);
  ok('口令正确能解锁', !!opened.privateKey);
  ok('解出来的公钥与身份一致',
    JSON.stringify(opened.publicJwk) === JSON.stringify(me.key.publicJwk));
  await rejects('口令错误报 E_BAD_PASS', () => I.unlock(me, 'wrong-pass', C), /E_BAD_PASS/);
  await rejects('空口令报 E_BAD_PASS', () => I.unlock(me, '', C), /E_BAD_PASS/);

  /* 签名能力真的可用 */
  const sig = await C.subtle.sign('RSASSA-PKCS1-v1_5', opened.privateKey,
    new TextEncoder().encode('hello'));
  const pub = await C.subtle.importKey('jwk', me.key.publicJwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const good = await C.subtle.verify('RSASSA-PKCS1-v1_5', pub, sig,
    new TextEncoder().encode('hello'));
  const bad = await C.subtle.verify('RSASSA-PKCS1-v1_5', pub, sig,
    new TextEncoder().encode('hello!'));
  ok('签出来的名字能验过', good);
  ok('改一个字符验不过', !bad === true);

  /* ---------- 换口令 ---------- */
  console.log('\n[换口令]');
  const next = await I.changePass(me, 'p@ssw0rd-1', 'new-pass-2026', C);
  ok('userId 不变', next.userId === me.userId);
  ok('公钥不变', JSON.stringify(next.key.publicJwk) === JSON.stringify(me.key.publicJwk));
  ok('指纹不变', next.fingerprint === me.fingerprint);
  ok('salt 变了', next.pass.salt !== me.pass.salt);
  ok('verifier 变了', next.pass.verifier !== me.pass.verifier);
  ok('privEnc 变了（换了 IV 和密钥）', next.key.privEnc.ct !== me.key.privEnc.ct);
  await rejects('旧口令解不开了', () => I.unlock(next, 'p@ssw0rd-1', C), /E_BAD_PASS/);
  const re = await I.unlock(next, 'new-pass-2026', C);
  ok('新口令能解开', !!re.privateKey);
  await rejects('换口令时旧口令错要拒绝', () => I.changePass(me, 'bad', 'x-123456', C), /E_BAD_PASS/);
  await rejects('新口令太短要拒绝', () => I.changePass(me, 'p@ssw0rd-1', '123', C), /E_WEAK_PASS/);

  /* ---------- 指纹稳定性 ---------- */
  console.log('\n[指纹]');
  const jwk = me.key.publicJwk;
  const dirty = { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true, key_ops: ['verify'] };
  ok('多出来的 alg/ext/key_ops 不影响指纹',
    I.canonicalPublicJwk(dirty) === I.canonicalPublicJwk(jwk));
  ok('键顺序不影响指纹',
    I.canonicalPublicJwk({ n: jwk.n, e: jwk.e, kty: 'RSA' }) === I.canonicalPublicJwk(jwk));
  ok('指纹可复算',
    (await I.fingerprintOf(dirty, C)) === me.fingerprint);
  ok('shortFp 取后 4 位', I.shortFp(me.fingerprint) === me.fingerprint.slice(-4));

  /* ---------- 地址簿 ---------- */
  console.log('\n[地址簿]');
  let a = I.touchAddr(me, '192.168.1.23', 17878, 'WLAN', 1000);
  ok('首次记录 addrVer 变 1', a.changed && a.addrVer === 1, a.addrVer);
  let b = I.touchAddr(a.info, '192.168.1.23', 17878, 'WLAN', 2000);
  ok('同地址不重复计数', !b.changed && b.addrVer === 1, b.addrVer);
  let c = I.touchAddr(b.info, '192.168.1.23', 17901, 'WLAN', 3000);
  ok('只换端口也算变', c.changed && c.addrVer === 2, c.addrVer);
  let d = I.touchAddr(c.info, '10.8.0.4', 17901, 'Clash', 4000);
  ok('换网卡 IP 也算变', d.changed && d.addrVer === 3);
  ok('候选里同时留着两个 IP', d.info.lastAddr.candidates.length === 2,
    d.info.lastAddr.candidates.map(x => x.ip).join(','));
  let e = I.touchAddr(d.info, '172.20.10.2', 17901, '热点', 5000);
  e = I.touchAddr(e.info, '10.0.0.9', 17901, '有线', 6000);
  ok('候选最多 3 条', e.info.lastAddr.candidates.length === 3, e.info.lastAddr.candidates.length);
  ok('最新的排最前', e.info.lastAddr.candidates[0].ip === '10.0.0.9');

  const ov = I.overwriteAddr(e.info, '192.168.1.23', 17901, 7000);
  ok('对方观测到的地址能覆盖自报值', ov.info.lastAddr.ip === '192.168.1.23');
  ok('覆盖也算地址变更', ov.addrVer === e.addrVer + 1);

  /* ---------- 成员 ---------- */
  console.log('\n[成员]');
  let u = I.upsertPeer(me, { userId: 'u-li', name: '李娜', fingerprint: 'aaaa1111', ip: '192.168.1.31', port: 17878, addrVer: 1 }, 100);
  ok('新成员被加入', u.isNew && u.info.peers.length === 1);
  u = I.upsertPeer(u.info, { userId: 'u-li', name: '李娜', fingerprint: 'aaaa1111', ip: '192.168.1.99', port: 17878, addrVer: 3 }, 200);
  ok('高 addrVer 覆盖地址', u.peer.lastAddr.ip === '192.168.1.99');
  u = I.upsertPeer(u.info, { userId: 'u-li', name: '李娜', fingerprint: 'aaaa1111', ip: '192.168.1.31', port: 17878, addrVer: 2 }, 300);
  ok('低 addrVer 不覆盖（旧通知不能盖回新地址）', u.peer.lastAddr.ip === '192.168.1.99', u.peer.lastAddr.ip);
  ok('lastSeenAt 仍然更新', u.peer.lastSeenAt === 300);
  ok('findPeer 能查到', I.findPeer(u.info, 'u-li') !== null);
  ok('findPeer 查不存在的返回 null', I.findPeer(u.info, 'nobody') === null);

  const np = I.markNotifyPending(u.info, 'u-li', 3, 400);
  ok('通知失败被记下', np.peer.notifyPending.tries === 1);
  const np2 = I.markNotifyPending(np.info, 'u-li', 3, 500);
  ok('重试次数累加', np2.peer.notifyPending.tries === 2);

  /* ---------- 校验与解析 ---------- */
  console.log('\n[校验]');
  ok('自己的身份能过校验', I.validate(me).ok);
  ok('缺 fingerprint 会被拦', !I.validate(Object.assign({}, me, { fingerprint: '' })).ok);
  ok('schema 不对会被拦', !I.validate(Object.assign({}, me, { schema: 99 })).ok);
  const round = I.parse(I.serialize(me));
  ok('序列化 → 解析 往返一致', round.userId === me.userId && round.fingerprint === me.fingerprint);
  let threw = false;
  try { I.parse('{"schema":1}'); } catch (err) { threw = true; }
  ok('坏文件解析会抛 E_BAD_IDENTITY', threw);

  /* 改昵称 */
  const renamed = I.rename(me, '张伟（研发）');
  ok('改昵称不动 userId', renamed.userId === me.userId);
  ok('改昵称不动密钥', JSON.stringify(renamed.key) === JSON.stringify(me.key));
  await rejects('空昵称会被拒', async () => I.rename(me, '   '), /E_NO_NAME/);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('测试崩了：', e);
  process.exit(2);
});
