/* lan-identity.js — 局域网分享的「本机身份」。
 *
 * 这个文件只做**数据与密码学**，不碰 DOM、不读宿主、不发请求：
 *   给定 { name, pass } → 造出一个 userinfo 对象；给定 userinfo + pass → 解开私钥。
 * 落盘由调用方（app.js / lan-ui.js）走 http/writeFile，所以这里能直接在 Node 里测。
 *
 * 四条不能破的约定：
 *   1. **绝不存明文 pass**。存的是 PBKDF2 派生的 verifier，和用它加密的私钥。
 *      「登录」= 派生一遍、能解开 privEnc 就算对，不需要把密码保存在任何地方。
 *   2. **私钥永远不落明文**。JWK 用 AES-GCM 加密后存 privEnc，IV 每次重新生成。
 *      换密码只重新加密私钥，userId / 公钥 / fingerprint 一个字节都不变（否则名单全废）。
 *   3. **fingerprint 只认 kty/n/e**。公钥 JWK 里若有 alg / ext / key_ops，不同实现导出的
 *      字段集不一样，算出来的指纹就会飘。只取这三个字段、键按字典序、无空白，才可复现。
 *   4. **地址永远是缓存**。addrVer 只在 ip 或 port 真变了时才 +1；连接成功时要能用
 *      对方实际看到的地址覆盖（overwriteAddr），不能只信 users 自报的值。
 */
(function () {
  var root = typeof window !== 'undefined' ? window : globalThis;

  var SCHEMA = 1;
  var KDF_ITER = 200000;
  var RSA_BITS = 2048;
  var MAX_ADDR_CANDIDATES = 3;
  var SALT_LEN = 16;
  var IV_LEN = 12;

  /* ---------- 基础工具 ---------- */

  function pickCrypto(c) {
    var C = c || root.crypto;
    if (!C || !C.subtle) throw new Error('E_NO_SUBTLE: 当前环境没有 WebCrypto（需要 secure context）');
    return C;
  }

  function enc(s) { return new TextEncoder().encode(String(s)); }
  function dec(b) { return new TextDecoder().decode(b); }

  function b64(bytes) {
    var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var s = '';
    for (var i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
    if (typeof btoa === 'function') return btoa(s);
    return Buffer.from(arr).toString('base64');
  }

  function unb64(text) {
    var bin;
    if (typeof atob === 'function') {
      bin = atob(text);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(text, 'base64'));
  }

  function rand(C, n) {
    var a = new Uint8Array(n);
    C.getRandomValues(a);
    return a;
  }

  /* RFC 4122 v4。crypto.randomUUID 不是处处都有（旧 webview），自己拼更稳。 */
  function uuid(C) {
    if (C && typeof C.randomUUID === 'function') {
      try { return C.randomUUID(); } catch (e) { /* 落到手搓 */ }
    }
    var b = rand(C, 16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var h = [];
    for (var i = 0; i < 16; i++) h.push(('0' + b[i].toString(16)).slice(-2));
    return h.slice(0, 4).join('') + '-' + h.slice(4, 6).join('') + '-' +
           h.slice(6, 8).join('') + '-' + h.slice(8, 10).join('') + '-' + h.slice(10, 16).join('');
  }

  /* 逐字节比，长度不同也算不等，但不要早退 —— 避免按时间侧信道猜 verifier。 */
  function sameBytes(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    var d = 0;
    for (var i = 0; i < a.length; i++) d |= a[i] ^ b[i];
    return d === 0;
  }

  async function sha256Hex(bytes, C) {
    var d = await C.subtle.digest('SHA-256', bytes);
    var a = new Uint8Array(d), s = '';
    for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
    return s;
  }

  /* ---------- 公钥指纹 ---------- */

  /* 只留 kty/n/e，键按字典序，无空白。任何对指纹的改动都要同步改这里和测试。 */
  function canonicalPublicJwk(jwk) {
    return JSON.stringify({ e: String(jwk.e), kty: String(jwk.kty), n: String(jwk.n) });
  }

  async function fingerprintOf(publicJwk, c) {
    var C = pickCrypto(c);
    var full = await sha256Hex(enc(canonicalPublicJwk(publicJwk)), C);
    return full.slice(0, 32);
  }

  /* 人眼核对的四位：取指纹最后一组，避开大小写相近的 0/o、1/l。 */
  function shortFp(fp) {
    return String(fp || '').slice(-4).toLowerCase();
  }

  /* ---------- 口令派生 ---------- */

  async function derive(pass, saltBytes, iter, C) {
    var base = await C.subtle.importKey('raw', enc(pass), 'PBKDF2', false, ['deriveBits']);
    var bits = new Uint8Array(await C.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations: iter, hash: 'SHA-256' }, base, 512));
    /* 前 32 字节当 KEK（加密私钥），后 32 字节当 verifier（快速判密码对错）。
       分成两段而不是复用一段，是为了 verifier 泄露也推不出 KEK。 */
    return { kek: bits.slice(0, 32), verifier: bits.slice(32, 64) };
  }

  /* ---------- 密钥 ---------- */

  function rsaParams() {
    return {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: RSA_BITS,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    };
  }

  async function generateKeys(C) {
    return C.subtle.generateKey(rsaParams(), true, ['sign', 'verify']);
  }

  async function sealPrivate(privJwk, kek, C) {
    var iv = rand(C, IV_LEN);
    var key = await C.subtle.importKey('raw', kek, 'AES-GCM', false, ['encrypt']);
    var ct = await C.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key,
      enc(JSON.stringify(privJwk)));
    return { alg: 'AES-GCM-256', iv: b64(iv), ct: b64(new Uint8Array(ct)) };
  }

  async function openPrivate(sealed, kek, C) {
    if (!sealed || sealed.alg !== 'AES-GCM-256') throw new Error('E_BAD_SEALED: 私钥封装格式不认识');
    var key = await C.subtle.importKey('raw', kek, 'AES-GCM', false, ['decrypt']);
    var plain = await C.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(sealed.iv) }, key, unb64(sealed.ct));
    return JSON.parse(dec(new Uint8Array(plain)));
  }

  /* ---------- 身份 ---------- */

  /**
   * 造一个新身份（不落盘）。
   * @param {{name:string, pass:string, host?:string, crypto?:Crypto}} o
   */
  async function create(o) {
    o = o || {};
    var C = pickCrypto(o.crypto);
    var name = String(o.name || '').trim();
    var pass = String(o.pass || '');
    if (!name) throw new Error('E_NO_NAME: 昵称不能为空');
    if (pass.length < 6) throw new Error('E_WEAK_PASS: 口令至少 6 位');

    var kp = await generateKeys(C);
    var pubJwk = await C.subtle.exportKey('jwk', kp.publicKey);
    var privJwk = await C.subtle.exportKey('jwk', kp.privateKey);

    var salt = rand(C, SALT_LEN);
    var d = await derive(pass, salt, KDF_ITER, C);

    var info = {
      schema: SCHEMA,
      userId: uuid(C),
      name: name,
      host: String(o.host || ''),
      createdAt: Date.now(),
      pass: { kdf: 'PBKDF2-SHA256', iterations: KDF_ITER, salt: b64(salt), verifier: b64(d.verifier) },
      key: {
        alg: 'RSASSA-PKCS1-v1_5',
        modulusLength: RSA_BITS,
        hash: 'SHA-256',
        publicJwk: pubJwk,
        privEnc: await sealPrivate(privJwk, d.kek, C)
      },
      lastAddr: { ip: '', port: 0, addrVer: 0, candidates: [] },
      peers: []
    };
    info.fingerprint = await fingerprintOf(pubJwk, C);
    return info;
  }

  /**
   * 用口令解开身份。密码错抛 E_BAD_PASS（先比 verifier，3ms 内就知道，不用等解密失败）。
   * @returns {Promise<{privateKey:CryptoKey, publicJwk:object, kek:Uint8Array}>}
   */
  async function unlock(info, pass, c) {
    var C = pickCrypto(c);
    if (!info || !info.pass) throw new Error('E_NO_IDENTITY: 没有身份文件');
    var salt = unb64(info.pass.salt);
    var d = await derive(String(pass || ''), salt, info.pass.iterations || KDF_ITER, C);
    if (!sameBytes(d.verifier, unb64(info.pass.verifier))) throw new Error('E_BAD_PASS: 口令不对');

    var privJwk = await openPrivate(info.key.privEnc, d.kek, C);
    var privateKey = await C.subtle.importKey('jwk', privJwk, rsaParams(), false, ['sign']);
    return { privateKey: privateKey, publicJwk: info.key.publicJwk, kek: d.kek };
  }

  /**
   * 换口令：userId / 公钥 / 指纹全部不变，只换 salt 和私钥封装。
   * 返回新的 userinfo（调用方负责落盘）。
   */
  async function changePass(info, oldPass, newPass, c) {
    var C = pickCrypto(c);
    if (String(newPass || '').length < 6) throw new Error('E_WEAK_PASS: 口令至少 6 位');
    /* 先用旧口令验一次（错就抛 E_BAD_PASS），再重新封装。 */
    await unlock(info, oldPass, C);
    /* 注意：unlock 导入私钥时 extractable=false（用完即弃，不给导出），所以这里不能
       从 CryptoKey 里 exportKey，只能从封装里再解一次明文 JWK。 */
    var salt0 = unb64(info.pass.salt);
    var d0 = await derive(String(oldPass), salt0, info.pass.iterations || KDF_ITER, C);
    var privJwk = await openPrivate(info.key.privEnc, d0.kek, C);

    var salt = rand(C, SALT_LEN);
    var d = await derive(String(newPass), salt, KDF_ITER, C);
    var next = JSON.parse(JSON.stringify(info));
    next.pass = { kdf: 'PBKDF2-SHA256', iterations: KDF_ITER, salt: b64(salt), verifier: b64(d.verifier) };
    next.key.privEnc = await sealPrivate(privJwk, d.kek, C);
    return next;
  }

  /* 改昵称：只动 name（名单里显示用）。 */
  function rename(info, name) {
    var n = String(name || '').trim();
    if (!n) throw new Error('E_NO_NAME: 昵称不能为空');
    var next = JSON.parse(JSON.stringify(info));
    next.name = n;
    return next;
  }

  /* ---------- 地址簿 ---------- */

  function normAddr(ip, port) {
    return { ip: String(ip || ''), port: Number(port) || 0 };
  }

  function sameAddr(a, b) {
    return !!a && !!b && String(a.ip) === String(b.ip) && Number(a.port) === Number(b.port);
  }

  function pushCandidate(list, ip, iface, now) {
    var out = [];
    out.push({ ip: ip, iface: iface || '', seenAt: now });
    for (var i = 0; i < (list || []).length; i++) {
      if (list[i].ip === ip) continue;
      if (out.length >= MAX_ADDR_CANDIDATES) break;
      out.push(list[i]);
    }
    return out;
  }

  /**
   * 记下本机地址。ip/port 真变了才 addrVer+1 —— 这一步决定「通知要不要发」，
   * 所以不能因为 iface 变了就 +1。
   */
  function touchAddr(info, ip, port, iface, now) {
    var next = JSON.parse(JSON.stringify(info));
    var cur = next.lastAddr || { ip: '', port: 0, addrVer: 0, candidates: [] };
    var changed = !sameAddr(cur, normAddr(ip, port));
    next.lastAddr = {
      ip: String(ip || ''),
      port: Number(port) || 0,
      addrVer: changed ? (Number(cur.addrVer) || 0) + 1 : (Number(cur.addrVer) || 0),
      candidates: pushCandidate(cur.candidates, String(ip || ''), iface, now || Date.now())
    };
    return { info: next, changed: changed, addrVer: next.lastAddr.addrVer, before: cur };
  }

  /**
   * 用「对方实际看到的我的地址」覆盖（服务端回的 X-WPA-Your-Addr）。
   * 这比自报的 ip 可信：多网卡时自报的经常是 Clash 的 198.18.x.x。
   */
  function overwriteAddr(info, ip, port, now) {
    return touchAddr(info, ip, port, 'peer-observed', now);
  }

  /**
   * 登记/更新一个成员。addrVer 更大的才覆盖地址（防止旧通知把新地址盖回去）。
   * @param {{userId,name,fingerprint,ip,port,addrVer}} peer
   */
  function upsertPeer(info, peer, now) {
    var next = JSON.parse(JSON.stringify(info));
    if (!next.peers) next.peers = [];
    var t = now || Date.now();
    var found = null;
    for (var i = 0; i < next.peers.length; i++) {
      if (next.peers[i].userId === peer.userId) { found = next.peers[i]; break; }
    }
    var incoming = {
      userId: String(peer.userId || ''),
      name: String(peer.name || ''),
      fingerprint: String(peer.fingerprint || ''),
      lastAddr: normAddr(peer.ip, peer.port),
      lastAddrVer: Number(peer.addrVer) || 0,
      lastSeenAt: t,
      verified: !!peer.verified
    };
    if (!found) {
      next.peers.push(incoming);
      return { info: next, peer: incoming, isNew: true };
    }
    /* 名字和指纹总是跟着最新的走；地址只在 ver 不倒退时更新 */
    if (incoming.name) found.name = incoming.name;
    if (incoming.fingerprint) found.fingerprint = incoming.fingerprint;
    if (incoming.lastAddrVer >= (Number(found.lastAddrVer) || 0)) {
      found.lastAddr = incoming.lastAddr;
      found.lastAddrVer = incoming.lastAddrVer;
    }
    found.lastSeenAt = t;
    if (incoming.verified) found.verified = true;
    return { info: next, peer: found, isNew: false };
  }

  function findPeer(info, userId) {
    var list = (info && info.peers) || [];
    for (var i = 0; i < list.length; i++) if (list[i].userId === userId) return list[i];
    return null;
  }

  /* 标记「地址变更通知没送到」，给 UI 显示 + 重试用。 */
  function markNotifyPending(info, userId, addrVer, now) {
    var next = JSON.parse(JSON.stringify(info));
    var p = null;
    for (var i = 0; i < (next.peers || []).length; i++) if (next.peers[i].userId === userId) { p = next.peers[i]; break; }
    if (!p) return { info: next, peer: null };
    p.notifyPending = { addrVer: Number(addrVer) || 0, tries: ((p.notifyPending && p.notifyPending.tries) || 0) + 1, lastTryAt: now || Date.now() };
    return { info: next, peer: p };
  }

  /* ---------- 序列化 / 校验 ---------- */

  function serialize(info) {
    return JSON.stringify(info, null, 2) + '\n';
  }

  function parse(text) {
    var info = typeof text === 'string' ? JSON.parse(text) : text;
    var v = validate(info);
    if (!v.ok) throw new Error('E_BAD_IDENTITY: ' + v.problems.join('; '));
    return info;
  }

  function validate(info) {
    var problems = [];
    if (!info || typeof info !== 'object') return { ok: false, problems: ['不是对象'] };
    if (info.schema !== SCHEMA) problems.push('schema 不是 ' + SCHEMA);
    if (!/^[0-9a-f-]{36}$/i.test(String(info.userId || ''))) problems.push('userId 不是 uuid');
    if (!info.name) problems.push('缺 name');
    if (!info.pass || !info.pass.salt || !info.pass.verifier) problems.push('缺 pass 派生参数');
    if (info.pass && String(info.pass.verifier).length < 40) problems.push('verifier 太短');
    if (!info.key || !info.key.publicJwk || !info.key.privEnc) problems.push('缺密钥');
    if (info.key && info.key.publicJwk) {
      var j = info.key.publicJwk;
      if (j.kty !== 'RSA' || !j.n || !j.e) problems.push('publicJwk 不完整');
    }
    if (!info.fingerprint) problems.push('缺 fingerprint');
    if (!Array.isArray(info.peers)) problems.push('peers 不是数组');
    return { ok: problems.length === 0, problems: problems };
  }

  /* 明文 pass 检查：给测试用，确保真的没写进去。 */
  function leaksPlainPass(text) {
    var s = String(text || '');
    if (/"pass"\s*:\s*"/.test(s)) return true;         /* 老的 pass 是字符串 */
    if (/"password"\s*:/.test(s)) return true;
    return false;
  }

  var api = {
    SCHEMA: SCHEMA,
    KDF_ITER: KDF_ITER,
    RSA_BITS: RSA_BITS,
    create: create,
    unlock: unlock,
    changePass: changePass,
    rename: rename,
    fingerprintOf: fingerprintOf,
    canonicalPublicJwk: canonicalPublicJwk,
    shortFp: shortFp,
    touchAddr: touchAddr,
    overwriteAddr: overwriteAddr,
    upsertPeer: upsertPeer,
    findPeer: findPeer,
    markNotifyPending: markNotifyPending,
    sameAddr: sameAddr,
    serialize: serialize,
    parse: parse,
    validate: validate,
    leaksPlainPass: leaksPlainPass,
    /* 测试要用到底层小工具，导出但不要在 UI 里用 */
    _b64: b64,
    _unb64: unb64,
    _derive: derive,
    _uuid: uuid,
    _sameBytes: sameBytes
  };

  root.POLARIS_LAN_ID = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
