/* lan-sign.js 自测。运行：node tools/lan-sign.test.mjs
 *
 * 这一层的测试重点不是"能签名"，而是**"改任何一个字节都必须验不过"**。
 * 所以每条正向断言后面都跟一条反向断言，只有正向的测试等于没测。
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const I = require('../ui/lan-identity.js');
const S = require('../ui/lan-sign.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + extra)); }
}

(async function main() {
  const C = globalThis.crypto;
  if (!C || !C.subtle) { console.log('需要 Node 20+ 的 webcrypto'); return; }

  const me = await I.create({ name: '张伟', pass: 'p@ssw0rd-1' });
  const other = await I.create({ name: '李娜', pass: 'li-na-2026' });
  const { privateKey } = await I.unlock(me, 'p@ssw0rd-1', C);
  const { privateKey: otherKey } = await I.unlock(other, 'li-na-2026', C);

  /* ---------- canonicalQuery ---------- */
  console.log('\n[canonicalQuery]');
  ok('键按字典序', S.canonicalQuery({ b: 2, a: 1 }) === 'a=1&b=2', S.canonicalQuery({ b: 2, a: 1 }));
  ok('对象字面量顺序不影响结果',
    S.canonicalQuery({ z: 9, a: 1, m: 5 }) === S.canonicalQuery({ a: 1, m: 5, z: 9 }));
  ok('空值被跳过', S.canonicalQuery({ a: 1, b: null, c: undefined }) === 'a=1');
  ok('空 query 是空串', S.canonicalQuery({}) === '' && S.canonicalQuery(null) === '');
  ok('值会编码', S.canonicalQuery({ q: 'a b' }) === 'q=a%20b', S.canonicalQuery({ q: 'a b' }));
  ok('同名 key 多值按值排序', S.canonicalQuery([['a', '2'], ['a', '1']]) === 'a=1&a=2');

  /* ---------- canonicalRequest ---------- */
  console.log('\n[canonicalRequest]');
  const base = { method: 'post', path: '/commit', query: { b: '2', a: '1' }, user: 'u-1', ts: 1764486753000, nonce: 'abcdefgh', bodyBytes: '{"x":1}' };
  const c1 = await S.canonicalRequest(base, C);
  const lines = c1.split('\n');
  ok('正好 7 行', lines.length === 7, lines.length);
  ok('方法转大写', lines[0] === 'POST');
  ok('第二行是 path', lines[1] === '/commit');
  ok('第三行是排序后的 query', lines[2] === 'a=1&b=2');
  ok('第四行是 user', lines[3] === 'u-1');
  ok('第五行是 ts', lines[4] === '1764486753000');
  ok('第六行是 nonce', lines[5] === 'abcdefgh');
  ok('第七行是 body 的 sha256', /^[0-9a-f]{64}$/.test(lines[6]));

  const c2 = await S.canonicalRequest(Object.assign({}, base, { query: { a: '1', b: '2' } }), C);
  ok('query 顺序变了 canonical 不变', c1 === c2);

  const c3 = await S.canonicalRequest(Object.assign({}, base, { query: {} }), C);
  ok('空 query 时那一行是空行', c3.split('\n')[2] === '');

  const emptyBody = await S.canonicalRequest(Object.assign({}, base, { bodyBytes: null }), C);
  ok('空 body 用空串的 sha256',
    emptyBody.split('\n')[6] === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    emptyBody.split('\n')[6]);

  /* ---------- 请求签名 ---------- */
  console.log('\n[请求签名]');
  const sig = await S.signRequest(privateKey, base, C);
  ok('签出来是 base64', /^[A-Za-z0-9+/=]+$/.test(sig) && sig.length > 300, sig.length);
  ok('原请求验过', await S.verifyRequest(me.key.publicJwk, base, sig, C));

  ok('改 body 验不过',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, base, { bodyBytes: '{"x":2}' }), sig, C)));
  ok('改 path 验不过',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, base, { path: '/lock' }), sig, C)));
  ok('改 query 验不过',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, base, { query: { a: '1' } }), sig, C)));
  ok('改 user 验不过（不能冒用别人）',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, base, { user: 'u-other' }), sig, C)));
  ok('改 ts 验不过',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, base, { ts: base.ts + 1 }), sig, C)));
  ok('改 nonce 验不过',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, base, { nonce: 'zzzzzzzz' }), sig, C)));
  ok('换别人的公钥验不过',
    !(await S.verifyRequest(other.key.publicJwk, base, sig, C)));
  ok('签名被截断验不过',
    !(await S.verifyRequest(me.key.publicJwk, base, sig.slice(0, 100), C)));
  ok('签名是乱码也不抛异常',
    (await S.verifyRequest(me.key.publicJwk, base, 'not-base64!!!', C)) === false);
  ok('公钥不合法也不抛异常',
    (await S.verifyRequest({ kty: 'RSA', n: 'x', e: 'y' }, base, sig, C)) === false);

  /* ---------- canonicalJson ---------- */
  console.log('\n[canonicalJson]');
  ok('顶层键排序', S.canonicalJson({ b: 1, a: 2 }) === '{"a":2,"b":1}');
  ok('嵌套键也排序',
    S.canonicalJson({ z: { y: 1, x: 2 } }) === '{"z":{"x":2,"y":1}}',
    S.canonicalJson({ z: { y: 1, x: 2 } }));
  ok('数组保序', S.canonicalJson([3, 1, 2]) === '[3,1,2]');
  ok('无空白', S.canonicalJson({ a: [1, 2], b: 'x' }) === '{"a":[1,2],"b":"x"}');
  ok('null/true/false', S.canonicalJson({ a: null, b: true, c: false }) === '{"a":null,"b":true,"c":false}');
  ok('undefined 字段被摘掉', S.canonicalJson({ a: 1, b: undefined }) === '{"a":1}');
  let threw = false;
  try { S.canonicalJson({ a: NaN }); } catch (e) { threw = true; }
  ok('NaN 直接拒', threw);

  /* ---------- 名单签名 ---------- */
  console.log('\n[名单签名]');
  const members = {
    schema: 1,
    shareId: 'shr_test',
    collection: 'user.http',
    seq: 3,
    updatedAt: 1764486753000,
    members: [
      { userId: me.userId, name: '张伟', role: 'owner', fingerprint: me.fingerprint },
      { userId: other.userId, name: '李娜', role: 'edit', fingerprint: other.fingerprint }
    ]
  };
  const msig = await S.signJson(privateKey, members, C);
  const signed = Object.assign({}, members, { sig: msig });

  ok('名单验签通过', await S.verifyJson(me.key.publicJwk, signed, msig, C));
  ok('same as 自己算的', await S.verifyJson(me.key.publicJwk, members, msig, C));

  ok('给名单加一个人 → 验不过', !(await S.verifyJson(me.key.publicJwk,
    Object.assign({}, members, { members: members.members.concat([{ userId: 'x', name: '坏人', role: 'edit' }]) }),
    msig, C)));
  ok('改 seq → 验不过', !(await S.verifyJson(me.key.publicJwk,
    Object.assign({}, members, { seq: 99 }), msig, C)));
  ok('改某人权限 → 验不过', !(await S.verifyJson(me.key.publicJwk,
    Object.assign({}, members, {
      members: [members.members[0], Object.assign({}, members.members[1], { role: 'owner' })]
    }), msig, C)));
  ok('换 owner 公钥 → 验不过', !(await S.verifyJson(other.key.publicJwk, signed, msig, C)));
  ok('signJson 不把 sig 算进去（传带 sig 的对象重签结果一致）',
    (await S.signJson(privateKey, signed, C)) === msig);

  /* ---------- 防重放 ---------- */
  console.log('\n[防重放]');
  const cache = S.createNonceCache();
  const now = 1764486753000;
  ok('正常请求放行', cache.check('nonce-aaaa', now, now).ok);
  ok('同一个 nonce 第二次被拒', cache.check('nonce-aaaa', now, now).code === 'E_REPLAY');
  ok('换个 nonce 放行', cache.check('nonce-bbbb', now, now).ok);
  ok('过期的 ts 被拒', cache.check('nonce-cccc', now - 200000, now).code === 'E_CLOCK');
  ok('未来的 ts 被拒', cache.check('nonce-dddd', now + 200000, now).code === 'E_CLOCK');
  ok('120 秒边界内放行', cache.check('nonce-eeee', now - 119000, now).ok);
  ok('121 秒被拒', cache.check('nonce-ffff', now - 121000, now).code === 'E_CLOCK');
  ok('ts 格式不对被拒', cache.check('nonce-gggg', 'abc', now).code === 'E_CLOCK');
  ok('nonce 太短被拒', cache.check('ab', now, now).code === 'E_REPLAY');
  ok('过期后同一 nonce 能复用',
    (function () {
      const c2 = S.createNonceCache();
      c2.check('nonce-hhhh', now, now);
      return c2.check('nonce-hhhh', now + 301000, now + 301000).ok;
    })());
  ok('时钟偏差会带回来（给 UI 提示校准）', cache.check('nonce-iiii', now - 240000, now).skew === 240000);
  ok('缓存有上限', (function () {
    const small = S.createNonceCache({ max: 3 });
    for (let i = 0; i < 10; i++) small.check('n-' + i + '-xxxx', now, now);
    return small.size() <= 3;
  })());

  /* ---------- 配对封装 ---------- */
  console.log('\n[配对封装]');
  const listText = JSON.stringify(signed);
  const box = await S.sealPair('maple-7391', listText, C);
  ok('返回 salt / iv / ct', !!box.salt && !!box.iv && !!box.ct);
  ok('每次 salt 不同（防预计算）', (await S.sealPair('maple-7391', listText, C)).salt !== box.salt);

  const out = await S.openPair('maple-7391', box, C);
  ok('口令对能解开', out === listText);
  ok('解开的就是原名单（验签也过）',
    await S.verifyJson(me.key.publicJwk, JSON.parse(out), JSON.parse(out).sig, C));

  let badThrew = false;
  try { await S.openPair('wrong-pass', box, C); } catch (e) { badThrew = /E_BAD_PASS/.test(e.message); }
  ok('口令错抛 E_BAD_PASS', badThrew);

  let tamperThrew = false;
  const tampered = Object.assign({}, box, { ct: box.ct.slice(0, -4) + 'AAAA' });
  try { await S.openPair('maple-7391', tampered, C); } catch (e) { tamperThrew = /E_BAD_PASS/.test(e.message); }
  ok('密文被改也报 E_BAD_PASS', tamperThrew);


  /* ---------- 请求签名的 body 必须真的进 canonical ---------- */
  /* 这一组是为了钉住一个曾经存在的严重 bug：canonicalRequest 只读 p.bodyBytes，
     而所有调用方传的是 p.body —— 于是每个请求签名都是对空串的哈希，
     签名照样验得过，但正文可以随便换。 */
  console.log('\n[签名的 body 覆盖]');
  const sigParams = {
    method: 'POST', path: '/_wpa/commit', query: { shareId: 'shr_abc12345' },
    body: '{"summary":"x"}', user: me.userId, ts: Date.now(), nonce: 'nonce-abcdefgh'
  };
  const cWith = await S.canonicalRequest(sigParams, C);
  ok('传 body（调用方的写法）时哈希不是空串的哈希',
    cWith !== (await S.canonicalRequest(Object.assign({}, sigParams, { body: '' }), C)));
  ok('body 与 bodyBytes 等价',
    cWith === (await S.canonicalRequest(Object.assign({}, sigParams, { bodyBytes: sigParams.body }), C)));
  const sigOk = await S.signRequest(privateKey, sigParams, C);
  ok('签名能验过', await S.verifyRequest(me.key.publicJwk, sigParams, sigOk, C));
  ok('改正文就验不过（这是签名唯一的意义）',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, sigParams, { body: '{"summary":"y"}' }), sigOk, C)));
  ok('改路径也验不过',
    !(await S.verifyRequest(me.key.publicJwk, Object.assign({}, sigParams, { path: '/_wpa/members' }), sigOk, C)));

  /* ---------- 配对容器的 iterations 必须夹紧 ---------- */
  console.log('\n[openPair 的 iterations 上界]');
  const goodBox = await S.sealPair('a-pass-1234', 'x', C);
  let huge = false;
  try { await S.openPair('a-pass-1234', Object.assign({}, goodBox, { iterations: 1000000000 }), C); }
  catch (e) { huge = /E_BAD_SEALED/.test(e.message); }
  ok('iterations = 10^9 被拒（否则一次点击卡死几分钟）', huge);
  let tiny = false;
  try { await S.openPair('a-pass-1234', Object.assign({}, goodBox, { iterations: 1 }), C); }
  catch (e) { tiny = /E_BAD_SEALED/.test(e.message); }
  ok('iterations = 1 也被拒（口令变成一碰就开）', tiny);
  ok('正常 iterations 仍可解', (await S.openPair('a-pass-1234', goodBox, C)) === 'x');
  ok('KDF 区间覆盖默认值',
    S.KDF_ITER >= S.KDF_MIN && S.KDF_ITER <= S.KDF_MAX);

  /* ---------- 内容加密 ---------- */
  console.log('\n[内容加密]');
  const pk = await S.pairKey('maple-7391', S._unb64(box.salt), 200000, C);
  const ck = await S.contentKey(pk, C);
  const bodyText = '### 用户详情\nGET /v1/users/1\n';
  const encBody = await S.encryptBody(ck, bodyText, C);
  ok('密文里看不到明文', S._unb64(encBody.ct).indexOf('GET') < 0);
  ok('能解回原文', (await S.decryptBody(ck, encBody, C)) === bodyText);
  const ck2 = await S.contentKey(await S.pairKey('another-pass', S._unb64(box.salt), 200000, C), C);
  let contentBad = false;
  try { await S.decryptBody(ck2, encBody, C); } catch (e) { contentBad = true; }
  ok('换密钥解不开', contentBad);
  ok('contentKey 与 pairKey 不同', S._b64(ck) !== S._b64(pk));

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试崩了：', e); process.exit(2); });
